import { strict as assert } from "node:assert";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, describe, it } from "node:test";
import {
  HistoryStore,
  SCHEMA_VERSION,
  encodeHistoryCursor,
  jobFromDetail,
  parseHistoryCursor,
} from "../src/history-store.ts";
import type { JobRecord, Reading } from "../src/history-store.ts";
import { loadFixture } from "./support/fake-printer.ts";

/** The 26 `HistoryDetailList` entries of `print-complete.json#28`. */
function fixtureEntries(): Record<string, unknown>[] {
  const frame = loadFixture("print-complete.json").frames.find((f) => f.seq === 28);
  const payload = frame?.payload as { Data: { Data: { HistoryDetailList: Record<string, unknown>[] } } };
  return payload.Data.Data.HistoryDetailList;
}

function records(entries: unknown[]): JobRecord[] {
  return entries.map(jobFromDetail).filter((job) => job !== null);
}

function syntheticEntry(overrides: Record<string, unknown>): Record<string, unknown> {
  return {
    Thumbnail: "http://192.0.2.10/board-resource/history_image/synthetic-1.png",
    TaskName: "/local/test-print-90.gcode",
    BeginTime: 1794600000,
    EndTime: 1794603600,
    TaskStatus: 1,
    SliceInformation: { total_layer_numbers: 50 },
    AlreadyPrintLayer: 50,
    TaskId: "synthetic-1",
    ErrorStatusReason: 0,
    ...overrides,
  };
}

/** A Reading of a job printing layer 12, at `t` ms. */
function reading(t: number, overrides: Partial<Reading> = {}): Reading {
  return {
    t,
    taskId: "synthetic-1",
    nozzle: 220.5,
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
    ...overrides,
  };
}

const T0 = 1_794_600_000_000;
const HOUR = 60 * 60 * 1000;

const dir = mkdtempSync(join(tmpdir(), "ecc-history-"));
after(() => {
  chmodSync(dir, 0o700);
  rmSync(dir, { recursive: true, force: true });
});

let fileCount = 0;
function tempFile(): string {
  return join(dir, `history-${++fileCount}.sqlite`);
}

function versionOf(path: string): number {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
  } finally {
    db.close();
  }
}

describe("HistoryStore.open", () => {
  it("knows schema version 2", () => {
    assert.equal(SCHEMA_VERSION, 2);
  });

  it("reports version 2 for a :memory: archive", () => {
    const store = HistoryStore.open(":memory:");
    assert.equal(store.schemaVersion(), 2);
    store.close();
  });

  it("creates a new file at version 2", () => {
    const path = tempFile();
    const store = HistoryStore.open(path);
    assert.equal(store.schemaVersion(), 2);
    store.close();
    assert.equal(versionOf(path), 2);
  });

  it("upgrades a version 1 file holding jobs and a thumbnail to version 2", () => {
    const path = tempFile();
    const store = HistoryStore.open(path);
    store.upsert(records([
      syntheticEntry({ TaskId: "old-1", BeginTime: 1794500000 }),
      syntheticEntry({ TaskId: "old-2", BeginTime: 1794600000 }),
    ]));
    store.putThumbnail("old-2", "image/png", new Uint8Array([1, 2, 3]));
    const listed = store.list(null, 20);
    const thumbnail = store.thumbnail("old-2");
    store.close();

    // Back to the version 1 schema: step 2 only adds the readings table and its index.
    const db = new DatabaseSync(path);
    db.exec("DROP TABLE readings; PRAGMA user_version = 1");
    db.close();
    assert.equal(versionOf(path), 1);

    const upgraded = HistoryStore.open(path);
    assert.equal(upgraded.schemaVersion(), 2);
    assert.deepEqual(upgraded.list(null, 20), listed);
    assert.deepEqual(upgraded.thumbnail("old-2"), thumbnail);
    upgraded.close();
    assert.equal(versionOf(path), 2);
    const check = new DatabaseSync(path, { readOnly: true });
    const names = check.prepare("SELECT name FROM sqlite_schema WHERE name LIKE 'readings%' ORDER BY name").all();
    check.close();
    assert.deepEqual(names.map((row) => row.name), ["readings", "readings_task"]);
  });

  it("reopens a version 2 file unchanged", () => {
    const path = tempFile();
    HistoryStore.open(path).close();
    const before = new DatabaseSync(path, { readOnly: true });
    const schema = before.prepare("SELECT type, name, sql FROM sqlite_schema ORDER BY name").all();
    before.close();

    HistoryStore.open(path).close();
    assert.equal(versionOf(path), 2);
    const again = new DatabaseSync(path, { readOnly: true });
    assert.deepEqual(again.prepare("SELECT type, name, sql FROM sqlite_schema ORDER BY name").all(), schema);
    again.close();
  });

  it("refuses a file with a newer version and leaves it at that version", () => {
    const path = tempFile();
    const db = new DatabaseSync(path);
    db.exec("PRAGMA user_version = 3");
    db.close();

    assert.throws(
      () => HistoryStore.open(path),
      (error: Error) => {
        assert.match(error.message, /version 3/);
        assert.match(error.message, /version 2/);
        assert.ok(error.message.includes(path), error.message);
        return true;
      },
    );
    assert.equal(versionOf(path), 3);
  });

  it(
    "fails on a read-only directory naming the path and DATA_DIR",
    { skip: process.getuid?.() === 0 ? "root can write a read-only directory" : false },
    () => {
      const roDir = mkdtempSync(join(dir, "ro-"));
      chmodSync(roDir, 0o555);
      try {
        const path = join(roDir, "history.sqlite");
        assert.throws(
          () => HistoryStore.open(path),
          (error: Error) => {
            assert.ok(error.message.includes(path), error.message);
            assert.ok(error.message.includes("DATA_DIR"), error.message);
            return true;
          },
        );
      } finally {
        chmodSync(roDir, 0o700);
      }
    },
  );
});

