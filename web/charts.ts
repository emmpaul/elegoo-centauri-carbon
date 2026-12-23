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

// ---- Readout (spec: Chart cursor and legend) ----

/** One value of the readout. */
export interface ReadoutField {
  key: string;
  label: string;
  value: string;
}

/** The readout under the charts: the nearest Reading's values, or "offline" with none near. */
export interface ReadoutView {
  time: string;
  offline: boolean;
  state: string | null;
  light: string | null;
  fields: ReadoutField[];
}

/** The Reading nearest `t` within 30 s, or null (readings oldest first). */
export function nearestReading(readings: Reading[], t: number): Reading | null {
  let lo = 0;
  let hi = readings.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (readings[mid]!.t < t) lo = mid + 1;
    else hi = mid;
  }
  let best: Reading | null = null;
  for (const candidate of [readings[lo - 1], readings[lo]]) {
    if (candidate !== undefined && (best === null || Math.abs(candidate.t - t) < Math.abs(best.t - t))) best = candidate;
  }
  return best !== null && Math.abs(best.t - t) <= READING_GAP_MS ? best : null;
}

const NONE = "—";
const round1 = (v: number) => String(Math.round(v * 10) / 10);

function withUnit(value: number | null, unit: string): string {
  return value === null ? NONE : `${unit === "°" ? round1(value) : Math.round(value)}${unit}`;
}

/** A series' value in a Reading; a heater's target of 0 is "off". */
function seriesText(def: SeriesDef, reading: Reading): string {
  const value = def.get(reading);
  return def.targetOf !== undefined && value === 0 ? "off" : withUnit(value, def.unit);
}

const layerText = (reading: Reading) => (reading.layer === null ? NONE : String(reading.layer));
const zText = (reading: Reading) => (reading.z === null ? NONE : `${Math.round(reading.z * 100) / 100} mm`);

/**
 * The readout at time `t`: the nearest Reading's time, state, light, every
 * visible series (a heater with its target), layer, and Z height; "offline"
 * when no Reading lies within 30 s.
 */
export function chartReadout(readings: Reading[], t: number, hidden: ReadonlySet<string> = new Set()): ReadoutView {
  const reading = nearestReading(readings, t);
  if (reading === null) return { time: clock(t), offline: true, state: null, light: null, fields: [] };
  const fields: ReadoutField[] = [];
  for (const def of [...TEMPERATURE_SERIES, ...JOB_SERIES]) {
    if (def.targetOf !== undefined || hidden.has(def.key)) continue;
    let value = seriesText(def, reading);
    const target = TEMPERATURE_SERIES.find((s) => s.targetOf === def.key);
    if (target !== undefined && target.get(reading) !== null) value += ` / ${seriesText(target, reading)}`;
    fields.push({ key: def.key, label: def.label, value });
  }
  fields.push({ key: "layer", label: "Layer", value: layerText(reading) });
  fields.push({ key: "z", label: "Z", value: zText(reading) });
  return { time: clock(reading.t), offline: false, state: readingState(reading).label, light: reading.light === "unknown" ? null : `Light ${reading.light}`, fields };
}

/** The readout as one line. */
export function readoutText(view: ReadoutView | null): string {
  if (view === null) return "Touch or hover a chart to read its values.";
  if (view.offline) return `${view.time} · offline`;
  return [view.time, view.state, view.light, ...view.fields.map((f) => `${f.label} ${f.value}`)].filter((part) => part !== null).join(" · ");
}

// ---- Table (spec: Chart data as a table) ----

/** The table's columns: the time, the state, every series, layer, and Z height. */
export const TABLE_COLUMNS: string[] = ["Time", "State", ...[...TEMPERATURE_SERIES, ...JOB_SERIES].map((def) => def.label), "Layer", "Z"];

/** One minute of the table; `cells` follow TABLE_COLUMNS. */
export interface TableRow {
  /** The whole minute. */
  t: number;
  offline: boolean;
  cells: string[];
}

/**
 * One row per whole minute from the model's t0 up to, not including, t1, the
 * newest first like History. Each takes the Reading nearest its minute; with
 * none within 30 s it reads "Offline". Series hidden in the charts keep their
 * column: the table always lists every value.
 */
