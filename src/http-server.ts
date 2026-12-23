// HTTP API for the dashboard (design D3, D4, D5): the status snapshot, a
// Server-Sent Events stream of snapshot changes, the control command
// endpoint, the camera proxy, the print history archive, and the dashboard's
// static files, and the recorded Readings and Traces. When an access token is configured, every API and camera
// route requires it, as a bearer header or, for clients that cannot set
// headers (EventSource, <img>), as a `token` query parameter. The dashboard's
// files hold no printer data and are served without it.
import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { StaticFiles } from "./dashboard-files.ts";
import type { HistoryPage, Reading, Thumbnail, Trace } from "./history-store.ts";
import { type CommandResult, ControlRejectedError } from "./print-control.ts";
import { type Logger, NotConnectedError } from "./sdcp-client.ts";
import type { StatusSnapshot } from "./status-store.ts";

/** The status store as the server reads it. */
export interface SnapshotSource {
  readonly snapshot: StatusSnapshot;
  on(event: "change", listener: (snapshot: StatusSnapshot) => void): unknown;
  off(event: "change", listener: (snapshot: StatusSnapshot) => void): unknown;
}

/** The print control commands (a PrintControl). */
export interface Controls {
  pause(): Promise<CommandResult>;
  resume(): Promise<CommandResult>;
  stop(options: { confirm?: boolean }): Promise<CommandResult>;
  setLight(on: boolean): Promise<CommandResult>;
}

/** The print history archive as the server reads it (a HistoryStore). */
export interface HistorySource {
  /** Throws a RangeError for a malformed cursor or limit. */
  list(before: string | null, limit: number): HistoryPage;
  thumbnail(taskId: string): Thumbnail | null;
  /** Once per sync that stored something (a HistorySync's `change`). */
  on(event: "change", listener: () => void): unknown;
  off(event: "change", listener: () => void): unknown;
}

/** The stored Readings as the server reads them (a HistoryStore). */
export interface ReadingsSource {
  /** The Readings at or after `since`, oldest first, at most 24 h back from `now`. */
  readingsSince(since: number, now: number): Reading[];
  /** The Trace of a job, or null when none is stored. */
  trace(taskId: string): Trace | null;
  /** Once per Reading recorded (a ReadingRecorder's `reading`). */
  on(event: "change", listener: (reading: Reading) => void): unknown;
  off(event: "change", listener: (reading: Reading) => void): unknown;
}

export interface ApiServerOptions {
  store: SnapshotSource;
  control: Controls;
  /** Access token; null means no token check. */
  token: string | null;
  /** Serves `GET /camera` (a CameraProxy); without it the route does not exist. */
  camera?: { handle(req: IncomingMessage, res: ServerResponse): void };
  /** Serves `GET /api/history` and its thumbnails; without it the routes do not exist. */
  history?: HistorySource;
  /** Serves `GET /api/readings` and `GET /api/history/trace`; without it the routes do not exist. */
  readings?: ReadingsSource;
  /** The dashboard's files, served on GET without the token; without it there is no dashboard. */
  dashboard?: StaticFiles;
  logger?: Logger;
  /** The clock of the readings window (ms since the epoch). Date.now by default. */
  now?: () => number;
  /** Interval of SSE keep-alive comments. 15 s by default. */
  keepAliveMs?: number;
  /** An SSE client whose unsent backlog grows past this many bytes is dropped. 1 MiB by default. */
  maxEventBacklogBytes?: number;
  /** SSE clients served at once; more answer 503. 32 by default. */
  maxEventClients?: number;
}

/** Largest accepted command body, in bytes. */
const MAX_BODY_BYTES = 4096;

/** History page size when `limit` is not given, and the largest accepted. */
const HISTORY_DEFAULT_LIMIT = 20;
const HISTORY_MAX_LIMIT = 100;

/** The span `/api/readings` answers when `since` is not given (spec: Readings API). */
const READINGS_DEFAULT_SPAN_MS = 3 * 60 * 60 * 1000;

/** Error codes in `{"error": {"code", "message"}}` bodies. */
export type ApiErrorCode =
  | "unauthorized"
  | "not-found"
  | "method-not-allowed"
  | "bad-request"
  | "confirmation-required"
  | "not-allowed"
  | "not-connected"
  | "too-many-clients"
  | "internal";