describe("HistoryStore.upsert", () => {
  it("stores the 26 fixture entries as 26 jobs", () => {
    const store = HistoryStore.open(":memory:");
    const entries = fixtureEntries();
    assert.equal(entries.length, 26);
    assert.equal(store.upsert(records(entries)), 26);

    const jobs = entries.map((entry) => store.job(entry.TaskId as string));
    assert.ok(jobs.every((job) => job !== null));
    const stopped = jobs.filter((job) => job?.fileName === "test-print-15.gcode");
    assert.deepEqual(
      stopped.map((job) => [job?.outcome, job?.layers.printed, job?.layers.total]),
      [["stopped", 16, 19], ["stopped", 11, 19]],
    );
    store.close();
  });

  it("reads the completed fixture job in the API shape", () => {
    const store = HistoryStore.open(":memory:");
    store.upsert(records(fixtureEntries()));
    assert.deepEqual(store.job("27febebe-8552-40e8-9e82-086c014a5502"), {
      id: "27febebe-8552-40e8-9e82-086c014a5502",
      fileName: "test-print-1.gcode",
      startedAt: 1794600358000,
      endedAt: 1794604693000,
      durationSeconds: 4335,
      layers: { printed: 180, total: 180 },
      outcome: "completed",
      taskStatus: 1,
      errorCode: null,
      thumbnail: null,
    });
    store.close();
  });

  it("reads a non-zero ErrorStatusReason as failed", () => {
    const store = HistoryStore.open(":memory:");
    store.upsert(records([syntheticEntry({ ErrorStatusReason: 45 })]));
    const job = store.job("synthetic-1");
    assert.equal(job?.outcome, "failed");
    assert.equal(job?.errorCode, 45);
    assert.equal(job?.taskStatus, 1);
    store.close();
  });

  it("reads TaskStatus 4 as running with no end or duration", () => {
    const store = HistoryStore.open(":memory:");
    store.upsert(records([syntheticEntry({ TaskStatus: 4, AlreadyPrintLayer: 10 })]));
    const job = store.job("synthetic-1");
    assert.equal(job?.outcome, "running");
    assert.equal(job?.startedAt, 1794600000000);
    assert.equal(job?.endedAt, null);
    assert.equal(job?.durationSeconds, null);
    store.close();
  });

  it("counts no change when the same entries are stored again", () => {
    const store = HistoryStore.open(":memory:");
    store.upsert(records(fixtureEntries()));
    assert.equal(store.upsert(records(fixtureEntries())), 0);
    store.close();
  });

  it("counts a job whose details changed", () => {
    const store = HistoryStore.open(":memory:");
    store.upsert(records([syntheticEntry({ TaskStatus: 4 })]));
    assert.equal(store.upsert(records([syntheticEntry({ TaskStatus: 1 })])), 1);
    assert.equal(store.job("synthetic-1")?.outcome, "completed");
    store.close();
  });

  it("skips an entry without a TaskId and stores the rest", () => {
    const store = HistoryStore.open(":memory:");
    const entries: unknown[] = [
      syntheticEntry({ TaskId: undefined }),
      syntheticEntry({ TaskId: "" }),
      null,
      syntheticEntry({ TaskId: "synthetic-2" }),
      syntheticEntry({ TaskId: "synthetic-3" }),
    ];
    assert.equal(jobFromDetail(entries[0]), null);
    assert.equal(store.upsert(records(entries)), 2);
    assert.notEqual(store.job("synthetic-2"), null);
    assert.notEqual(store.job("synthetic-3"), null);
    store.close();
  });

  it("defaults missing numbers to 0 and takes the last path segment as the file name", () => {
    const job = jobFromDetail({ TaskId: "synthetic-4", TaskName: "/local/sub/test-print-91.gcode", BeginTime: "x" });
    assert.equal(job?.fileName, "test-print-91.gcode");
    assert.equal(job?.beginTime, 0);
    assert.equal(job?.layersTotal, 0);
    assert.equal(job?.thumbnailUrl, null);
  });
});