export function tableRows(model: ChartModel): TableRow[] {
  const series = [...TEMPERATURE_SERIES, ...JOB_SERIES];
  const rows: TableRow[] = [];
  for (let t = Math.ceil(model.t0 / MIN) * MIN; t < model.t1; t += MIN) {
    const reading = nearestReading(model.readings, t);
    const cells =
      reading === null
        ? [clock(t), "Offline", ...series.map(() => NONE), NONE, NONE]
        : [clock(t), readingState(reading).label, ...series.map((def) => seriesText(def, reading)), layerText(reading), zText(reading)];
    rows.push({ t, offline: reading === null, cells });
  }
  return rows.reverse();
}

// ---- Renderer (design D7): SVG built with createElementNS, never innerHTML ----

const SVG_NS = "http://www.w3.org/2000/svg";
const PLOT = { left: 32, right: 8, top: 12, bottom: 18 };
/** Narrowest gap (px) that holds the word "offline"; a narrower one is only hatched. */
const OFFLINE_LABEL_WIDTH = 34;
const PANEL_HEIGHT: Record<PanelModel["id"], number> = { temperatures: 150, job: 130 };
let instances = 0;

function el<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string | number>, parent?: Element): SVGElementTagNameMap[K] {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, String(value));
  parent?.append(node);
  return node;
}

function html<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, parent?: Element, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  parent?.append(node);
  return node;
}

export interface ChartsOptions {
  hidden: ReadonlySet<string>;
  /** The page offers the table view of these Readings, so the charts' names point to it. */
  table: boolean;
  /** Initial cursor time, or null. */
  cursor: number | null;
  /** A legend toggle was pressed. */
  toggle(key: SeriesKey): void;
  /** The cursor moved (null when it left), so the page can keep it across renders. */
  moved?(t: number | null): void;
}

export interface ChartsHandle {
  setCursor(t: number | null): void;
}

/**
 * Draws both charts of `model` into `root` (emptied first): per chart its
 * title, plot, and legend toggles, then one readout. Touching, dragging, or
 * hovering a plot moves the cursor on both charts and updates the readout.
 * A legend toggle that had the keyboard focus keeps it across the redraw.
 */
