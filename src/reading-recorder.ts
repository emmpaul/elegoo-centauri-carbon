// Turns the snapshot stream into Readings on a fixed cadence (design D1 of
// add-temperature-progress-charts): it keeps only the latest snapshot from the
// store's `change` events, and a 10-second timer records one Reading from it
// while the session is online, and nothing otherwise, so the time without
// contact stays a gap. Pushes are irregular (bursts on transitions, slower
// while paused), so recording on them would not give a fixed grid.
//
// Each Reading is put in a Trace when it is written (design D2): the running
// job's id, or, for 15 minutes after the id goes empty, the last id (the
// cool-down tail). A new id ends the tail at once, and on start the tail of
// the last stored Reading goes on, so a restart during cool-down keeps it.
//
// The recorder also prunes the stored Readings at start and every hour
// (design D4), never deleting the Trace it is writing.
import { EventEmitter } from "node:events";
import type { SnapshotSource } from "./event-detector.ts";
import type { Reading } from "./history-store.ts";
import type { Logger } from "./sdcp-client.ts";
import type { StatusSnapshot } from "./status-store.ts";

/** Time between two Readings (spec: Readings recorded every ten seconds). */
export const READING_INTERVAL_MS = 10_000;

/** How long after a job's id goes empty its Readings still join its Trace (spec: Trace bounds). */
export const TRACE_TAIL_MS = 15 * 60 * 1000;

/** Time between two prunes of the stored Readings (design D4). */
export const PRUNE_INTERVAL_MS = 60 * 60 * 1000;

/** Where Readings are stored (a HistoryStore). */
export interface ReadingStore {
  /** Stores one Reading; false when one with the same time is already stored. */
  addReading(reading: Reading): boolean;
  /** The Readings at or after `since`, oldest first. */
  readingsSince(since: number, now: number): Reading[];
  /** Deletes old untraced Readings and, over the cap, the oldest Traces but `currentTaskId`'s. */
  pruneReadings(now: number, currentTaskId: string | null): number;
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
  #pruneTimer: ReturnType<typeof setInterval> | undefined;
  /** The id of the current or last job; null before any. */
  #lastTaskId: string | null = null;
  /** When `#lastTaskId` went empty (ms since epoch); null while it runs. */
  #emptySince: number | null = null;

  constructor(options: ReadingRecorderOptions) {
    super();
    this.#store = options.store;
    this.#now = options.now ?? Date.now;
    this.#logger = options.logger ?? console;
  }

  /** Follows a store's snapshots, starting with its current one, prunes, and starts the timers. */
  attach(source: SnapshotSource): void {
    this.#resumeTail();
    this.#source = source;
    source.on("change", this.#listener);
    this.#take(source.snapshot);
    this.#timer = setInterval(() => this.#record(), READING_INTERVAL_MS);
    this.#prune();
    this.#pruneTimer = setInterval(() => this.#prune(), PRUNE_INTERVAL_MS);
  }

  /** Stops following the store and stops the timers. */
  close(): void {
    this.#source?.off("change", this.#listener);
    this.#source = undefined;
    clearInterval(this.#timer);
    this.#timer = undefined;
    clearInterval(this.#pruneTimer);
    this.#pruneTimer = undefined;
  }

  #prune(): void {
    const now = this.#now();
    try {
      this.#store.pruneReadings(now, this.#traceAt(now));
    } catch (error) {
      this.#logger.error(`readings not pruned: ${(error as Error).message}`);
    }
  }

  /** The tail of the last stored Reading goes on when that Reading is traced and recent. */
  #resumeTail(): void {
    const now = this.#now();
    let last: Reading | undefined;
    try {
      last = this.#store.readingsSince(now - TRACE_TAIL_MS, now).at(-1);
    } catch (error) {
      this.#logger.error(`last reading not read: ${(error as Error).message}`);
      return;
    }
    if (last?.taskId == null) return;
    this.#lastTaskId = last.taskId;
    // When the id went empty is not stored: the tail runs from the last Reading of the Trace.
    this.#emptySince = last.t;
  }

  #take(snapshot: StatusSnapshot): void {
    this.#latest = snapshot;
    if (snapshot.taskId !== null) {
      this.#lastTaskId = snapshot.taskId;
      this.#emptySince = null;
    } else if (this.#lastTaskId !== null && this.#emptySince === null) {
      this.#emptySince = this.#now();
    }
  }

  /** The Trace a Reading taken now belongs to, or null. */
  #traceAt(now: number): string | null {
    if (this.#lastTaskId === null) return null;
    if (this.#emptySince === null || now - this.#emptySince <= TRACE_TAIL_MS) return this.#lastTaskId;
    return null;
  }

  #record(): void {
    const snapshot = this.#latest;
    if (snapshot === null || snapshot.connection !== "online") return;
    const now = this.#now();
    const reading = readingOf(snapshot, now, this.#traceAt(now));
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