describe("HistoryStore.list", () => {
  it("pages 26 jobs as 20 then 6, newest first", () => {
    const store = HistoryStore.open(":memory:");
    const entries = fixtureEntries();
    store.upsert(records(entries));

    const first = store.list(null, 20);
    assert.equal(first.jobs.length, 20);
    assert.notEqual(first.next, null);
    const second = store.list(first.next, 20);
    assert.equal(second.jobs.length, 6);
    assert.equal(second.next, null);

    const expected = [...entries]
      .sort((a, b) => (b.BeginTime as number) - (a.BeginTime as number))
      .map((entry) => entry.TaskId);
    assert.deepEqual([...first.jobs, ...second.jobs].map((job) => job.id), expected);
    assert.equal(first.jobs[0]?.fileName, "test-print-2.gcode");
    store.close();
  });

  it("answers next null when the jobs fit exactly in one page", () => {
    const store = HistoryStore.open(":memory:");
    store.upsert(records(fixtureEntries()));
    assert.equal(store.list(null, 26).next, null);
    assert.equal(store.list(null, 25).jobs.length, 25);
    assert.notEqual(store.list(null, 25).next, null);
    store.close();
  });

  it("keeps a stable order without duplicates or gaps for equal start times", () => {
    const store = HistoryStore.open(":memory:");
    const ids = ["a-1", "b-2", "c-3", "d-4", "e-5", "f-6", "g-7"];
    store.upsert(records(ids.map((id, i) => syntheticEntry({ TaskId: id, BeginTime: i < 5 ? 1794600000 : 1794500000 }))));

    const seen: string[] = [];
    let before: string | null = null;
    for (let pages = 0; pages < 10; pages++) {
      const page = store.list(before, 2);
      seen.push(...page.jobs.map((job) => job.id));
      before = page.next;
      if (before === null) break;
    }
    assert.deepEqual(seen, ["e-5", "d-4", "c-3", "b-2", "a-1", "g-7", "f-6"]);
    store.close();
  });

  it("encodes and parses a cursor", () => {
    const cursor = { beginTime: 1794600358, taskId: "27febebe-8552-40e8-9e82-086c014a5502" };
    assert.equal(encodeHistoryCursor(cursor), "1794600358_27febebe-8552-40e8-9e82-086c014a5502");
    assert.deepEqual(parseHistoryCursor(encodeHistoryCursor(cursor)), cursor);
  });

  it("round-trips a cursor for any task id and start time", () => {
    const ids = ["b_2", "a".repeat(65), "id with space", "id;DROP", "id\n", "~x", "é", "_", "-"];
    for (const taskId of ids) {
      for (const beginTime of [0, -1, 1794600358, 1e20]) {
        const cursor = { beginTime, taskId };
        assert.deepEqual(parseHistoryCursor(encodeHistoryCursor(cursor)), cursor, JSON.stringify(cursor));
      }
    }
    assert.equal(encodeHistoryCursor({ beginTime: 101, taskId: "b_2" }), "101_~Yl8y");
  });

  it("pages past jobs whose cursor needs encoding", () => {
    const store = HistoryStore.open(":memory:");
    store.upsert(records([
      syntheticEntry({ TaskId: "b_2", BeginTime: -5 }),
      syntheticEntry({ TaskId: "a".repeat(70), BeginTime: -5 }),
      syntheticEntry({ TaskId: "c 3", BeginTime: 101 }),
    ]));
    const seen: string[] = [];
    let before: string | null = null;
    for (let pages = 0; pages < 10; pages++) {
      const page = store.list(before, 1);
      seen.push(...page.jobs.map((job) => job.id));
      before = page.next;
      if (before === null) break;
    }
    assert.deepEqual(seen, ["c 3", "b_2", "a".repeat(70)]);
    store.close();
  });

  it("rejects malformed cursors", () => {
    const store = HistoryStore.open(":memory:");
    const bad = ["", "abc", "_id", "123_", "123", "1.5_id", "+1_id", "01_id", "1e3_id", " 1_id", "-0_id",
      "NaN_id", "Infinity_id", "123_id with space", "123_id;DROP", `123_${"a".repeat(65)}`, "123_id\n",
      "123_~", "123_~!!", "123_~YWJj", "123_~Yl8y=", "123_~gA"];
    for (const cursor of bad) {
      assert.equal(parseHistoryCursor(cursor), null, cursor);
      assert.throws(() => store.list(cursor, 20), RangeError, cursor);
    }
    store.close();
  });

  it("rejects a limit that is not a positive integer", () => {
    const store = HistoryStore.open(":memory:");
    for (const limit of [0, -1, 1.5, Number.NaN]) assert.throws(() => store.list(null, limit), RangeError);
    store.close();
  });

  it("lists nothing from an empty archive", () => {
    const store = HistoryStore.open(":memory:");
    assert.deepEqual(store.list(null, 20), { jobs: [], next: null });
    store.close();
  });
});