export function renderCharts(root: HTMLElement, model: ChartModel, options: ChartsOptions): ChartsHandle {
  const id = `chart-${++instances}`;
  const active = document.activeElement;
  const focused = active instanceof HTMLElement && root.contains(active) ? active.dataset.series : undefined;
  root.replaceChildren();
  // First in, moved last below, to measure the width inside the root's padding (an empty root is not displayed).
  const readout = html("div", "chart__readout", root);
  const width = Math.max(240, readout.clientWidth || 328);
  const w = width - PLOT.left - PLOT.right;
  const x = (t: number) => PLOT.left + ((t - model.t0) / (model.t1 - model.t0)) * w;
  const cursors: SVGLineElement[] = [];

  for (const panel of model.panels) {
    const height = PANEL_HEIGHT[panel.id];
    const h = height - PLOT.top - PLOT.bottom;
    const y = (v: number) => PLOT.top + h - ((v - panel.y.min) / (panel.y.max - panel.y.min)) * h;
    const box = html("div", "chart", root);
    box.dataset.panel = panel.id;
    const title = html("div", "chart__title", box, panel.title);
    html("span", "chart__unit", title, panel.unit);
    const plot = html("div", "chart__plot", box);
    const svg = el("svg", { class: "chart__svg", viewBox: `0 0 ${width} ${height}`, width, height, role: "img", "aria-label": `${panel.title} chart, ${clock(model.t0)} to ${clock(model.t1)}${options.table ? "; the table view lists its values" : ""}` }, plot);
    const defs = el("defs", {}, svg);
    const hatch = el("pattern", { id: `${id}-hatch`, width: 6, height: 6, patternUnits: "userSpaceOnUse", patternTransform: "rotate(45)" }, defs);
    el("line", { x1: 0, y1: 0, x2: 0, y2: 6, class: "chart__hatch" }, hatch);
    const clip = el("clipPath", { id: `${id}-${panel.id}-clip` }, defs);
    // One pixel taller each way, so a line at the scale's end (speed 100 %) keeps its full stroke.
    el("rect", { x: PLOT.left, y: PLOT.top - 1, width: w, height: h + 2 }, clip);

    for (const tick of panel.y.ticks) {
      el("line", { x1: PLOT.left, x2: PLOT.left + w, y1: y(tick.value), y2: y(tick.value), class: "chart__grid" }, svg);
      el("text", { x: PLOT.left - 5, y: y(tick.value) + 3, class: "chart__axis", "text-anchor": "end" }, svg).textContent = tick.label;
    }
    for (const tick of model.timeTicks) {
      el("text", { x: x(tick.value), y: height - 4, class: "chart__axis", "text-anchor": "middle" }, svg).textContent = tick.label;
    }
    for (const span of model.states) {
      if (span.state === "idle") continue;
      const sx = x(span.from);
      const sw = Math.max(0.5, x(span.to) - sx);
      el("rect", { x: sx, y: 0, width: sw, height: 5, class: "chart__state", "data-shaded": String(span.shaded) }, svg);
      if (span.shaded) el("rect", { x: sx, y: PLOT.top, width: sw, height: h, class: "chart__shade" }, svg);
    }
    for (const span of model.light) el("rect", { x: x(span.from), y: 7, width: Math.max(0.5, x(span.to) - x(span.from)), height: 2, class: "chart__light" }, svg);
    for (const gap of model.gaps) {
      const gx = x(gap.from);
      const gw = x(gap.to) - gx;
      el("rect", { x: gx, y: PLOT.top, width: gw, height: h, fill: `url(#${id}-hatch)` }, svg);
      if (gw >= OFFLINE_LABEL_WIDTH) el("text", { x: gx + gw / 2, y: PLOT.top + 12, class: "chart__axis chart__offline", "text-anchor": "middle" }, svg).textContent = "offline";
    }
    const lines = el("g", { "clip-path": `url(#${id}-${panel.id}-clip)` }, svg);
    for (const series of panel.series) {
      let d = "";
      for (const segment of series.segments) {
        segment.forEach(([t, v], i) => {
          const px = x(t).toFixed(1);
          const py = y(v).toFixed(1);
          d += i === 0 ? `M${px},${py}` : series.step ? `H${px}V${py}` : `L${px},${py}`;
        });
      }
      if (d === "") continue;
      el("path", { d, class: "chart__line", stroke: series.color, "data-dashed": String(series.dashed), "data-key": series.key }, lines);
    }
    const cursor = el("line", { x1: 0, x2: 0, y1: PLOT.top, y2: PLOT.top + h, class: "chart__cursor", visibility: "hidden" }, svg);
    cursors.push(cursor);

    const legend = html("div", "chart__legend", box);
    for (const series of panel.series) {
      if (series.dashed) continue;
      const key = html("button", "chart__key", legend);
      key.type = "button";
      key.dataset.series = series.key;
      key.setAttribute("aria-pressed", String(!series.hidden));
      const swatch = html("i", "chart__swatch", key);
      swatch.style.background = series.color;
      key.append(series.label);
      key.addEventListener("click", () => options.toggle(series.key));
      if (series.key === focused) key.focus({ preventScroll: true });
    }
    if (panel.series.some((s) => s.dashed)) {
      const target = html("span", "chart__key chart__key--static", legend);
      html("i", "chart__swatch chart__swatch--dash", target);
      target.append("target");
    }

    const move = (event: PointerEvent) => {
      const rect = svg.getBoundingClientRect();
      const scale = rect.width / width || 1;
      const f = ((event.clientX - rect.left) / scale - PLOT.left) / w;
      handle.setCursor(f < 0 || f > 1 ? null : model.t0 + f * (model.t1 - model.t0));
    };
    plot.addEventListener("pointerdown", move);
    plot.addEventListener("pointermove", (event) => {
      if (event.pointerType === "mouse" || event.buttons !== 0) move(event);
    });
    plot.addEventListener("pointerleave", (event) => {
      if (event.pointerType === "mouse") handle.setCursor(null);
    });
  }
  root.append(readout);

  const handle: ChartsHandle = {
    setCursor(t) {
      for (const line of cursors) {
        line.setAttribute("visibility", t === null ? "hidden" : "visible");
        if (t !== null) {
          line.setAttribute("x1", x(t).toFixed(1));
          line.setAttribute("x2", x(t).toFixed(1));
        }
      }
      readout.textContent = readoutText(t === null ? null : chartReadout(model.readings, t, options.hidden));
      options.moved?.(t);
    },
  };
  handle.setCursor(options.cursor !== null && options.cursor >= model.t0 && options.cursor <= model.t1 ? options.cursor : null);
  return handle;
}

