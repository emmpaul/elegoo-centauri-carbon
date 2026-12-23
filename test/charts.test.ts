// The Charts section of the dashboard (web/charts.ts): the chart model of the
// spec's scenarios, read on UTC, with synthetic Readings every 10 s.
process.env.TZ = "UTC";

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Reading } from "../src/history-store.ts";
import type { PrintStateName } from "../src/status-store.ts";
import "./support/web-modules.ts";

const { ChartsLoader, chartModel, chartReadout, chartsStatusView, readoutText, TABLE_COLUMNS, tableRows } = await import("../web/charts.ts");

const MIN = 60_000;
/** 2026-11-13 at hh:mm UTC. */
const at = (hh: number, mm: number, ss = 0) => Date.UTC(2026, 10, 13, hh, mm, ss);

const PRINT_CODES: Partial<Record<PrintStateName, number>> = { printing: 13, paused: 6, preparing: 16, idle: 0 };

/** A printing Reading at `t`, with a variant's fields on top. */
function reading(t: number, patch: Partial<Reading> & { state?: PrintStateName } = {}): Reading {
  const { state = "printing", ...rest } = patch;
  return {
    t,
    taskId: "task-1",
    nozzle: 210.1,
    nozzleTarget: 210,
    bed: 59.9,
    bedTarget: 60,
    chamber: 30.5,
    progress: 42,
    layer: 210,
    speed: 100,
    fanPart: 100,
    fanAux: 40,
    fanBox: 30,
    z: 42.2,
    machineState: { name: state === "idle" ? "idle" : "printing", code: state === "idle" ? 0 : 1 },
    printState: { name: state, code: PRINT_CODES[state] ?? null },
    light: "on",
    ...rest,
  };
}

/** One Reading every 10 s from `from` to `to` (inclusive), each built by `make`. */
function every10s(from: number, to: number, make: (t: number) => Reading = (t) => reading(t)): Reading[] {
  const out: Reading[] = [];
  for (let t = from; t <= to; t += 10_000) out.push(make(t));
  return out;
}

describe("chart model", () => {
  it("leaves one offline gap from 16:20 to 16:28, with no segment crossing it", () => {
    const readings = [...every10s(at(16, 0), at(16, 20)), ...every10s(at(16, 28), at(16, 40))];
    const model = chartModel(readings, "1h", at(16, 40));
    assert.deepEqual(model.gaps, [{ from: at(16, 20), to: at(16, 28) }]);
    for (const panel of model.panels) {
      for (const series of panel.series) {
        assert.equal(series.segments.length, 2, `${series.key} is split at the gap`);
        for (const segment of series.segments) {
          const crosses = segment.some(([t], i) => i > 0 && segment[i - 1]![0] <= at(16, 20) && t >= at(16, 28));
          assert.equal(crosses, false, `${series.key} does not cross the gap`);
        }
      }
    }
  });

  it("shades a paused span from 15:10 to 15:20", () => {
    const readings = every10s(at(15, 0), at(15, 30), (t) => reading(t, { state: t >= at(15, 10) && t < at(15, 20) ? "paused" : "printing" }));
    const model = chartModel(readings, "1h", at(15, 30));
    const paused = model.states.filter((s) => s.state === "paused");
    assert.deepEqual(paused, [{ from: at(15, 10), to: at(15, 20), state: "paused", label: "Paused", shaded: true }]);
    assert.ok(model.states.filter((s) => s.state === "printing").every((s) => !s.shaded));
  });

  it("names a material change on the strip and shades it", () => {
    const readings = every10s(at(15, 0), at(15, 5), (t) => reading(t, { machineState: { name: t >= at(15, 2) ? "loading-material" : "printing", code: t >= at(15, 2) ? 10 : 1 } }));
    const material = chartModel(readings, "1h", at(15, 5)).states.find((s) => s.state === "material");
    assert.equal(material?.label, "Material change");
    assert.equal(material?.shaded, true);
  });

  it("gives hidden series no segments, and hides a heater's target with it", () => {
    const readings = every10s(at(15, 0), at(15, 10));
    const model = chartModel(readings, "1h", at(15, 10), new Set(["fanAux", "nozzle"]));
    const series = Object.fromEntries(model.panels.flatMap((p) => p.series).map((s) => [s.key, s]));
    for (const key of ["fanAux", "nozzle", "nozzleTarget"]) {
      assert.equal(series[key]!.hidden, true, key);
      assert.deepEqual(series[key]!.segments, [], key);
    }
    assert.equal(series.bed!.segments.length, 1);
    assert.equal(series.bedTarget!.dashed, true);
  });

  it("gives each chart one y scale: Temperatures in °C, Job 0 to 100 %", () => {
    const model = chartModel(every10s(at(15, 0), at(15, 10)), "1h", at(15, 10));
    const [temperatures, job] = model.panels;
    assert.equal(temperatures.unit, "°C");
    assert.deepEqual([temperatures.y.min, temperatures.y.max], [0, 250]);
    assert.deepEqual(temperatures.series.map((s) => s.key), ["nozzle", "nozzleTarget", "bed", "bedTarget", "chamber"]);
    assert.equal(job.unit, "%");
    assert.deepEqual([job.y.min, job.y.max], [0, 100]);
    assert.deepEqual(job.series.map((s) => s.key), ["progress", "speed", "fanPart", "fanAux", "fanBox"]);
  });

  it("shares one time scale: fixed ranges end now, This job starts at its first Reading, a Trace ends at its last", () => {
    const readings = every10s(at(15, 0), at(15, 30));
    assert.deepEqual([chartModel(readings, "3h", at(15, 40)).t0, chartModel(readings, "3h", at(15, 40)).t1], [at(12, 40), at(15, 40)]);
    assert.deepEqual([chartModel(readings, "job", at(15, 40)).t0, chartModel(readings, "job", at(15, 40)).t1], [at(15, 0), at(15, 40)]);
    const trace = chartModel(readings, "trace", at(18, 0));
    assert.deepEqual([trace.t0, trace.t1], [at(15, 0), at(15, 30)]);
    assert.deepEqual(trace.gaps, [], "a Trace has no trailing gap to now");
    assert.deepEqual(chartModel(readings, "job", at(15, 40)).gaps, [{ from: at(15, 30), to: at(15, 40) }], "silence up to now is offline");
  });

  it("puts time ticks on whole local steps", () => {
    const model = chartModel(every10s(at(14, 0), at(17, 0)), "3h", at(17, 0, 30));
    assert.deepEqual(model.timeTicks.map((t) => t.label), ["14:30", "15:00", "15:30", "16:00", "16:30", "17:00"]);
  });

  it("marks the light's on spans", () => {
    const readings = every10s(at(15, 0), at(15, 10), (t) => reading(t, { light: t < at(15, 5) ? "on" : "off" }));
    assert.deepEqual(chartModel(readings, "1h", at(15, 10)).light, [{ from: at(15, 0), to: at(15, 5) }]);
  });
});