describe("HistoryStore thumbnails", () => {
  const png = (size: number, fill: number) => new Uint8Array(size).fill(fill);

  it("stores and returns a thumbnail, which the job then lists", () => {
    const store = HistoryStore.open(":memory:");
    store.upsert(records([syntheticEntry({})]));
    assert.equal(store.thumbnail("synthetic-1"), null);
    store.putThumbnail("synthetic-1", "image/png", png(10, 7));
    const thumbnail = store.thumbnail("synthetic-1");
    assert.equal(thumbnail?.contentType, "image/png");
    assert.deepEqual([...(thumbnail?.bytes ?? [])], Array(10).fill(7));
    assert.equal(store.job("synthetic-1")?.thumbnail, "/api/history/thumbnail?id=synthetic-1");
    assert.equal(store.thumbnail("unknown"), null);
    store.close();
  });

  it("drops the oldest jobs' thumbnails past the total limit and keeps the jobs", () => {
    const store = HistoryStore.open(":memory:", { thumbnailTotalBytes: 1024 });
    const ids = ["old-1", "old-2", "new-3", "new-4"];
    store.upsert(records(ids.map((id, i) => syntheticEntry({ TaskId: id, BeginTime: 1794600000 + i * 100 }))));

    // Newest first, as the sync fetches them.
    for (const id of [...ids].reverse()) store.putThumbnail(id, "image/png", png(400, 1));

    assert.equal(store.thumbnail("new-4")?.bytes.byteLength, 400);
    assert.equal(store.thumbnail("new-3")?.bytes.byteLength, 400);
    assert.equal(store.thumbnail("old-2"), null);
    assert.equal(store.thumbnail("old-1"), null);
    const listed = store.list(null, 20).jobs;
    assert.deepEqual(listed.map((job) => [job.id, job.thumbnail !== null]), [
      ["new-4", true],
      ["new-3", true],
      ["old-2", false],
      ["old-1", false],
    ]);
    // A dropped thumbnail is not fetched again.
    assert.deepEqual(store.jobsNeedingThumbnail(3), []);
    store.close();
  });

  it("lists jobs needing a thumbnail, newest first, until 3 failures", () => {
    const store = HistoryStore.open(":memory:");
    store.upsert(records([
      syntheticEntry({ TaskId: "older", BeginTime: 1794500000, Thumbnail: "http://192.0.2.10/board-resource/history_image/older.png" }),
      syntheticEntry({ TaskId: "newer", BeginTime: 1794600000, Thumbnail: "http://192.0.2.10/board-resource/history_image/newer.png" }),
      syntheticEntry({ TaskId: "no-url", Thumbnail: undefined }),
    ]));
    assert.deepEqual(store.jobsNeedingThumbnail(3), [
      { taskId: "newer", url: "http://192.0.2.10/board-resource/history_image/newer.png" },
      { taskId: "older", url: "http://192.0.2.10/board-resource/history_image/older.png" },
    ]);

    store.recordThumbnailFailure("older");
    store.recordThumbnailFailure("older");
    assert.deepEqual(store.jobsNeedingThumbnail(3).map((job) => job.taskId), ["newer", "older"]);
    store.recordThumbnailFailure("older");
    assert.deepEqual(store.jobsNeedingThumbnail(3).map((job) => job.taskId), ["newer"]);

    store.putThumbnail("newer", "image/jpeg", png(5, 2));
    assert.deepEqual(store.jobsNeedingThumbnail(3), []);
    store.close();
  });

  it("keeps a stored thumbnail across an upsert of the same job", () => {
    const store = HistoryStore.open(":memory:");
    store.upsert(records([syntheticEntry({ TaskStatus: 4 })]));
    store.putThumbnail("synthetic-1", "image/png", png(3, 9));
    store.upsert(records([syntheticEntry({ TaskStatus: 1 })]));
    assert.equal(store.thumbnail("synthetic-1")?.bytes.byteLength, 3);
    store.close();
  });
});

