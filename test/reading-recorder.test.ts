import { strict as assert } from "node:assert";
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import type { Reading } from "../src/history-store.ts";
import { READING_INTERVAL_MS, ReadingRecorder, type ReadingStore } from "../src/reading-recorder.ts";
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

  addReading(reading: Reading): boolean {
    if (this.readings.some((r) => r.t === reading.t)) return false;
    this.readings.push(reading);
    return true;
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