describe("chart readout", () => {
  const readings = [...every10s(at(15, 30), at(15, 50)), ...every10s(at(15, 58), at(16, 10))];

  it("lists every field of the Reading nearest 15:42", () => {
    const view = chartReadout(readings, at(15, 42, 4));
    assert.deepEqual(view, {
      time: "15:42",
      offline: false,
      state: "Printing",
      light: "Light on",
      fields: [
        { key: "nozzle", label: "Nozzle", value: "210.1° / 210°" },
        { key: "bed", label: "Bed", value: "59.9° / 60°" },
        { key: "chamber", label: "Chamber", value: "30.5°" },
        { key: "progress", label: "Progress", value: "42%" },
        { key: "speed", label: "Speed", value: "100%" },
        { key: "fanPart", label: "Part fan", value: "100%" },
        { key: "fanAux", label: "Aux fan", value: "40%" },
        { key: "fanBox", label: "Chamber fan", value: "30%" },
        { key: "layer", label: "Layer", value: "210" },
        { key: "z", label: "Z", value: "42.2 mm" },
      ],
    });
    assert.equal(readoutText(view), "15:42 · Printing · Light on · Nozzle 210.1° / 210° · Bed 59.9° / 60° · Chamber 30.5° · Progress 42% · Speed 100% · Part fan 100% · Aux fan 40% · Chamber fan 30% · Layer 210 · Z 42.2 mm");
  });

  it("reads offline for a time inside a gap", () => {
    const view = chartReadout(readings, at(15, 54));
    assert.deepEqual(view, { time: "15:54", offline: true, state: null, light: null, fields: [] });
    assert.equal(readoutText(view), "15:54 · offline");
  });

  it("leaves a hidden series out", () => {
    const keys = chartReadout(readings, at(15, 42), new Set(["fanAux"])).fields.map((f) => f.key);
    assert.ok(!keys.includes("fanAux"));
    assert.ok(keys.includes("fanBox"));
  });
});