class ApiError extends Error {
  readonly status: number;
  readonly code: ApiErrorCode;
  constructor(status: number, code: ApiErrorCode, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

type Handler = (req: IncomingMessage, res: ServerResponse, url: URL) => void | Promise<void>;

/** Creates (but does not start) the API server. */
export function createApiServer(options: ApiServerOptions): Server {
  const logger = options.logger ?? console;
  const historyChanges = options.history === undefined ? undefined : new ChangeFanOut<[]>(options.history);
  const readingChanges = options.readings === undefined ? undefined : new ChangeFanOut<[Reading]>(options.readings);
  const events: EventStreamLimits = {
    keepAliveMs: options.keepAliveMs ?? 15_000,
    maxBacklogBytes: options.maxEventBacklogBytes ?? 1024 * 1024,
    maxClients: options.maxEventClients ?? 32,
    clients: 0,
  };
  const routes: Record<string, Partial<Record<string, Handler>>> = {
    "/api/status": { GET: (_req, res) => sendJson(res, 200, options.store.snapshot) },
    "/api/events": { GET: (req, res) => streamEvents(req, res, options.store, historyChanges, readingChanges, events, logger) },
    "/api/command": { POST: (req, res) => runCommand(req, res, options.control) },
  };
  const camera = options.camera;
  if (camera !== undefined) routes["/camera"] = { GET: (req, res) => camera.handle(req, res) };
  const history = options.history;
  if (history !== undefined) {
    routes["/api/history"] = { GET: (_req, res, url) => sendJson(res, 200, historyPage(history, url)) };
    routes["/api/history/thumbnail"] = { GET: (_req, res, url) => sendThumbnail(res, history, url) };
  }
  const readings = options.readings;
  if (readings !== undefined) {
    const now = options.now ?? Date.now;
    routes["/api/readings"] = { GET: (_req, res, url) => sendJson(res, 200, readingsWindow(readings, url, now())) };
    routes["/api/history/trace"] = { GET: (_req, res, url) => sendJson(res, 200, storedTrace(readings, url)) };
  }

  return createServer((req, res) => {
    // Everything runs inside the async function, so a synchronous throw
    // (even from parsing a malformed request-target) becomes an error answer
    // instead of an uncaught exception that ends the process.
    let path = "-";
    void (async () => {
      const url = parseTarget(req.url);
      path = url.pathname;
      // HEAD too, so `curl -I` checks a file; Node sends the headers without the body.
      if (options.dashboard?.has(url.pathname) && (req.method === "GET" || req.method === "HEAD")) {
        await options.dashboard.serve(url.pathname, res);
        return;
      }
      if (!authorized(req, url, options.token)) {
        res.setHeader("WWW-Authenticate", 'Bearer realm="printer"');
        throw new ApiError(401, "unauthorized", "missing or wrong access token");
      }
      const route = routes[url.pathname];
      if (route === undefined) throw new ApiError(404, "not-found", `no route ${url.pathname}`);
      const handler = route[req.method ?? "GET"];
      if (handler === undefined) {
        res.setHeader("Allow", Object.keys(route).join(", "));
        throw new ApiError(405, "method-not-allowed", `${req.method} is not allowed on ${url.pathname}`);
      }
      await handler(req, res, url);
    })().catch((error: unknown) => {
      try {
        const apiError = toApiError(error);
        if (apiError.status === 500) logger.error(`${req.method} ${path} failed: ${(error as Error)?.stack ?? error}`);
        if (res.headersSent) {
          res.destroy();
          return;
        }
        sendJson(res, apiError.status, { error: { code: apiError.code, message: apiError.message } });
      } catch {
        res.destroy();
      }
    });
  });
}

/** The request-target as a URL; a target that is not one answers 400. */
function parseTarget(target: string | undefined): URL {
  try {
    return new URL(target ?? "/", "http://localhost");
  } catch {
    throw new ApiError(400, "bad-request", "request target is not a valid URL");
  }
}

/**
 * Whether the request carries the configured token, as `Authorization:
 * Bearer <token>` or `?token=<token>`. Always true without a token.
 */
export function authorized(req: IncomingMessage, url: URL, token: string | null): boolean {
  if (token === null) return true;
  const header = req.headers.authorization;
  const bearer = header?.match(/^Bearer\s+(.+)$/i)?.[1]?.trim();
  return [bearer, url.searchParams.get("token") ?? undefined].some((given) => given !== undefined && sameToken(given, token));
}

/** Constant-time comparison (hashing first makes the lengths equal). */
function sameToken(given: string, expected: string): boolean {
  const digest = (value: string) => createHash("sha256").update(value).digest();
  return timingSafeEqual(digest(given), digest(expected));
}

/** An emitter of `change` events. */
interface ChangeSource<Args extends unknown[]> {
  on(event: "change", listener: (...args: Args) => void): unknown;
  off(event: "change", listener: (...args: Args) => void): unknown;
}

/**
 * One `change` listener on a source for all SSE clients, so their number (up
 * to maxEventClients) is not bounded by the emitter's listener-leak warning
 * (used for the history, whose HistorySync keeps the default limit of 10,
 * and for the Readings).
 */
class ChangeFanOut<Args extends unknown[]> {
  readonly #source: ChangeSource<Args>;
  readonly #listeners = new Set<(...args: Args) => void>();
  readonly #notify = (...args: Args) => {
    for (const listener of this.#listeners) listener(...args);
  };

  constructor(source: ChangeSource<Args>) {
    this.#source = source;
  }

  on(listener: (...args: Args) => void): void {
    if (this.#listeners.size === 0) this.#source.on("change", this.#notify);
    this.#listeners.add(listener);
  }

  off(listener: (...args: Args) => void): void {
    if (!this.#listeners.delete(listener)) return;
    if (this.#listeners.size === 0) this.#source.off("change", this.#notify);
  }
}

interface EventStreamLimits {
  keepAliveMs: number;
  maxBacklogBytes: number;
  maxClients: number;
  /** SSE clients currently connected. */
  clients: number;
}

/**
 * Sends the current snapshot, then every change, as `status` events, and a
 * `history` event (empty data) after each sync that stored something, and a
 * `reading` event with each Reading recorded. A client
 * that does not read is dropped once its backlog passes the limit, so it
 * cannot grow server memory without bound.
 */
function streamEvents(
  req: IncomingMessage,
  res: ServerResponse,
  store: SnapshotSource,
  history: ChangeFanOut<[]> | undefined,
  readings: ChangeFanOut<[Reading]> | undefined,
  limits: EventStreamLimits,
  logger: Logger,
): void {
  if (limits.clients >= limits.maxClients) {
    throw new ApiError(503, "too-many-clients", `at most ${limits.maxClients} event streams at once`);
  }
  limits.clients++;
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  });
  const write = (text: string) => {
    if (res.destroyed) return;
    res.write(text);
    if (res.writableLength > limits.maxBacklogBytes) {
      logger.warn("events: dropping a client that cannot keep up");
      res.destroy();
    }
  };
  const send = (snapshot: StatusSnapshot) => write(`event: status\ndata: ${JSON.stringify(snapshot)}\n\n`);
  const sendHistory = () => write("event: history\ndata: {}\n\n");
  const sendReading = (reading: Reading) => write(`event: reading\ndata: ${JSON.stringify(reading)}\n\n`);
  const keepAlive = setInterval(() => write(": keep-alive\n\n"), limits.keepAliveMs);
  keepAlive.unref();
  req.socket.setTimeout(0);
  res.on("close", () => {
    limits.clients--;
    clearInterval(keepAlive);
    store.off("change", send);
    history?.off(sendHistory);
    readings?.off(sendReading);
  });
  store.on("change", send);
  history?.on(sendHistory);
  readings?.on(sendReading);
  send(store.snapshot);
}

/** One history page for `?limit=<1-100>&before=<cursor>`; invalid values answer 400. */
function historyPage(history: HistorySource, url: URL): HistoryPage {
  const limitText = url.searchParams.get("limit");
  let limit = HISTORY_DEFAULT_LIMIT;
  if (limitText !== null) {
    limit = /^\d{1,3}$/.test(limitText) ? Number(limitText) : 0;
    if (limit < 1 || limit > HISTORY_MAX_LIMIT) {
      throw new ApiError(400, "bad-request", `limit must be an integer from 1 to ${HISTORY_MAX_LIMIT}`);
    }
  }
  try {
    return history.list(url.searchParams.get("before"), limit);
  } catch (error) {
    if (error instanceof RangeError) throw new ApiError(400, "bad-request", "before is not a history cursor");
    throw error;
  }
}

/** The stored thumbnail of `?id=<taskId>`; never contacts the printer. */
function sendThumbnail(res: ServerResponse, history: HistorySource, url: URL): void {
  const id = url.searchParams.get("id");
  if (id === null || id === "") throw new ApiError(400, "bad-request", "id is required");
  const thumbnail = history.thumbnail(id);
  if (thumbnail === null) throw new ApiError(404, "not-found", `no stored thumbnail for ${id}`);
  res.writeHead(200, {
    "Content-Type": thumbnail.contentType,
    "Content-Length": thumbnail.bytes.byteLength,
    "Cache-Control": "private, max-age=86400",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(thumbnail.bytes);
}

/** The Readings of `?since=<ms>` (now − 3 h by default, at most 24 h back); a `since` not a whole number answers 400. */
function readingsWindow(readings: ReadingsSource, url: URL, now: number): { readings: Reading[] } {
  const sinceText = url.searchParams.get("since");
  let since = now - READINGS_DEFAULT_SPAN_MS;
  if (sinceText !== null) {
    since = /^\d{1,16}$/.test(sinceText) ? Number(sinceText) : Number.NaN;
    if (!Number.isSafeInteger(since)) throw new ApiError(400, "bad-request", "since must be a whole number of ms since the epoch");
  }
  return { readings: readings.readingsSince(since, now) };
}

/** The stored Trace of `?id=<taskId>`; a missing id answers 400, an unknown one 404. */
function storedTrace(readings: ReadingsSource, url: URL): Trace {
  const id = url.searchParams.get("id");
  if (id === null || id === "") throw new ApiError(400, "bad-request", "id is required");
  const trace = readings.trace(id);
  if (trace === null) throw new ApiError(404, "not-found", `no stored trace for ${id}`);
  return trace;
}

/**
 * Runs one control command from a JSON body: `{"action": "pause"}`,
 * `{"action": "resume"}`, `{"action": "stop", "confirm": true}`, or
 * `{"action": "light", "on": true|false}`. A sent command answers 200 with its
 * result, whatever the outcome.
 */
async function runCommand(req: IncomingMessage, res: ServerResponse, control: Controls): Promise<void> {
  const body = await readJson(req);
  let result: Promise<CommandResult>;
  switch (body.action) {
    case "pause":
      result = control.pause();
      break;
    case "resume":
      result = control.resume();
      break;
    case "stop":
      result = control.stop({ confirm: body.confirm === true });
      break;
    case "light":
      if (typeof body.on !== "boolean") throw new ApiError(400, "bad-request", 'light needs "on": true or false');
      result = control.setLight(body.on);
      break;
    default:
      throw new ApiError(400, "bad-request", 'action must be one of "pause", "resume", "stop", "light"');
  }
  sendJson(res, 200, await result);
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const type = req.headers["content-type"] ?? "";
  if (!/^application\/json\b/i.test(type)) throw new ApiError(400, "bad-request", "body must be application/json");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new ApiError(400, "bad-request", `body is larger than ${MAX_BODY_BYTES} bytes`);
    chunks.push(chunk);
  }
  let value: unknown;
  try {
    value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new ApiError(400, "bad-request", "body is not valid JSON");
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ApiError(400, "bad-request", "body must be a JSON object");
  }
  return value as Record<string, unknown>;
}

function toApiError(error: unknown): ApiError {
  if (error instanceof ApiError) return error;
  if (error instanceof ControlRejectedError) {
    return error.reason === "confirmation-required"
      ? new ApiError(400, "confirmation-required", error.message)
      : new ApiError(409, "not-allowed", error.message);
  }
  if (error instanceof NotConnectedError) return new ApiError(503, "not-connected", error.message);
  return new ApiError(500, "internal", "internal error");
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Content-Length": Buffer.byteLength(text) });
  res.end(text);
}