describe("HistoryStore readings", () => {
  it("returns Readings oldest first, round-tripping every field", () => {
    const store = HistoryStore.open(":memory:");
    const idle = reading(T0 + 20_000, {
      taskId: null,
      nozzle: null,
      nozzleTarget: null,
      bed: 25,
      bedTarget: 0,
      chamber: null,
      progress: null,
      layer: null,
      speed: null,
      fanPart: null,
      fanAux: 0,
      fanBox: null,
      z: null,
      machineState: { name: "idle", code: 0 },
      printState: { name: "completed", code: 9 },
      light: "off",
    });
    const unknown = reading(T0 + 10_000, {
      machineState: { name: "unknown", code: null },
      printState: { name: "unknown", code: null },
      light: "unknown",
    });
    const printing = reading(T0);
    for (const item of [idle, printing, unknown]) assert.equal(store.addReading(item), true);
    assert.deepEqual(store.readingsSince(T0, T0 + HOUR), [printing, unknown, idle]);
    assert.deepEqual(store.readingsSince(T0 + 10_000, T0 + HOUR), [unknown, idle]);
    store.close();
  });

  it("clamps since to the last 24 hours", () => {
    const store = HistoryStore.open(":memory:");
    const now = T0 + 30 * HOUR;
    for (const hours of [0, 5, 6, 29]) store.addReading(reading(T0 + hours * HOUR, { taskId: null }));
    assert.deepEqual(store.readingsSince(0, now).map((item) => item.t), [T0 + 6 * HOUR, T0 + 29 * HOUR]);
    assert.deepEqual(store.readingsSince(now - HOUR, now).map((item) => item.t), [T0 + 29 * HOUR]);
    store.close();
  });

  it("marks a Trace with a 40 s gap partial and one with 10 s steps complete", () => {
    const store = HistoryStore.open(":memory:");
    for (let i = 0; i < 6; i++) store.addReading(reading(T0 + i * 10_000, { taskId: "steady" }));
    for (const offset of [0, 10_000, 50_000, 60_000]) {
      store.addReading(reading(T0 + HOUR + offset, { taskId: "gapped" }));
    }
    store.addReading(reading(T0 + 2 * HOUR, { taskId: null }));

    const steady = store.trace("steady");
    assert.equal(steady?.taskId, "steady");
    assert.equal(steady?.partial, false);
    assert.deepEqual(steady?.readings.map((item) => item.t), [0, 1, 2, 3, 4, 5].map((i) => T0 + i * 10_000));

    const gapped = store.trace("gapped");
    assert.equal(gapped?.partial, true);
    assert.equal(gapped?.readings.length, 4);
    assert.equal(store.trace("unknown"), null);
    store.close();
  });

  it("ignores a duplicate time without throwing", () => {
    const store = HistoryStore.open(":memory:");
    assert.equal(store.addReading(reading(T0)), true);
    assert.equal(store.addReading(reading(T0, { nozzle: 100 })), false);
    assert.deepEqual(store.readingsSince(T0, T0 + HOUR), [reading(T0)]);
    store.close();
  });
});

