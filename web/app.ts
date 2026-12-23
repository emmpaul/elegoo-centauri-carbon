// Dashboard: reads the status snapshot once, then follows the Server-Sent
// Events stream (docs/api.md) and renders every snapshot without a reload.
// It shows the camera through the service's proxy and sends control commands,
// enabling only those the service would accept in the current state.
// The access token, when the service needs one, comes from `?token=` on the
// first visit or from the token screen, and is kept in localStorage.
import type { ControlAction } from "../src/control-rules.ts";
import type { StatusSnapshot } from "../src/status-store.ts";
import { delimiterOf, MjpegParser } from "./mjpeg.js";
import { type ButtonView, type DashboardView, type Row, settledDashboardView, type SlideState, type SlideView, type StatusView, type TokenPageState, tokenView } from "./view.js";
import { attachStopSlide } from "./stop-slide.js";
import { Commands } from "./commands.js";
import { HistoryList, type HistoryState, HistoryTraces, historyRowKey, historyRowView, historyStatusView, traceView } from "./history.js";
import { type ChartRange, ChartsLoader, type ChartsState, chartModel, chartsStatusView, renderCharts, renderTable, tableRows } from "./charts.js";
import type { Reading } from "../src/history-store.ts";

const TOKEN_KEY = "printer-token";
/** localStorage key of the History section's open or closed choice (design D8). */
const HISTORY_OPEN_KEY = "history-open";
/** localStorage key of the Charts section's open or closed choice (design D6). */
const CHARTS_OPEN_KEY = "charts-open";
/** Wait before reopening the event stream after the service closed it. */
const RETRY_MS = 5000;
/** Wait before trying the camera again after it failed (design D11). */
const CAMERA_RETRY_MS = 10_000;
/** A camera stream that sends no frame for this long counts as failed. */
const CAMERA_STALL_MS = 10_000;

// ---- Access token ----

function storedToken(): string | null {
  try {
    return localStorage.getItem(TOKEN_KEY);
  } catch {
    return null;
  }
}

function storeToken(token: string | null): void {
  try {
    if (token === null) localStorage.removeItem(TOKEN_KEY);
    else localStorage.setItem(TOKEN_KEY, token);
  } catch {
    // Storage blocked: the token lasts for this page only.
  }
}

let token: string | null = storedToken();

/** Takes `?token=` from the address bar into storage and removes it from the visible URL. */
function adoptTokenFromUrl(): void {
  const url = new URL(location.href);
  const given = url.searchParams.get("token");
  if (given === null) return;
  token = given;
  storeToken(given);
  url.searchParams.delete("token");
  history.replaceState(null, "", url);
}

/** `path` with the token as a query parameter, for EventSource and <img>. */
function withToken(path: string): string {
  if (token === null) return path;
  const url = new URL(path, location.href);
  url.searchParams.set("token", token);
  return url.pathname + url.search;
}

/** Fetch with the token as a bearer header. */
function apiFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  if (token !== null) headers.set("Authorization", `Bearer ${token}`);
  return fetch(path, { ...init, headers });
}

// ---- DOM helpers ----

function field<T extends HTMLElement = HTMLElement>(name: string): T {
  const element = document.querySelector<T>(`[data-field="${name}"]`);
  if (element === null) throw new Error(`missing [data-field="${name}"]`);
  return element;
}

function view(name: string): HTMLElement {
  const element = document.querySelector<HTMLElement>(`[data-view="${name}"]`);
  if (element === null) throw new Error(`missing [data-view="${name}"]`);
  return element;
}

function setText(name: string, text: string): void {
  const element = field(name);
  if (element.textContent !== text) element.textContent = text;
}

// ---- Rendering ----

/** Whether the event stream to this service is open (false while it reconnects). */
let serviceReachable = false;
let latest: StatusSnapshot | null = null;

