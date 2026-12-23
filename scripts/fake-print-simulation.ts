// Shared by scripts/run-fake-service.ts and scripts/run-fake-printer.ts: starts
// the fake printer and a fake camera and simulates a running print on them.
// Progress, layers, and time advance, the speed, fans, and Z follow the layer
// (see followLayer), and pause, resume, stop, and the light change its state as
// the printer would. The fake printer also keeps a job
// history (Cmd 320/321): the 26 recorded jobs of print-complete.json#28 plus
// the simulated job, running until it completes or is stopped, with thumbnails
// (the committed camera frames) on a fake thumbnail server on the same host.
//
// Environment (read by startFakePrint):
//   FAKE_SPEED    simulated print seconds per real second (default 10)
//   FAKE_CAMERA   "down" starts with the camera answering 503
//   FAKE_REPLIES  per-command replies, e.g. "129=silent,131=2": "silent" sends
//                 no response (the command times out after 10 s), a number
//                 answers with that Ack (failed); the state then doesn't change
// Signals (handled once started):
//   SIGUSR1       toggles the camera down (open streams end, new ones get 503) and back
//   SIGUSR2       toggles the printer offline (silent, connections dropped) and back
import { readFileSync } from "node:fs";
import { FakeMjpegSource } from "../test/support/fake-mjpeg.ts";
import { FakePrinter, loadFixture, type ReceivedFrame, type Reply } from "../test/support/fake-printer.ts";
import { FakeThumbnails } from "../test/support/fake-thumbnails.ts";

interface PrintInfo {
  Status: number;
  CurrentLayer: number;
  TotalLayer: number;
  CurrentTicks: number;
  TotalTicks: number;
  Filename: string;
  TaskId: string;
  Progress: number;
  PrintSpeedPct: number;
  [key: string]: unknown;
}

interface FakeStatus {
  Status: {
    CurrentStatus: number[];
    TempOfNozzle: number;
    TempOfHotbed: number;
    TempOfBox: number;
    CurrenCoord: string;
    CurrentFanSpeed: { ModelFan: number; AuxiliaryFan: number; BoxFan: number };
    LightStatus: { SecondLight: number; RgbLight: number[] };
    PrintInfo: PrintInfo;
    [key: string]: unknown;
  };
  TimeStamp: number;
  [key: string]: unknown;
}

export interface FakePrintOptions {
  /** Address the fake printer and camera listen on. 127.0.0.1 by default. */
  host?: string;
  /** Host the thumbnail URLs name (see FakeThumbnailsOptions.urlHost). */
  thumbnailHost?: string;
  /** Fake printer port. A free port by default. */
  printerPort?: number;
  /** Fake camera port. A free port by default. */
  cameraPort?: number;
}

export interface FakePrint {
  printer: FakePrinter;
  camera: FakeMjpegSource;
  thumbnails: FakeThumbnails;
  /** Pushes the current status to every connected client. */
  pushStatus(): void;
  /** Stops the simulation and closes the fake printer and camera. */
  stop(): Promise<void>;
}

function fixturePayload(fixture: string, seq: number): unknown {
  const payload = loadFixture(fixture).frames.find((f) => f.seq === seq)?.payload;
  if (payload === undefined) throw new Error(`${fixture}#${seq} is missing`);
  return payload;
}

/** `TaskStatus` of a job still printing (docs/sdcp-protocol.md). */
const TASK_STATUS_RUNNING = 4;

type HistoryEntry = Record<string, unknown> & { TaskStatus: number; EndTime: number; AlreadyPrintLayer: number };

/**
 * The fake's job history, newest first: the simulated job (running), then the
 * 26 recorded jobs of print-complete.json#28, every thumbnail on the fake
 * thumbnail server.
 */
