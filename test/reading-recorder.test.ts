import { strict as assert } from "node:assert";
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import type { Reading } from "../src/history-store.ts";
import { PRUNE_INTERVAL_MS, READING_INTERVAL_MS, ReadingRecorder, type ReadingStore } from "../src/reading-recorder.ts";
import type { Logger } from "../src/sdcp-client.ts";
import { emptySnapshot, type StatusSnapshot } from "../src/status-store.ts";

const T0 = 1_794_600_000_000;
const SECOND = 1000;

function silentLogger(): Logger {
  return { info() {}, warn() {}, error() {} };
}

/** An online snapshot of a job printing, with the nozzle at `nozzle` °C. */
function printing(nozzle: number, overrides: Partial<StatusSnapshot> = {}): StatusSnapshot {
  const snapshot = emptySnapshot("online");
  return {
    ...snapshot,
    machineState: { name: "printing", code: 1 },
    printState: { name: "printing", code: 13 },
    taskId: "synthetic-1",
    progress: 42,
    layer: { current: 12, total: 50 },
    temperatures: {
      nozzle: { current: nozzle, target: 220 },
      bed: { current: 59.8, target: 60 },
      chamber: { current: 31.2, target: null },
    },
    speed: 100,
    fans: { part: 100, aux: 40, box: 30 },
    z: 2.4,
    light: "on",
    updatedAt: T0,
    ...overrides,
  };
}

/**
 * Advances the mocked clock to `T0 + ms`, stopping on each whole second:
 * one long tick runs an interval once, with the clock at the tick's end.
 */
function advanceTo(ms: number): void {
  while (Date.now() < T0 + ms) {
    const nextSecond = (Math.floor((Date.now() - T0) / SECOND) + 1) * SECOND;
    mock.timers.tick(Math.min(nextSecond, ms) - (Date.now() - T0));
  }
}

/** A store-like snapshot source the test pushes snapshots through. */
class FakeSource extends EventEmitter<{ change: [StatusSnapshot] }> {
  snapshot: StatusSnapshot = emptySnapshot("connecting");

  push(snapshot: StatusSnapshot): void {
    this.snapshot = snapshot;
    this.emit("change", snapshot);
  }
}

/** Keeps the Readings in memory, refusing a duplicate time like the archive does. */
class MemoryStore implements ReadingStore {
  readings: Reading[] = [];
  /** The arguments of each `pruneReadings` call. */
  prunes: [number, string | null][] = [];

  addReading(reading: Reading): boolean {
    if (this.readings.some((r) => r.t === reading.t)) return false;
    this.readings.push(reading);
    return true;
  }

  readingsSince(since: number): Reading[] {
    return this.readings.filter((r) => r.t >= since).sort((a, b) => a.t - b.t);
  }

  pruneReadings(now: number, currentTaskId: string | null): number {
    this.prunes.push([now, currentTaskId]);
    return 0;
  }
}