function render(): void {
  const snapshot = latest;
  const thumb = field<HTMLButtonElement>("slideThumb");
  const held = slide.dragging || document.activeElement === thumb;
  const dashboard = settledDashboardView(snapshot, { streamOpen: serviceReachable, command: commands.state, slide }, Date.now(), held);
  const status = dashboard.status;
  renderHeader(status.printerName, status.online);
  updateCamera(status.online);
  renderStatus(status);
  renderControls(dashboard);

  const name = status.printerName;
  const title = snapshot !== null && snapshot.progress !== null && snapshot.printState.name === "printing" ? `${snapshot.progress}% · ${name}` : name;
  if (document.title !== title) document.title = title;
}

/** Header: the printer's name and the Online/Offline mark (design D7, D9). */
function renderHeader(name: string, online: boolean): void {
  setText("printerName", name);
  field("online").hidden = !online;
  field("offline").hidden = online;
}

function setAttr(element: HTMLElement, name: string, value: string | null): void {
  if (value === null) element.removeAttribute(name);
  else if (element.getAttribute(name) !== value) element.setAttribute(name, value);
}

/** The status sheet above the controls, written from the view model. */
function renderStatus(status: StatusView): void {
  const dash = view("dashboard");
  setAttr(dash, "data-tone", status.tone);
  setAttr(dash, "data-stale", status.online ? null : "");

  field("banner").hidden = status.banner === null;
  if (status.banner !== null) {
    setText("bannerStrong", status.banner.strong);
    setText("bannerRest", status.banner.rest);
  }

  setAttr(field("glyph"), "data-glyph", status.glyph);
  setText("stateLabel", status.stateLabel);
  const hasFile = status.fileName !== null;
  field("fileSlash").hidden = !hasFile;
  field("fileName").hidden = !hasFile;
  field("fileSpacer").hidden = hasFile;
  setText("fileName", status.fileName ?? "");
  field("updateClock").hidden = status.updateClock === null;
  setText("updateClock", status.updateClock ?? "");

  setText("headlineBig", status.headline.big);
  setText("headlinePct", status.headline.pct);
  setText("subLine", status.headline.sub);
  const ticks = field("ticks");
  setAttr(ticks, "aria-valuenow", String(status.ticks.pct));
  setAttr(ticks, "data-glow", status.ticks.glow ? "" : null);
  field("ticksFill").style.width = status.ticks.width;

  field("error").hidden = status.error === null;
  setText("errorTitle", status.error?.title ?? "");
  setText("errorText", status.error?.text ?? "");
  field("note").hidden = status.note === null;
  setText("note", status.note ?? "");

  renderRows(status.rows);
}

function renderRows(rows: Row[]): void {
  const container = field("rows");
  while (container.children.length > rows.length) container.lastElementChild?.remove();
  while (container.children.length < rows.length) {
    const row = document.createElement("div");
    row.className = "row";
    for (const part of ["row__key", "row__value", "row__target"]) {
      const span = document.createElement("span");
      span.className = part;
      row.append(span);
    }
    container.append(row);
  }
  rows.forEach((row, index) => {
    const cells = container.children[index]!.children;
    [row.key, row.value, row.target].forEach((text, cell) => {
      const element = cells[cell]!;
      if (element.textContent !== text) element.textContent = text;
    });
  });
}

// ---- Controls and message slot (design D8) ----

const commands = new Commands({
  fetch: apiFetch,
  snapshot: () => latest,
  streamOpen: () => serviceReachable,
  changed: () => render(),
  unauthorized: () => void connect(),
});
/** The stop thumb (design D12). */
const slide: SlideState = { x: 0, dragging: false, max: 0 };

function controlButton(action: ControlAction): HTMLButtonElement {
  const element = document.querySelector<HTMLButtonElement>(`button[data-action="${action}"]`);
  if (element === null) throw new Error(`missing button[data-action="${action}"]`);
  return element;
}

function renderButton(action: "light" | "pause" | "resume", button: ButtonView): void {
  const element = controlButton(action);
  element.disabled = button.disabled;
  setAttr(element, "data-look", button.look);
  setText(`${action}Label`, button.label);
}