function seedHistory(info: PrintInfo, speed: number, thumbnails: FakeThumbnails): HistoryEntry[] {
  const recorded = (fixturePayload("print-complete.json", 28) as { Data: { Data: { HistoryDetailList: HistoryEntry[] } } })
    .Data.Data.HistoryDetailList;
  const now = Math.floor(Date.now() / 1000);
  const running: HistoryEntry = {
    Thumbnail: thumbnails.urlFor(info.TaskId),
    TaskName: `/local/${info.Filename}`,
    BeginTime: now - Math.round(info.CurrentTicks / speed),
    EndTime: 0,
    TaskStatus: TASK_STATUS_RUNNING,
    SliceInformation: { layer_height: 0, total_layer_numbers: info.TotalLayer, model_size_x: 0, model_size_y: 0, model_size_z: 0, print_time: info.TotalTicks },
    AlreadyPrintLayer: info.CurrentLayer,
    TaskId: info.TaskId,
    MD5: "",
    TimeLapseVideoStatus: 0,
    TimeLapseVideoUrl: `/local/${info.Filename}`,
    ErrorStatusReason: 0,
  };
  return [
    running,
    ...structuredClone(recorded).map((entry) => ({ ...entry, Thumbnail: thumbnails.urlFor(String(entry.TaskId)) })),
  ];
}

/** Simulated layer height in mm: Z is the layer times this. */
const LAYER_HEIGHT_MM = 0.2;
/** Layers printed at a 130 % speed, so the speed series has a stretch to show. */
const FAST_LAYERS = { from: 40, to: 80 };
/** The part and auxiliary fans start at this layer, as a slicer keeps them off for the first layers. */
const FAN_START_LAYER = 3;

/**
 * Sets the speed, fans, and Z from the current layer: 100 % speed with a 130 %
 * stretch, the part and auxiliary fans off before layer 3, the chamber fan
 * rising with the layer, and Z at layer × layer height.
 */
function followLayer(s: FakeStatus["Status"]): void {
  const layer = s.PrintInfo.CurrentLayer;
  s.PrintInfo.PrintSpeedPct = layer >= FAST_LAYERS.from && layer < FAST_LAYERS.to ? 130 : 100;
  const fansOn = layer >= FAN_START_LAYER;
  s.CurrentFanSpeed = {
    ModelFan: fansOn ? 100 : 0,
    AuxiliaryFan: fansOn ? 40 : 0,
    BoxFan: Math.min(80, 30 + Math.floor(layer / 20) * 5),
  };
  const [x = "0", y = "0"] = s.CurrenCoord.split(",");
  s.CurrenCoord = `${x},${y},${(layer * LAYER_HEIGHT_MM).toFixed(2)}`;
}

/** Parses FAKE_REPLIES ("129=silent,131=2"). */
function parseReplies(text: string): Record<number, Reply> {
  const replies: Record<number, Reply> = {};
  for (const entry of text.split(",").filter(Boolean)) {
    const [cmd, reply] = entry.split("=").map((part) => part.trim());
    if (!cmd || !reply || !/^\d+$/.test(cmd) || !(reply === "silent" || /^\d+$/.test(reply))) {
      throw new Error(`FAKE_REPLIES: "${entry}" is not <cmd>=silent or <cmd>=<ack>`);
    }
    replies[Number(cmd)] = reply === "silent" ? "silent" : Number(reply);
  }
  return replies;
}