describe("ReadingRecorder cadence", () => {
  let source: FakeSource;
  let store: MemoryStore;
  let recorder: ReadingRecorder;
  let emitted: Reading[];

  beforeEach(() => {
    mock.timers.enable({ apis: ["setInterval", "Date"], now: T0 });
    source = new FakeSource();
    store = new MemoryStore();
    recorder = new ReadingRecorder({ store, logger: silentLogger() });
    emitted = [];
    recorder.on("reading", (reading) => emitted.push(reading));
    recorder.attach(source);
  });

  afterEach(() => {
    recorder.close();
    mock.timers.reset();
  });

  it("records 6 Readings with the latest values from pushes every 3 s for 60 s", () => {
    // Pushes at 0.5 s, 3.5 s, …, 59.5 s, each with its own nozzle value.
    const pushTimes: number[] = [];
    for (let at = 500; at < 60 * SECOND; at += 3 * SECOND) pushTimes.push(at);
    for (const at of pushTimes) {
      advanceTo(at);
      source.push(printing(at / SECOND));
    }
    advanceTo(60 * SECOND);

    assert.equal(store.readings.length, 6);
    store.readings.forEach((reading, i) => {
      const t = (i + 1) * READING_INTERVAL_MS;
      assert.equal(reading.t, T0 + t);
      const latest = pushTimes.filter((at) => at < t).at(-1)!;
      assert.equal(reading.nozzle, latest / SECOND);
    });
    assert.deepEqual(store.readings[0], {
      t: T0 + 10 * SECOND,
      taskId: "synthetic-1",
      nozzle: 9.5,
      nozzleTarget: 220,
      bed: 59.8,
      bedTarget: 60,
      chamber: 31.2,
      progress: 42,
      layer: 12,
      speed: 100,
      fanPart: 100,
      fanAux: 40,
      fanBox: 30,
      z: 2.4,
      machineState: { name: "printing", code: 1 },
      printState: { name: "printing", code: 13 },
      light: "on",
    });
    assert.deepEqual(emitted, store.readings);
  });

  it("adds no extra Reading for a burst of 20 pushes in 1 s", () => {
    source.push(printing(200));
    advanceTo(14 * SECOND);
    for (let i = 0; i < 20; i++) {
      advanceTo(14 * SECOND + i * 50);
      source.push(printing(201 + i));
    }
    advanceTo(30 * SECOND);

    assert.deepEqual(
      store.readings.map((r) => [r.t - T0, r.nozzle]),
      [
        [10 * SECOND, 200],
        [20 * SECOND, 220],
        [30 * SECOND, 220],
      ],
    );
  });

  it("records nothing while offline, and resumes after the session is back online", () => {
    source.push(printing(210));
    advanceTo(25 * SECOND);
    source.push({ ...printing(210), connection: "offline" });
    advanceTo(5 * 60 * SECOND + 25 * SECOND);
    assert.equal(store.readings.length, 2);

    source.push({ ...printing(211), connection: "connecting" });
    advanceTo(5 * 60 * SECOND + 35 * SECOND);
    assert.equal(store.readings.length, 2);

    source.push(printing(212));
    advanceTo(5 * 60 * SECOND + 55 * SECOND);
    assert.deepEqual(
      store.readings.map((r) => [r.t - T0, r.nozzle]),
      [
        [10 * SECOND, 210],
        [20 * SECOND, 210],
        [5 * 60 * SECOND + 40 * SECOND, 212],
        [5 * 60 * SECOND + 50 * SECOND, 212],
      ],
    );
  });

  it("emits no reading event for a Reading the store did not write", () => {
    // A Reading already stored at +10 s, as after a clock stepped backwards.
    store.readings.push({ t: T0 + 10 * SECOND } as Reading);
    source.push(printing(200));
    advanceTo(10 * SECOND);
    assert.equal(emitted.length, 0);
    advanceTo(20 * SECOND);
    assert.equal(emitted.length, 1);
  });

  it("stops recording after close", () => {
    source.push(printing(200));
    recorder.close();
    advanceTo(60 * SECOND);
    assert.equal(store.readings.length, 0);
  });
});