function renderControls(dashboard: DashboardView): void {
  const { message, light } = dashboard;
  const slot = field("message");
  slot.hidden = message === null;
  if (message !== null) {
    setAttr(slot, "data-tone", message.tone);
    setAttr(slot, "data-retry", message.retry ? "" : null);
    setAttr(field("messageMark"), "data-mark", message.mark);
    setText("messageTitle", message.title);
    setText("messageSub", message.sub);
    field("messageRetry").hidden = !message.retry;
    field("messageDismiss").hidden = !message.dismiss;
    field("messageBar").hidden = !message.pending;
  }

  renderButton("light", light);
  setAttr(controlButton("light"), "aria-pressed", String(light.pressed));
  setAttr(field("lightDot"), "data-dot", light.dot);
  renderButton("pause", dashboard.pause);
  renderButton("resume", dashboard.resume);
  renderSlide(dashboard.slide);
}

/** The stop slide's track, thumb, fill, and label (design D12). */
function renderSlide(view: SlideView): void {
  field("slidePending").hidden = !view.pending;
  const track = field("slide");
  track.hidden = view.pending;
  setAttr(track, "data-look", view.look);
  setAttr(track, "data-dragging", view.animate ? null : "");
  const thumb = field<HTMLButtonElement>("slideThumb");
  thumb.disabled = view.disabled;
  setAttr(thumb, "aria-valuenow", String(view.pct));
  thumb.style.left = view.thumbLeft;
  field("slideFill").style.width = view.fillWidth;
  const label = field("slideLabel");
  setText("slideLabel", view.label);
  setAttr(label, "data-ink", view.labelInk);
  label.style.left = view.labelLeft;
  label.style.right = view.labelRight;
  label.style.paddingLeft = view.labelPadLeft;
}

function setUpControls(): void {
  // Stop is sent only from the slide, dragged to its end or completed from the keyboard.
  attachStopSlide(field("slide"), field<HTMLButtonElement>("slideThumb"), {
    slide,
    enabled: () => !field<HTMLButtonElement>("slideThumb").disabled,
    changed: render,
    stop: () => void commands.stop(),
  });
  controlButton("light").addEventListener("click", () => void commands.press("light", { action: "light", on: latest?.light !== "on" }));
  controlButton("pause").addEventListener("click", () => void commands.press("pause", { action: "pause" }));
  controlButton("resume").addEventListener("click", () => void commands.press("resume", { action: "resume" }));
  field("messageRetry").addEventListener("click", () => void commands.retry());
  field("messageDismiss").addEventListener("click", () => commands.dismiss());
}

// ---- Camera (design D11) ----

type CameraState = "loading" | "live" | "unavailable" | "offline";

/** The open camera stream; aborting it closes the connection. */
let cameraAbort: AbortController | null = null;
let cameraRetryTimer: ReturnType<typeof setTimeout> | undefined;
/** Object URL of the frame on screen, revoked when the next one replaces it. */
let frameUrl: string | null = null;
/** Whether the stream should be open: the printer is online and the page visible. */
let cameraWanted = false;

const CAMERA_TEXT: Record<CameraState, [title: string, sub: string]> = {
  loading: ["", ""],
  live: ["", ""],
  unavailable: ["Camera unavailable", "Stream didn’t load. Status still live."],
  offline: ["Camera offline", "Returns with the printer."],
};

function setCamera(state: CameraState): void {
  field("camera").dataset.cam = state;
  field("cameraImage").hidden = state !== "live";
  field("cameraRetry").hidden = state !== "unavailable";
  const [title, sub] = CAMERA_TEXT[state];
  setText("cameraTitle", title);
  setText("cameraSub", sub);
}

function showFrame(frame: Uint8Array): void {
  const image = field<HTMLImageElement>("cameraImage");
  const previous = frameUrl;
  frameUrl = URL.createObjectURL(new Blob([frame as Uint8Array<ArrayBuffer>], { type: "image/jpeg" }));
  image.src = frameUrl;
  if (previous !== null) URL.revokeObjectURL(previous);
}