/** Starts the fake printer and camera and the print simulation on them. */
export async function startFakePrint(options: FakePrintOptions = {}): Promise<FakePrint> {
  const state = structuredClone(fixturePayload("control-pause-resume-light.json", 11)) as FakeStatus; // printing, light on
  const attributes = fixturePayload("connect-loading.json", 17);
  const speed = Number(process.env.FAKE_SPEED || 10);
  const frames = [1, 2].map((n) => readFileSync(new URL(`../test/fixtures/camera-frame-${n}.jpg`, import.meta.url)));

  // Thumbnails are the camera frames, picked by the task id so each job keeps its own.
  const thumbnails = await FakeThumbnails.start({
    host: options.host,
    urlHost: options.thumbnailHost,
    answer: (taskId) => ({ contentType: "image/jpeg", body: frames[taskId.charCodeAt(0) % frames.length] as Buffer }),
  });
  followLayer(state.Status);
  const history = { entries: seedHistory(state.Status.PrintInfo, speed, thumbnails) };
  const job = history.entries[0] as HistoryEntry;

  /** Ends the simulated job in the history as the printer records it. */
  function endJob(taskStatus: number): void {
    if (job.TaskStatus !== TASK_STATUS_RUNNING) return;
    job.TaskStatus = taskStatus;
    job.EndTime = Math.floor(Date.now() / 1000);
    if (taskStatus === 1) job.AlreadyPrintLayer = state.Status.PrintInfo.TotalLayer;
  }

  const printer = await FakePrinter.start({
    replies: parseReplies(process.env.FAKE_REPLIES ?? ""),
    host: options.host,
    port: options.printerPort,
    history,
  });
  const camera = await FakeMjpegSource.start({
    frameIntervalMs: 200,
    frame: (n) => frames[Math.floor(n / 5) % frames.length] as Buffer,
    status: process.env.FAKE_CAMERA === "down" ? 503 : 200,
    host: options.host,
    port: options.cameraPort,
  });

  function pushStatus(): void {
    state.TimeStamp = Math.floor(Date.now() / 1000);
    printer.push(state);
  }

  function setPrintStatus(code: number, machine = 1): void {
    state.Status.PrintInfo.Status = code;
    state.Status.CurrentStatus = [machine];
    pushStatus();
  }

  /** Acts on a request as the printer would: answers status and attributes, and applies control commands. */
  function onRequest(frame: ReceivedFrame): void {
    const data = (frame.payload as { Data?: { Cmd?: unknown; Data?: Record<string, unknown> } }).Data;
    if (typeof data?.Cmd !== "number") return;
    // A command the fake refuses or ignores changes nothing.
    if ((printer.replies.get(data.Cmd) ?? 0) !== 0) return;
    switch (data.Cmd) {
      case 0: // status request: the printer pushes a status message
        setTimeout(pushStatus, 20);
        break;
      case 1: // attributes request: the printer pushes an attributes message
        setTimeout(() => printer.push(attributes), 20);
        break;
      case 129: // pause: pausing, then paused
        setPrintStatus(5);
        setTimeout(() => setPrintStatus(6), 1500);
        break;
      case 131: // resume: restoring, then printing
        setPrintStatus(12);
        setTimeout(() => setPrintStatus(13), 1500);
        break;
      case 130: // stop: stopping, then stopped
        endJob(3);
        setPrintStatus(1, 0);
        setTimeout(() => setPrintStatus(8, 0), 1500);
        break;
      case 403: {
        const light = data.Data?.LightStatus as { SecondLight?: number } | undefined;
        if (typeof light?.SecondLight === "number") state.Status.LightStatus.SecondLight = light.SecondLight;
        pushStatus();
        break;
      }
    }
  }

  /** Advances the running print once per second; at the end it completes, as the printer reports it. */
  function tick(): void {
    const s = state.Status;
    const info = s.PrintInfo;
    s.TempOfNozzle = 210 + (Math.random() - 0.5) * 0.6;
    s.TempOfHotbed = 60 + (Math.random() - 0.5) * 0.4;
    s.TempOfBox = 30.5 + (Math.random() - 0.5) * 0.2;
    if (info.Status === 13) {
      info.CurrentTicks = Math.min(info.TotalTicks, info.CurrentTicks + speed);
      const fraction = info.CurrentTicks / info.TotalTicks;
      info.Progress = Math.floor(fraction * 100);
      info.CurrentLayer = Math.max(1, Math.round(fraction * info.TotalLayer));
      if (job.TaskStatus === TASK_STATUS_RUNNING) job.AlreadyPrintLayer = info.CurrentLayer;
      followLayer(s);
      if (info.CurrentTicks >= info.TotalTicks) {
        endJob(1);
        // The printer clears the file name and progress once the job completes.
        Object.assign(info, { Status: 9, Progress: 0, Filename: "", TaskId: "" });
        s.CurrentStatus = [0];
        // The part and auxiliary fans stop with the job.
        Object.assign(s.CurrentFanSpeed, { ModelFan: 0, AuxiliaryFan: 0 });
      }
    }
    pushStatus();
  }

  printer.onFrame(onRequest);
  const ticker = setInterval(tick, 1000);

  process.on("SIGUSR1", () => {
    const down = camera.status === 200;
    camera.status = down ? 503 : 200;
    if (down) camera.endStreams();
    console.info(`fake camera ${down ? "down" : "back up"}`);
  });

  let offline = false;
  process.on("SIGUSR2", () => {
    offline = !offline;
    printer.goSilent(offline);
    if (offline) printer.dropClients();
    console.info(`fake printer ${offline ? "offline" : "back online"}`);
  });

  return {
    printer,
    camera,
    thumbnails,
    pushStatus,
    async stop() {
      clearInterval(ticker);
      await printer.close();
      await camera.close();
      await thumbnails.close();
    },
  };
}