describe("ReadingRecorder Trace assignment", () => {
  const MINUTE = 60 * SECOND;
  let source: FakeSource;
  let store: MemoryStore;
  let recorder: ReadingRecorder | undefined;

  beforeEach(() => {
    mock.timers.enable({ apis: ["setInterval", "Date"], now: T0 });
    source = new FakeSource();
    store = new MemoryStore();
  });

  afterEach(() => {
    recorder?.close();
    recorder = undefined;
    mock.timers.reset();
  });

  function start(): void {
    recorder = new ReadingRecorder({ store, logger: silentLogger() });
    recorder.attach(source);
  }

  /** An online idle snapshot: the printer reports no job id. */
  const idle = (): StatusSnapshot => printing(40, { taskId: null, machineState: { name: "idle", code: 0 } });

  /** The Trace of each stored Reading, by its time after T0. */
  const traces = () => new Map(store.readings.map((r) => [r.t - T0, r.taskId]));

  it("puts the Readings up to 15 minutes after the job ends in its Trace, and later ones in none", () => {
    start();
    source.push(printing(220, { taskId: "job-1" }));
    advanceTo(MINUTE + 500);
    // The completion push clears the id at +60.5 s.
    source.push(idle());
    advanceTo(MINUTE + 30 * MINUTE);

    const trace = traces();
    assert.equal(trace.get(10 * SECOND), "job-1");
    assert.equal(trace.get(70 * SECOND), "job-1");
    assert.equal(trace.get(MINUTE + 15 * MINUTE), "job-1");
    assert.equal(trace.get(MINUTE + 15 * MINUTE + 10 * SECOND), null);
    assert.equal(trace.get(MINUTE + 30 * MINUTE), null);
    const inTrace = store.readings.filter((r) => r.taskId === "job-1");
    assert.equal(inTrace.at(-1)!.t, T0 + MINUTE + 15 * MINUTE);
  });

  it("ends the tail when a new job starts 5 minutes after the last one ended", () => {
    start();
    source.push(printing(220, { taskId: "job-1" }));
    advanceTo(MINUTE + 500);
    source.push(idle());
    advanceTo(6 * MINUTE + 500);
    source.push(printing(180, { taskId: "job-2" }));
    advanceTo(30 * MINUTE);

    const trace = traces();
    assert.equal(trace.get(6 * MINUTE), "job-1");
    assert.equal(trace.get(6 * MINUTE + 10 * SECOND), "job-2");
    assert.equal(trace.get(30 * MINUTE), "job-2");
    assert.equal(store.readings.filter((r) => r.taskId === "job-1").at(-1)!.t, T0 + 6 * MINUTE);
  });

  it("continues the tail of a traced Reading stored 5 minutes before it starts", () => {
    store.addReading({ ...readingAt(T0 - 5 * MINUTE), taskId: "job-1" });
    source.push(idle());
    start();
    advanceTo(20 * MINUTE);

    const trace = traces();
    assert.equal(trace.get(10 * SECOND), "job-1");
    assert.equal(trace.get(10 * MINUTE), "job-1");
    assert.equal(trace.get(10 * MINUTE + 10 * SECOND), null);
  });

  for (const [label, stored] of [
    ["untraced", { t: T0 - 5 * 60 * SECOND, taskId: null }],
    ["20 minutes old", { t: T0 - 20 * 60 * SECOND, taskId: "job-1" }],
  ] as const) {
    it(`starts no tail when the last stored Reading is ${label}`, () => {
      store.addReading({ ...readingAt(stored.t), taskId: stored.taskId });
      source.push(idle());
      start();
      advanceTo(MINUTE);
      assert.ok(store.readings.filter((r) => r.t >= T0).every((r) => r.taskId === null));
    });
  }
});

/** A stored Reading at `t` of an idle printer. */
function readingAt(t: number): Reading {
  return {
    t,
    taskId: null,
    nozzle: 40,
    nozzleTarget: 0,
    bed: 30,
    bedTarget: 0,
    chamber: 25,
    progress: 100,
    layer: 50,
    speed: 100,
    fanPart: 0,
    fanAux: 0,
    fanBox: 0,
    z: 10,
    machineState: { name: "idle", code: 0 },
    printState: { name: "completed", code: 16 },
    light: "off",
  };
}

describe("ReadingRecorder pruning", () => {
  let store: MemoryStore;
  let recorder: ReadingRecorder;

  beforeEach(() => {
    mock.timers.enable({ apis: ["setInterval", "Date"], now: T0 });
    store = new MemoryStore();
    recorder = new ReadingRecorder({ store, logger: silentLogger() });
  });

  afterEach(() => {
    recorder.close();
    mock.timers.reset();
  });

  it("prunes at start and again after one hour, sparing the Trace being written", () => {
    const source = new FakeSource();
    source.push(printing(220, { taskId: "job-1" }));
    recorder.attach(source);
    assert.deepEqual(store.prunes, [[T0, "job-1"]]);

    advanceTo(PRUNE_INTERVAL_MS - SECOND);
    assert.equal(store.prunes.length, 1);
    advanceTo(PRUNE_INTERVAL_MS);
    assert.deepEqual(store.prunes, [
      [T0, "job-1"],
      [T0 + PRUNE_INTERVAL_MS, "job-1"],
    ]);
  });

  it("stops pruning after close", () => {
    recorder.attach(new FakeSource());
    recorder.close();
    advanceTo(2 * PRUNE_INTERVAL_MS);
    assert.deepEqual(store.prunes, [[T0, null]]);
  });
});