/**
 * Shows `rows` as a table in `root`. A table already there is updated in
 * place, minute by minute, so a new Reading neither rebuilds up to 1440 rows
 * nor moves the reader's scroll position or focus.
 */
export function renderTable(root: HTMLElement, rows: TableRow[]): void {
  let table = root.querySelector<HTMLTableElement>(".charts__table table");
  if (table === null) {
    root.replaceChildren();
    const scroll = html("div", "charts__table", root);
    scroll.tabIndex = 0; // the keyboard can scroll it
    scroll.setAttribute("role", "region");
    scroll.setAttribute("aria-label", "Readings, one row per minute");
    table = html("table", "", scroll);
    const head = table.createTHead().insertRow();
    for (const label of TABLE_COLUMNS) html("th", "", head, label).scope = "col";
    table.createTBody();
  }
  const body = table.tBodies[0]!;
  const wanted = new Set(rows.map((row) => String(row.t)));
  const existing = new Map<string, HTMLTableRowElement>();
  for (const tr of [...body.rows]) {
    if (wanted.has(tr.dataset.t!)) existing.set(tr.dataset.t!, tr);
    else tr.remove();
  }
  let place = body.rows[0] ?? null;
  for (const row of rows) {
    let tr = existing.get(String(row.t));
    if (tr === undefined) {
      tr = document.createElement("tr");
      tr.dataset.t = String(row.t);
      row.cells.forEach((_, i) => {
        if (i === 0) html("th", "", tr).scope = "row";
        else html("td", "", tr);
      });
      body.insertBefore(tr, place);
    } else place = tr.nextElementSibling as HTMLTableRowElement | null;
    tr.dataset.offline = String(row.offline);
    row.cells.forEach((text, i) => {
      const cell = tr.cells[i]!;
      if (cell.textContent !== text) cell.textContent = text;
    });
  }
}

// ---- Loader (design D7) ----

/** Readings the section keeps in memory at most. */
export const CHARTS_WINDOW_MS = 24 * HOUR;

/** `loading` the range, `ready` (drawn, possibly with no Readings yet), or `error` (Retry repeats the request). */
export type ChartsStatus = "closed" | "loading" | "ready" | "error";

export interface ChartsState {
  range: ChartRange;
  /** A job is running, so "This job" can be chosen. */
  jobAvailable: boolean;
  readings: Reading[];
  status: ChartsStatus;
}

/** "This job" while a job runs, "3 h" otherwise (spec: Chart time ranges). */
export function defaultRange(jobRunning: boolean): ChartRange {
  return jobRunning ? "job" : "3h";
}

/** The status line under the charts: its text, and whether it shows Retry; null hides it. */
export function chartsStatusView(state: ChartsState): { message: string; retry: boolean } | null {
  switch (state.status) {
    case "loading":
      return state.readings.length === 0 ? { message: "Loading…", retry: false } : null;
    case "error":
      return { message: "Charts unavailable", retry: true };
    case "ready":
      return state.readings.length === 0 ? { message: "No readings yet", retry: false } : null;
    default:
      return null;
  }
}

/** What the loader needs from the page. */
export interface ChartsHost {
  /** Fetch with the access token. */
  fetch(path: string): Promise<Response>;
  /** The state changed: draw the section again. */
  render(state: ChartsState): void;
  /** The service answered 401: check the token again. */
  unauthorized(): void;
  now(): number;
}

/**
 * Holds the section's range and Readings, in the shape of HistoryList: while
 * open it loads the range once ("This job" from the running job's Trace, the
 * others from /api/readings), then appends each `reading` event, and loads
 * again on `reconnected()`. Closed, it requests nothing; Readings missed
 * meanwhile are loaded on the next open. It touches no DOM.
 */
export class ChartsLoader {
  state: ChartsState = { range: "3h", jobAvailable: false, readings: [], status: "closed" };
  #host: ChartsHost;
  #open = false;
  /** Whether the first snapshot told which job runs; nothing loads before. */
  #known = false;
  #taskId: string | null = null;
  /** The range the user picked; null follows the default. */
  #chosen: ChartRange | null = null;
  /** Whether `state.readings` is the current range's; false after a change while closed. */
  #loaded = false;
  /** Counts loads, so an answer for a replaced range is dropped. */
  #generation = 0;