/**
 * Reads /camera and shows each frame. Resolves when the stream ends, and
 * rejects when it can't be opened or sends no frame for CAMERA_STALL_MS
 * (counted from the request, so a camera that never answers fails too);
 * either way the camera is unavailable until a retry.
 */
async function readCamera(signal: AbortSignal): Promise<void> {
  const stalled = new AbortController();
  const stop = () => stalled.abort();
  signal.addEventListener("abort", stop, { once: true });
  let stall: ReturnType<typeof setTimeout> | undefined;
  const armStall = () => {
    clearTimeout(stall);
    stall = setTimeout(stop, CAMERA_STALL_MS);
  };
  armStall();
  try {
    // Not multipart: WebKit (iOS, Safari) splits a multipart/x-mixed-replace
    // response itself, and fetch() then never sees the parts' delimiters.
    const response = await apiFetch("/camera", {
      signal: stalled.signal,
      cache: "no-store",
      headers: { Accept: "application/octet-stream" },
    });
    if (!response.ok || response.body === null) throw new Error(`camera answered HTTP ${response.status}`);
    const parser = new MjpegParser(delimiterOf(response.headers.get("content-type")));
    const reader = response.body.getReader();
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      const frames = parser.push(value);
      const last = frames.at(-1);
      if (last === undefined) continue;
      armStall();
      showFrame(last);
      setCamera("live");
    }
  } finally {
    clearTimeout(stall);
    signal.removeEventListener("abort", stop);
  }
}

function startCamera(): void {
  closeCamera();
  const abort = new AbortController();
  cameraAbort = abort;
  setCamera("loading");
  readCamera(abort.signal)
    .catch(() => undefined)
    .then(() => {
      if (cameraAbort !== abort) return; // stopped or restarted meanwhile
      cameraAbort = null;
      setCamera("unavailable");
      cameraRetryTimer = setTimeout(startCamera, CAMERA_RETRY_MS);
    });
}

/** Closes the stream and stops retrying. */
function closeCamera(): void {
  clearTimeout(cameraRetryTimer);
  const abort = cameraAbort;
  cameraAbort = null;
  abort?.abort();
}

/**
 * Opens the stream while the printer is online and the page visible, and
 * closes it otherwise, so a hidden page or an offline printer costs nothing.
 * Offline shows "Camera offline" (no Retry) until the printer is back.
 */
function updateCamera(online: boolean): void {
  const want = online && !document.hidden;
  if (!online) {
    const state: CameraState = latest === null ? "loading" : "offline";
    if (field("camera").dataset.cam !== state) setCamera(state);
  }
  if (want === cameraWanted) return;
  cameraWanted = want;
  if (want) startCamera();
  else closeCamera();
}

function setUpCamera(): void {
  field("cameraRetry").addEventListener("click", startCamera);
  document.addEventListener("visibilitychange", render);
}

// ---- History section (design D8) ----

/** Watches the end of the list; re-observing it reports whether it is in view now. */
let historyObserver: IntersectionObserver | null = null;

const historyList = new HistoryList({
  fetch: (path) => apiFetch(path),
  observe(visible) {
    historyObserver = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) visible();
    });
    historyObserver.observe(field("historySentinel"));
  },
  render: renderHistory,
  unauthorized: () => void connect(),
});

const historyTraces = new HistoryTraces({
  fetch: (path) => apiFetch(path),
  render: renderTrace,
  unauthorized: () => void connect(),
});
/** Per open row, the legend keys switched off and the cursor's time. */
const traceLooks = new Map<string, { hidden: Set<string>; cursor: number | null }>();

function span(className: string, text = ""): HTMLSpanElement {
  const element = document.createElement("span");
  element.className = className;
  element.textContent = text;
  return element;
}

