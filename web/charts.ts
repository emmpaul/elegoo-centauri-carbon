// The dashboard's Charts section (design D7): a pure model that turns Readings
// (docs/api.md) into what the two charts draw. Besides types it imports only
// the view rules of ./view.js, so `node --test` tests it and the browser loads
// it as /charts.js.
import type { Reading } from "../src/history-store.ts";
import { clock } from "./view.js";

/** The recorder's cadence (design D1). */
export const READING_STEP_MS = 10_000;
/** Readings further apart than this leave an offline gap (three missed Readings). */
export const READING_GAP_MS = 30_000;

const MIN = 60_000;
const HOUR = 60 * MIN;

/** The range chips (spec: Chart time ranges). */
export type ChartRange = "job" | "1h" | "3h" | "24h";
/** A range, or a stored job's whole Trace (spec: Trace of a past job). */
export type ChartSpan = ChartRange | "trace";

/** Length of the fixed ranges. */
export const RANGE_MS: Record<Exclude<ChartRange, "job">, number> = { "1h": HOUR, "3h": 3 * HOUR, "24h": 24 * HOUR };

export type SeriesKey = "nozzle" | "nozzleTarget" | "bed" | "bedTarget" | "chamber" | "progress" | "speed" | "fanPart" | "fanAux" | "fanBox";

/** One line of a chart. Colours are palette slots by entity, never by rank (design D8). */
export interface SeriesDef {
  key: SeriesKey;
  label: string;
  color: string;
  /** "°" or "%": the readout's unit. */
  unit: string;
  /** Drawn as steps (set values) rather than a line between Readings. */
  step: boolean;
  /** A heater's target: dashed, in its heater's colour, hidden with it. */
  targetOf?: SeriesKey;
  get(reading: Reading): number | null;
}

export const TEMPERATURE_SERIES: SeriesDef[] = [
  { key: "nozzle", label: "Nozzle", color: "var(--series-2)", unit: "°", step: false, get: (r) => r.nozzle },
  { key: "nozzleTarget", label: "Nozzle target", color: "var(--series-2)", unit: "°", step: true, targetOf: "nozzle", get: (r) => r.nozzleTarget },
  { key: "bed", label: "Bed", color: "var(--series-1)", unit: "°", step: false, get: (r) => r.bed },
  { key: "bedTarget", label: "Bed target", color: "var(--series-1)", unit: "°", step: true, targetOf: "bed", get: (r) => r.bedTarget },
  { key: "chamber", label: "Chamber", color: "var(--series-3)", unit: "°", step: false, get: (r) => r.chamber },
];

export const JOB_SERIES: SeriesDef[] = [
  { key: "progress", label: "Progress", color: "var(--series-1)", unit: "%", step: false, get: (r) => r.progress },
  { key: "speed", label: "Speed", color: "var(--series-2)", unit: "%", step: true, get: (r) => r.speed },
  { key: "fanPart", label: "Part fan", color: "var(--series-3)", unit: "%", step: true, get: (r) => r.fanPart },
  { key: "fanAux", label: "Aux fan", color: "var(--series-4)", unit: "%", step: true, get: (r) => r.fanAux },
  { key: "fanBox", label: "Chamber fan", color: "var(--series-5)", unit: "%", step: true, get: (r) => r.fanBox },
];

/** A time and a value. */
export type Point = [t: number, value: number];

export interface SeriesModel {
  key: SeriesKey;
  label: string;
  color: string;
  dashed: boolean;
  step: boolean;
  hidden: boolean;
  /** Runs of points with no gap and no missing value inside; empty when hidden. */
  segments: Point[][];
}

export interface Span {
  from: number;
  to: number;
}

/** A run of Readings in one state, for the state strip. */
export interface StateSpan extends Span {
  /** The print state's name, or "material" during a material change. */
  state: string;
  label: string;
  /** Paused and material-change spans are shaded across the plot. */
  shaded: boolean;
}

export interface Tick {
  value: number;
  label: string;
}

/** One of the two charts, with its single y scale (spec: Single axis per chart). */
export interface PanelModel {
  id: "temperatures" | "job";
  title: string;
  unit: string;
  y: { min: number; max: number; ticks: Tick[] };
  series: SeriesModel[];
}

export interface ChartModel {
  /** The shared time scale: both charts span t0 to t1. */
  t0: number;
  t1: number;
  /** The Readings inside t0 to t1, oldest first. */
  readings: Reading[];
  timeTicks: Tick[];
  gaps: Span[];
  states: StateSpan[];
  light: Span[];
  panels: [PanelModel, PanelModel];
}

const STATE_LABEL: Record<string, string> = {
  idle: "Idle",
  preparing: "Preparing",
  "file-checking": "Checking file",
  printing: "Printing",
  pausing: "Pausing",
  paused: "Paused",
  restoring: "Resuming",
  stopping: "Stopping",
  stopped: "Stopped",
  completed: "Complete",
  material: "Material change",
  unknown: "Unknown state",
};
const SHADED = new Set(["pausing", "paused", "material"]);

/** The state a Reading shows on the strip: a material change wins over the print state. */
export function readingState(reading: Reading): { state: string; label: string } {
  const state = reading.machineState.name === "loading-material" ? "material" : reading.printState.name;
  return { state, label: STATE_LABEL[state] ?? STATE_LABEL.unknown! };
}