describe("chart table", () => {
  it("gives 30 rows for 30 minutes of Readings, with every series, layer, and Z", () => {
    const rows = tableRows(chartModel(every10s(at(15, 0), at(15, 30)), "job", at(15, 30)));
    assert.deepEqual(TABLE_COLUMNS, ["Time", "State", "Nozzle", "Nozzle target", "Bed", "Bed target", "Chamber", "Progress", "Speed", "Part fan", "Aux fan", "Chamber fan", "Layer", "Z"]);
    assert.equal(rows.length, 30);
    assert.deepEqual([rows[0]!.t, rows.at(-1)!.t], [at(15, 29), at(15, 0)], "newest first");
    assert.deepEqual(rows[0]!.cells, ["15:29", "Printing", "210.1°", "210°", "59.9°", "60°", "30.5°", "42%", "100%", "100%", "40%", "30%", "210", "42.2 mm"]);
  });

  it("takes the Reading nearest each whole minute", () => {
    const readings = [reading(at(15, 0, 50), { layer: 1 }), reading(at(15, 1, 4), { layer: 2 }), reading(at(15, 1, 14), { layer: 3 })];
    const rows = tableRows(chartModel(readings, "job", at(15, 1, 20)));
    assert.deepEqual(rows.map((r) => [r.t, r.cells[12]]), [[at(15, 1), "2"]]);
  });

  it("covers the whole range, reading Offline where no Reading is near", () => {
    const readings = [...every10s(at(16, 0), at(16, 20)), ...every10s(at(16, 28), at(16, 40))];
    const rows = tableRows(chartModel(readings, "1h", at(16, 40)));
    assert.equal(rows.length, 60);
    const row = rows.find((r) => r.t === at(16, 24))!;
    assert.equal(row.offline, true);
    assert.deepEqual(row.cells, ["16:24", "Offline", ...Array(12).fill("—")]);
  });

  it("keeps a hidden series, and shows a missing value and a target that is off", () => {
    const readings = every10s(at(15, 0), at(15, 5), (t) => reading(t, { nozzleTarget: 0, chamber: null }));
    const { cells } = tableRows(chartModel(readings, "job", at(15, 5), new Set(["nozzle"])))[0]!;
    assert.deepEqual(cells.slice(2, 7), ["210.1°", "off", "59.9°", "60°", "—"]);
  });
});

describe("charts loader", () => {
  const NOW = at(16, 0);

  /** A loader over a stub fetch that answers `answer(path)`, recording every path. */
  function loader(answer: (path: string) => Response = () => Response.json({ readings: [reading(NOW - 10_000)] })) {
    const paths: string[] = [];
    const host = {
      fetch: async (path: string) => {
        paths.push(path);
        return answer(path);
      },
      render: () => undefined,
      unauthorized: () => undefined,
      now: () => NOW,
    };
    return { charts: new ChartsLoader(host), paths };
  }

  it("selects This job while a job runs, loading its Trace", async () => {
    const { charts, paths } = loader();
    await charts.open();
    await charts.job("task-1");
    assert.equal(charts.state.range, "job");
    assert.equal(charts.state.jobAvailable, true);
    assert.deepEqual(paths, ["/api/history/trace?id=task-1"]);
    assert.equal(charts.state.status, "ready");
  });

  it("selects 3 h when idle, with This job disabled", async () => {
    const { charts, paths } = loader();
    await charts.open();
    await charts.job(null);
    assert.equal(charts.state.range, "3h");
    assert.equal(charts.state.jobAvailable, false);
    assert.deepEqual(paths, [`/api/readings?since=${NOW - 3 * 60 * MIN}`]);
    await charts.select("job");
    assert.equal(charts.state.range, "3h", "This job cannot be chosen while idle");
  });

  it("requests nothing while closed, and loads on open", async () => {
    const { charts, paths } = loader();
    await charts.job(null);
    charts.reading(reading(NOW));
    await charts.select("1h");
    assert.deepEqual(paths, []);
    await charts.open();
    assert.deepEqual(paths, [`/api/readings?since=${NOW - 60 * MIN}`]);
  });

  it("appends a reading event without a request, and loads again on reconnect", async () => {
    const { charts, paths } = loader();
    await charts.open();
    await charts.job("task-1");
    charts.reading(reading(NOW));
    assert.equal(charts.state.readings.length, 2);
    assert.equal(paths.length, 1);
    charts.reading(reading(NOW + 10_000, { taskId: "task-2" }));
    assert.equal(charts.state.readings.length, 2, "another job's Reading stays out of This job");
    await charts.reconnected();
    assert.equal(paths.length, 2);
  });

  it("shows a job with no Reading yet as empty, and a failed request with Retry", async () => {
    const empty = loader(() => Response.json({ error: { code: "not-found" } }, { status: 404 }));
    await empty.charts.open();
    await empty.charts.job("task-1");
    assert.deepEqual(chartsStatusView(empty.charts.state), { message: "No readings yet", retry: false });
    const failing = loader(() => Response.json({}, { status: 500 }));
    await failing.charts.open();
    await failing.charts.job(null);
    assert.deepEqual(chartsStatusView(failing.charts.state), { message: "Charts unavailable", retry: true });
  });
});