/** One job's item: the row, a button that opens the job's Trace under it. */
function historyItem(id: string): HTMLLIElement {
  const item = document.createElement("li");
  item.className = "hist__item";
  item.dataset.job = id;
  const button = document.createElement("button");
  button.type = "button";
  button.className = "hist__row";
  button.setAttribute("aria-expanded", "false");
  button.addEventListener("click", () => void historyTraces.toggle(id));
  item.append(button);
  return item;
}

/** Writes the row's button: thumbnail or placeholder, name, times, duration, layers, and outcome. An unchanged one is left alone. */
function writeHistoryRow(item: HTMLElement, job: HistoryState["jobs"][number]): void {
  const row = historyRowView(job, Date.now());
  const { src, key } = historyRowKey(row, withToken);
  if (item.dataset.key === key) return;
  item.dataset.key = key;
  let thumb: HTMLElement;
  if (src === null) {
    thumb = span("hist__thumb");
    thumb.dataset.empty = "";
  } else {
    const image = document.createElement("img");
    image.className = "hist__thumb";
    image.loading = "lazy";
    image.alt = "";
    image.src = src;
    thumb = image;
  }
  const main = span("hist__main");
  const name = span("hist__name", row.name);
  name.title = row.name;
  const meta = [row.end === null ? row.start : `${row.start} – ${row.end}`, row.duration, `${row.layers} layers`].filter((part) => part !== null).join(" · ");
  main.append(name, span("hist__meta", meta));
  const outcome = span("hist__outcome", row.outcome.label);
  outcome.dataset.tone = row.outcome.tone;
  item.querySelector(".hist__row")!.replaceChildren(thumb, main, outcome);
}

/** Under an open row, the Trace's charts with "Partial" when flagged, or its message; nothing under a closed one. */
function renderTrace(id: string): void {
  const state = historyTraces.get(id);
  if (state === undefined) traceLooks.delete(id);
  const item = ([...field("historyList").children] as HTMLElement[]).find((element) => element.dataset.job === id);
  if (item === undefined) return; // on a page not loaded again yet
  setAttr(item.querySelector<HTMLElement>(".hist__row")!, "aria-expanded", String(state !== undefined));
  let panel = item.querySelector<HTMLElement>(".hist__trace");
  if (state === undefined) {
    panel?.remove();
    return;
  }
  if (panel === null) {
    panel = document.createElement("div");
    panel.className = "hist__trace";
    item.append(panel);
  }
  const look = traceView(state);
  // Charts already there are redrawn in place, so a focused legend toggle keeps the focus.
  let charts = look.charts ? panel.querySelector<HTMLElement>(".hist__charts") : null;
  if (charts === null) panel.replaceChildren();
  else panel.querySelector(".hist__mark")?.remove();
  if (look.message !== null) {
    const status = document.createElement("div");
    status.className = "hist__note";
    status.setAttribute("role", "status");
    status.append(span("hist__message", look.message));
    if (look.retry) {
      const retry = document.createElement("button");
      retry.type = "button";
      retry.className = "hist__retry";
      retry.textContent = "Retry";
      retry.addEventListener("click", () => void historyTraces.load(id));
      status.append(retry);
    }
    panel.append(status);
  }
  if (look.mark !== null) panel.prepend(span("hist__mark", look.mark));
  if (!look.charts) return;
  if (charts === null) {
    charts = document.createElement("div");
    charts.className = "hist__charts";
    panel.append(charts);
  }
  const chosen = traceLooks.get(id) ?? { hidden: new Set<string>(), cursor: null };
  traceLooks.set(id, chosen);
  renderCharts(charts, chartModel(state.readings, "trace", Date.now(), chosen.hidden), {
    hidden: chosen.hidden,
    table: false,
    cursor: chosen.cursor,
    toggle(key) {
      if (!chosen.hidden.delete(key)) chosen.hidden.add(key);
      renderTrace(id);
    },
    moved(t) {
      chosen.cursor = t;
    },
  });
}