describe("HistoryStore.pruneReadings", () => {
  it("deletes untraced Readings older than 24 hours and keeps traced ones", () => {
    const store = HistoryStore.open(":memory:");
    const now = T0 + 30 * HOUR;
    for (let hours = 0; hours <= 30; hours++) store.addReading(reading(T0 + hours * HOUR, { taskId: null }));
    store.addReading(reading(T0 + 30 * 60_000, { taskId: "old-job" }));

    assert.equal(store.pruneReadings(now, null), 6);
    assert.deepEqual(
      store.readingsSince(0, now).map((item) => item.t),
      Array.from({ length: 25 }, (_, i) => T0 + (6 + i) * HOUR),
    );
    assert.equal(store.trace("old-job")?.readings.length, 1);
    store.close();
  });

  it("deletes the oldest Traces whole under the cap, never the current one, and keeps the jobs", () => {
    const store = HistoryStore.open(":memory:", { readingsMaxRows: 10 });
    const ids = ["job-1", "job-2", "job-3", "job-4"];
    store.upsert(records(ids.map((id, i) => syntheticEntry({ TaskId: id, BeginTime: 1794600000 + i * 3600 }))));
    // job-1 runs first but is still the current job; each Trace holds 4 Readings.
    ids.forEach((id, i) => {
      for (let n = 0; n < 4; n++) store.addReading(reading(T0 + i * HOUR + n * 10_000, { taskId: id }));
    });
    store.addReading(reading(T0 + 5 * HOUR, { taskId: null }));

    // 17 rows: job-2 goes (13), then job-3 (9); job-1 is current, so it stays.
    assert.equal(store.pruneReadings(T0 + 6 * HOUR, "job-1"), 8);
    assert.equal(store.trace("job-1")?.readings.length, 4);
    assert.equal(store.trace("job-2"), null);
    assert.equal(store.trace("job-3"), null);
    assert.equal(store.trace("job-4")?.readings.length, 4);
    assert.equal(store.readingsSince(0, T0 + 6 * HOUR).length, 9);
    assert.deepEqual(store.list(null, 20).jobs.map((job) => job.id), ["job-4", "job-3", "job-2", "job-1"]);

    // Without a current job, the oldest Trace goes next.
    store.addReading(reading(T0 + 5 * HOUR + 10_000, { taskId: null }));
    store.addReading(reading(T0 + 5 * HOUR + 20_000, { taskId: null }));
    assert.equal(store.pruneReadings(T0 + 6 * HOUR, null), 4);
    assert.equal(store.trace("job-1"), null);
    assert.equal(store.trace("job-4")?.readings.length, 4);
    store.close();
  });
});
