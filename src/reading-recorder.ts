// Turns the snapshot stream into Readings on a fixed cadence (design D1 of
// add-temperature-progress-charts): it keeps only the latest snapshot from the
// store's `change` events, and a 10-second timer records one Reading from it
// while the session is online, and nothing otherwise, so the time without
// contact stays a gap. Pushes are irregular (bursts on transitions, slower
// while paused), so recording on them would not give a fixed grid.
import { EventEmitter } from "node:events";
import type { SnapshotSource } from "./event-detector.ts";
import type { Reading } from "./history-store.ts";
import type { Logger } from "./sdcp-client.ts";
import type { StatusSnapshot } from "./status-store.ts";

/** Time between two Readings (spec: Readings recorded every ten seconds). */
export const READING_INTERVAL_MS = 10_000;

/** Where Readings are stored (a HistoryStore). */
export interface ReadingStore {
  /** Stores one Reading; false when one with the same time is already stored. */
  addReading(reading: Reading): boolean;
}

export interface ReadingRecorderOptions {
  store: ReadingStore;
  now?: () => number;
  logger?: Logger;
}

type RecorderEvents = { reading: [Reading] };

/** Emits "reading" with each Reading once it is written. */
export class ReadingRecorder extends EventEmitter<RecorderEvents> {
  readonly #store: ReadingStore;
  readonly #now: () => number;
  readonly #logger: Logger;
  readonly #listener = (snapshot: StatusSnapshot) => this.#take(snapshot);
  #source: SnapshotSource | undefined;
  #latest: StatusSnapshot | null = null;
  #timer: ReturnType<typeof setInterval> | undefined;

  constructor(options: ReadingRecorderOptions) {
    super();
    this.#store = options.store;
    this.#now = options.now ?? Date.now;
    this.#logger = options.logger ?? console;
  }

  /** Follows a store's snapshots, starting with its current one, and starts the timer. */
  attach(source: SnapshotSource): void {
    this.#source = source;
    source.on("change", this.#listener);
    this.#take(source.snapshot);
    this.#timer = setInterval(() => this.#record(), READING_INTERVAL_MS);
  }

  /** Stops following the store and stops the timer. */
  close(): void {
    this.#source?.off("change", this.#listener);
    this.#source = undefined;
    clearInterval(this.#timer);
    this.#timer = undefined;
  }

  #take(snapshot: StatusSnapshot): void {
    this.#latest = snapshot;
  }

  #record(): void {
    const snapshot = this.#latest;
    if (snapshot === null || snapshot.connection !== "online") return;
    const reading = readingOf(snapshot, this.#now(), snapshot.taskId);
    let written: boolean;
    try {
      written = this.#store.addReading(reading);
    } catch (error) {
      this.#logger.error(`reading not recorded: ${(error as Error).message}`);
      return;
    }
    if (written) this.emit("reading", reading);
  }
}

/** The Reading of a snapshot at `t`, in the Trace of `taskId`. */
export function readingOf(snapshot: StatusSnapshot, t: number, taskId: string | null): Reading {
  const { nozzle, bed, chamber } = snapshot.temperatures;
  return {
    t,
    taskId,
    nozzle: nozzle.current,
    nozzleTarget: nozzle.target,
    bed: bed.current,
    bedTarget: bed.target,
    chamber: chamber.current,
    progress: snapshot.progress,
    layer: snapshot.layer.current,
    speed: snapshot.speed,
    fanPart: snapshot.fans.part,
    fanAux: snapshot.fans.aux,
    fanBox: snapshot.fans.box,
    z: snapshot.z,
    machineState: snapshot.machineState,
    printState: snapshot.printState,
    light: snapshot.light,
  };
}