/** The charts are drawn at their width: draws the open rows again after a resize. */
function renderOpenTraces(): void {
  for (const id of [...traceLooks.keys()]) renderTrace(id);
}

/** The archive changed: reads the list again, and the open rows' Traces. */
function historyChanged(): void {
  void historyList.changed();
  void historyTraces.refresh();
}

/** Writes the list, keeping each job's item (so its thumbnail, focus, and open Trace stay), and the status line. */
function renderHistory(state: HistoryState): void {
  const list = field("historyList");
  const wanted = new Set(state.jobs.map((job) => job.id));
  const items = new Map<string, HTMLElement>();
  for (const item of [...list.children] as HTMLElement[]) {
    if (wanted.has(item.dataset.job!)) items.set(item.dataset.job!, item);
    else item.remove();
  }
  let place = list.firstElementChild;
  for (const job of state.jobs) {
    const current = items.get(job.id);
    const item = current ?? historyItem(job.id);
    if (item === place) place = place.nextElementSibling;
    else list.insertBefore(item, place);
    writeHistoryRow(item, job);
    if (current === undefined && historyTraces.get(job.id) !== undefined) renderTrace(job.id);
  }

  const status = historyStatusView(state.status);
  field("historyStatus").hidden = status === null;
  setText("historyMessage", status?.message ?? "");
  field("historyRetry").hidden = !status?.retry;
  // The observer reports only changes: look again, so an end still in view loads the next page.
  if (state.status === "more" && historyObserver !== null) {
    const sentinel = field("historySentinel");
    historyObserver.unobserve(sentinel);
    historyObserver.observe(sentinel);
  }
}

/** Restores the open choice, and loads the list when the section opens. */
function setUpHistory(): void {
  const details = field<HTMLDetailsElement>("history");
  details.addEventListener("toggle", () => {
    try {
      localStorage.setItem(HISTORY_OPEN_KEY, details.open ? "open" : "closed");
    } catch {
      // Storage blocked: the choice lasts for this page only.
    }
    if (details.open) void historyList.open();
    else {
      historyList.close();
      historyTraces.closeAll();
    }
  });
  field("historyRetry").addEventListener("click", () => void historyList.retry());
  let open = false;
  try {
    open = localStorage.getItem(HISTORY_OPEN_KEY) === "open";
  } catch {
    // Storage blocked: collapsed, the default.
  }
  details.open = open;
}

// ---- Charts section (design D6, D7) ----

/** Legend keys switched off on this page. */
const chartsHidden = new Set<string>();
/** The cursor's time, kept across redraws; null when none is placed. */
let chartsCursor: number | null = null;
/** The table view replaces the charts; the choice lasts for this page. */
let chartsTable = false;

const chartsLoader = new ChartsLoader({
  fetch: (path) => apiFetch(path),
  render: renderChartsSection,
  unauthorized: () => void connect(),
  now: () => Date.now(),
});

function rangeButtons(): HTMLButtonElement[] {
  return [...document.querySelectorAll<HTMLButtonElement>("[data-range]")];
}

/** Range chips, status line, and the charts of the loaded Readings. */
function renderChartsSection(state: ChartsState): void {
  for (const button of rangeButtons()) {
    const range = button.dataset.range as ChartRange;
    setAttr(button, "aria-pressed", String(range === state.range));
    button.disabled = range === "job" && !state.jobAvailable;
  }
  const status = chartsStatusView(state);
  field("chartsStatus").hidden = status === null;
  setText("chartsMessage", status?.message ?? "");
  field("chartsRetry").hidden = !status?.retry;
  const body = field("chartsBody");
  if (!field<HTMLDetailsElement>("charts").open || state.readings.length === 0) {
    body.replaceChildren();
    return;
  }
  const model = chartModel(state.readings, state.range, Date.now(), chartsHidden);
  if (chartsTable) {
    renderTable(body, tableRows(model));
    return;
  }
  renderCharts(body, model, {
    hidden: chartsHidden,
    table: true,
    cursor: chartsCursor,
    toggle(key) {
      if (chartsHidden.has(key)) chartsHidden.delete(key);
      else chartsHidden.add(key);
      renderChartsSection(chartsLoader.state);
    },
    moved(t) {
      chartsCursor = t;
    },
  });
}