/** Where a range starts and ends: fixed ranges end now, "This job" spans its first Reading to now, a Trace its first to its last. */
export function chartBounds(readings: Reading[], span: ChartSpan, now: number): Span {
  let from: number;
  let to = now;
  if (span === "job") from = readings[0]?.t ?? now - 15 * MIN;
  else if (span === "trace") {
    from = readings[0]?.t ?? now - 15 * MIN;
    to = readings.at(-1)?.t ?? now;
  } else from = now - RANGE_MS[span];
  return { from: Math.min(from, to - MIN), to };
}

/** Runs of consecutive spans that share a key, each Reading lasting until the next (or one step at a gap). */
function runs(readings: Reading[], t1: number, key: (reading: Reading) => string | null): Array<Span & { key: string }> {
  const out: Array<Span & { key: string }> = [];
  readings.forEach((reading, i) => {
    const next = readings[i + 1];
    const to = next !== undefined && next.t - reading.t <= READING_GAP_MS ? next.t : Math.min(reading.t + READING_STEP_MS, Math.max(t1, reading.t));
    const k = key(reading);
    const last = out.at(-1);
    if (k === null) return;
    if (last !== undefined && last.key === k && last.to === reading.t) last.to = to;
    else out.push({ from: reading.t, to, key: k });
  });
  return out;
}

function seriesModel(def: SeriesDef, readings: Reading[], hidden: ReadonlySet<string>): SeriesModel {
  const isHidden = hidden.has(def.key) || (def.targetOf !== undefined && hidden.has(def.targetOf));
  const segments: Point[][] = [];
  if (!isHidden) {
    let current: Point[] | null = null;
    let previous: number | null = null;
    for (const reading of readings) {
      const value = def.get(reading);
      if (value === null || (previous !== null && reading.t - previous > READING_GAP_MS)) current = null;
      if (value !== null) {
        if (current === null) {
          current = [];
          segments.push(current);
        }
        current.push([reading.t, value]);
      }
      previous = reading.t;
    }
  }
  return { key: def.key, label: def.label, color: def.color, dashed: def.targetOf !== undefined, step: def.step, hidden: isHidden, segments };
}

/** Temperatures: 0 to the next 50 above every visible value, at least 50. */
function temperatureScale(series: SeriesModel[]): PanelModel["y"] {
  let top = 0;
  for (const s of series) for (const segment of s.segments) for (const [, v] of segment) top = Math.max(top, v);
  const max = Math.max(50, Math.ceil(top / 50) * 50);
  const ticks: Tick[] = [];
  for (let v = 0; v <= max; v += 50) ticks.push({ value: v, label: String(v) });
  return { min: 0, max, ticks };
}

const JOB_SCALE: PanelModel["y"] = { min: 0, max: 100, ticks: [0, 50, 100].map((v) => ({ value: v, label: String(v) })) };

/** Time ticks at whole local steps, about four to six across the range. */
export function timeTicks(t0: number, t1: number): Tick[] {
  const span = t1 - t0;
  const step = span <= 20 * MIN ? 5 * MIN : span <= HOUR ? 15 * MIN : span <= 3 * HOUR ? 30 * MIN : span <= 6 * HOUR ? HOUR : span <= 12 * HOUR ? 2 * HOUR : 4 * HOUR;
  const offset = new Date(t0).getTimezoneOffset() * MIN;
  const ticks: Tick[] = [];
  for (let t = Math.ceil((t0 - offset) / step) * step + offset; t <= t1; t += step) ticks.push({ value: t, label: clock(t) });
  return ticks;
}

/**
 * Everything the two charts draw for `readings` (oldest first) over `span`:
 * per series the path segments, split where Readings are more than 30 s
 * apart; the state, light, and offline spans along the shared time axis; and
 * each chart's one y scale. Series in `hidden` (legend keys) have no segments,
 * and a hidden heater hides its target with it.
 */
export function chartModel(readings: Reading[], span: ChartSpan, now: number, hidden: ReadonlySet<string> = new Set()): ChartModel {
  const { from: t0, to: t1 } = chartBounds(readings, span, now);
  const inRange = readings.filter((r) => r.t >= t0 && r.t <= t1);
  const gaps: Span[] = [];
  inRange.forEach((reading, i) => {
    const next = inRange[i + 1];
    if (next !== undefined && next.t - reading.t > READING_GAP_MS) gaps.push({ from: reading.t, to: next.t });
  });
  const last = inRange.at(-1);
  if (span !== "trace" && last !== undefined && t1 - last.t > READING_GAP_MS) gaps.push({ from: last.t, to: t1 });
  const states = runs(inRange, t1, (r) => readingState(r).state).map(({ from, to, key }) => ({ from, to, state: key, label: STATE_LABEL[key] ?? STATE_LABEL.unknown!, shaded: SHADED.has(key) }));
  const light = runs(inRange, t1, (r) => (r.light === "on" ? "on" : null)).map(({ from, to }) => ({ from, to }));
  const temperatures = TEMPERATURE_SERIES.map((def) => seriesModel(def, inRange, hidden));
  const job = JOB_SERIES.map((def) => seriesModel(def, inRange, hidden));
  return {
    t0,
    t1,
    readings: inRange,
    timeTicks: timeTicks(t0, t1),
    gaps,
    states,
    light,
    panels: [
      { id: "temperatures", title: "Temperatures", unit: "°C", y: temperatureScale(temperatures), series: temperatures },
      { id: "job", title: "Job", unit: "%", y: JOB_SCALE, series: job },
    ],
  };
}