  constructor(host: ChartsHost) {
    this.#host = host;
  }

  /** The running job's id from the snapshot (null when idle): picks the default range and "This job"'s Trace. */
  job(taskId: string | null): Promise<void> {
    if (this.#known && taskId === this.#taskId) return Promise.resolve();
    const jobChanged = this.#known && taskId !== this.#taskId;
    this.#known = true;
    this.#taskId = taskId;
    if (taskId === null && this.#chosen === "job") this.#chosen = null;
    const range = this.#chosen ?? defaultRange(taskId !== null);
    const reload = range !== this.state.range || (range === "job" && jobChanged) || !this.#loaded;
    this.state = { ...this.state, range, jobAvailable: taskId !== null };
    if (reload) return this.#reloadIfOpen();
    this.#host.render(this.state);
    return Promise.resolve();
  }

  /** The section opened: loads the range unless it is current. */
  open(): Promise<void> {
    this.#open = true;
    if (this.#loaded) return Promise.resolve();
    return this.#reloadIfOpen();
  }

  /** The section closed: nothing loads until it opens again. */
  close(): void {
    this.#open = false;
    this.#generation++;
    if (this.state.status === "loading") this.#loaded = false;
  }

  /** A range chip was pressed; "This job" only while a job runs. */
  select(range: ChartRange): Promise<void> {
    if (range === "job" && this.#taskId === null) return Promise.resolve();
    this.#chosen = range;
    if (range === this.state.range) return Promise.resolve();
    this.state = { ...this.state, range };
    return this.#reloadIfOpen();
  }

  /** A `reading` event: extends the range with no request, or marks it stale while closed. */
  reading(reading: Reading): void {
    if (!this.#open || this.state.status !== "ready") {
      this.#loaded = false;
      return;
    }
    if (this.state.range === "job" && reading.taskId !== this.#taskId) return;
    const last = this.state.readings.at(-1);
    if (last !== undefined && reading.t <= last.t) return;
    const since = this.#host.now() - CHARTS_WINDOW_MS;
    const readings = [...this.state.readings.filter((r) => r.t >= since), reading];
    this.#set({ ...this.state, readings });
  }

  /** The event stream came back: events may have been missed, so the range loads again. */
  reconnected(): Promise<void> {
    this.#loaded = false;
    return this.#reloadIfOpen();
  }

  /** Repeats the failed request. */
  retry(): Promise<void> {
    return this.#reloadIfOpen();
  }

  #reloadIfOpen(): Promise<void> {
    if (!this.#open || !this.#known) {
      this.#loaded = false;
      if (this.#open) this.#set({ ...this.state, status: "loading" });
      else this.#host.render(this.state);
      return Promise.resolve();
    }
    this.#loaded = true;
    const generation = ++this.#generation;
    this.#set({ ...this.state, readings: [], status: "loading" });
    return this.#load(generation);
  }

  async #load(generation: number): Promise<void> {
    const { range } = this.state;
    const path =
      range === "job"
        ? `/api/history/trace?${new URLSearchParams({ id: this.#taskId ?? "" })}`
        : `/api/readings?${new URLSearchParams({ since: String(this.#host.now() - RANGE_MS[range]) })}`;
    let readings: Reading[] | null = null;
    let unauthorized = false;
    try {
      const response = await this.#host.fetch(path);
      if (response.status === 401) unauthorized = true;
      else if (response.status === 404 && range === "job") readings = []; // no Reading of this job yet
      else if (response.ok) {
        const body = (await response.json()) as { readings?: unknown };
        if (Array.isArray(body.readings)) readings = body.readings as Reading[];
      }
    } catch {
      readings = null;
    }
    if (generation !== this.#generation) return; // replaced meanwhile
    if (unauthorized) this.#host.unauthorized();
    if (readings === null) {
      this.#loaded = false;
      this.#set({ ...this.state, readings: [], status: "error" });
      return;
    }
    this.#set({ ...this.state, readings, status: "ready" });
  }

  #set(state: ChartsState): void {
    this.state = state;
    this.#host.render(state);
  }
}