/** Restores the open choice (open by default), and loads the range while open. */
function setUpCharts(): void {
  const details = field<HTMLDetailsElement>("charts");
  details.addEventListener("toggle", () => {
    try {
      localStorage.setItem(CHARTS_OPEN_KEY, details.open ? "open" : "closed");
    } catch {
      // Storage blocked: the choice lasts for this page only.
    }
    if (details.open) void chartsLoader.open();
    else {
      chartsLoader.close();
      renderChartsSection(chartsLoader.state);
    }
  });
  for (const button of rangeButtons()) {
    button.addEventListener("click", () => {
      chartsCursor = null;
      void chartsLoader.select(button.dataset.range as ChartRange);
    });
  }
  const table = field("chartsTable");
  table.addEventListener("click", () => {
    chartsTable = !chartsTable;
    setAttr(table, "aria-pressed", String(chartsTable));
    renderChartsSection(chartsLoader.state);
  });
  field("chartsRetry").addEventListener("click", () => void chartsLoader.retry());
  let resize = 0;
  addEventListener("resize", () => {
    cancelAnimationFrame(resize);
    resize = requestAnimationFrame(() => {
      renderChartsSection(chartsLoader.state);
      renderOpenTraces();
    });
  });
  let open = true;
  try {
    open = localStorage.getItem(CHARTS_OPEN_KEY) !== "closed";
  } catch {
    // Storage blocked: open, the default.
  }
  details.open = open;
  if (open) void chartsLoader.open();
}

// ---- Theme (design D4) ----

type Theme = "dark" | "light";
const THEME_COLOR: Record<Theme, string> = { dark: "#0f0f0f", light: "#f3f3f1" };
const prefersLight = matchMedia("(prefers-color-scheme: light)");

/** The stored choice (applied by /theme.js as `data-theme`), else the system preference. */
function themeInEffect(): Theme {
  const chosen = document.documentElement.dataset.theme;
  if (chosen === "dark" || chosen === "light") return chosen;
  return prefersLight.matches ? "light" : "dark";
}

function renderTheme(): void {
  const theme = themeInEffect();
  const label = theme === "dark" ? "Switch to light theme" : "Switch to dark theme";
  const toggle = field("themeToggle");
  toggle.setAttribute("aria-label", label);
  toggle.title = label;
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", THEME_COLOR[theme]);
}

/** The toggle stores the opposite of the theme in effect, so it is remembered on this device. */
function setUpTheme(): void {
  field("themeToggle").addEventListener("click", () => {
    const next: Theme = themeInEffect() === "dark" ? "light" : "dark";
    document.documentElement.dataset.theme = next;
    try {
      localStorage.setItem("theme", next);
    } catch {
      // Storage blocked: the choice lasts for this page only.
    }
    renderTheme();
  });
  prefersLight.addEventListener("change", renderTheme);
  renderTheme();
}

// ---- Live updates ----

let events: EventSource | null = null;
/** Set after the first successful status read: later ones are reconnects. */
let connectedBefore = false;
let retryTimer: ReturnType<typeof setTimeout> | undefined;

const tokenPage: TokenPageState = { rejected: false, edited: false, shown: false };

/** The token screen from its page state (the component's token variants). */
function renderToken(): void {
  const look = tokenView(tokenPage);
  setText("tokenTitle", look.title);
  setText("tokenBody", look.body);
  const input = field<HTMLInputElement>("tokenInput");
  if (input.type !== look.inputType) input.type = look.inputType;
  setAttr(input, "aria-invalid", String(look.error));
  setAttr(input, "aria-describedby", look.error ? "token-error" : null);
  field("tokenError").hidden = !look.error;
  setText("tokenShow", look.showLabel);
}

/**
 * Shows the token screen after a 401: empty on first run, or with the
 * rejected token kept in the field so it can be corrected.
 */
function showTokenScreen(): void {
  tokenPage.rejected = token !== null;
  tokenPage.edited = false;
  field<HTMLInputElement>("tokenInput").value = token ?? "";
  renderToken();
  view("token").hidden = false;
  view("dashboard").hidden = true;
}

function setUpTokenScreen(): void {
  const input = field<HTMLInputElement>("tokenInput");
  input.addEventListener("input", () => {
    tokenPage.edited = true;
    renderToken();
  });
  field("tokenShow").addEventListener("click", () => {
    tokenPage.shown = !tokenPage.shown;
    renderToken();
  });
  field("tokenForm").addEventListener("submit", (event) => {
    event.preventDefault();
    const given = input.value.trim();
    if (given === "") return;
    token = given;
    storeToken(token);
    void connect();
  });
}

function showDashboard(): void {
  field<HTMLInputElement>("tokenInput").value = "";
  view("token").hidden = true;
  view("dashboard").hidden = false;
}

function scheduleConnect(): void {
  clearTimeout(retryTimer);
  retryTimer = setTimeout(() => void connect(), RETRY_MS);
}

/** Checks the token with one status read, then follows the event stream. */
async function connect(): Promise<void> {
  events?.close();
  events = null;
  let response: Response;
  try {
    response = await apiFetch("/api/status");
  } catch {
    serviceReachable = false;
    render();
    scheduleConnect();
    return;
  }
  if (response.status === 401) {
    serviceReachable = true;
    render();
    showTokenScreen();
    return;
  }
  if (!response.ok) {
    serviceReachable = false;
    render();
    scheduleConnect();
    return;
  }
  showDashboard();
  serviceReachable = true;
  latest = (await response.json()) as StatusSnapshot;
  render();
  void chartsLoader.job(latest.taskId);
  // A reconnect may have missed reading events: load the range again.
  if (connectedBefore) void chartsLoader.reconnected();
  // A reconnect may have missed history events (or followed a rejected token): read the list again.
  if (connectedBefore || historyList.state.status === "error") historyChanged();
  connectedBefore = true;

  const source = new EventSource(withToken("/api/events"));
  events = source;
  source.addEventListener("status", (event) => {
    serviceReachable = true;
    latest = JSON.parse((event as MessageEvent<string>).data) as StatusSnapshot;
    render();
    void chartsLoader.job(latest.taskId);
  });
  source.addEventListener("reading", (event) => chartsLoader.reading(JSON.parse((event as MessageEvent<string>).data) as Reading));
  source.addEventListener("history", historyChanged);
  let opened = false;
  source.addEventListener("open", () => {
    serviceReachable = true;
    render();
    // EventSource reconnected by itself: reading events may have been missed.
    if (opened) void chartsLoader.reconnected();
    opened = true;
  });
  source.addEventListener("error", () => {
    if (events !== source) return;
    serviceReachable = false;
    render();
    // EventSource retries by itself while CONNECTING; once CLOSED (an error
    // answer such as 401 or 503), start over, which re-checks the token.
    if (source.readyState === EventSource.CLOSED) scheduleConnect();
  });
}

/**
 * Registers the service worker that makes the page installable. Browsers
 * allow it only in a secure context (HTTPS, or localhost); elsewhere the
 * page works the same without it.
 */
function registerServiceWorker(): void {
  if (!("serviceWorker" in navigator)) return;
  navigator.serviceWorker.register("/sw.js").catch((error: unknown) => console.warn("service worker not registered:", error));
}

function start(): void {
  adoptTokenFromUrl();
  setUpTokenScreen();
  setUpTheme();
  setUpControls();
  setUpCamera();
  setUpCharts();
  setUpHistory();
  registerServiceWorker();
  // Keeps the "… ago" texts current between updates.
  setInterval(render, 1000);
  void connect();
}

start();
