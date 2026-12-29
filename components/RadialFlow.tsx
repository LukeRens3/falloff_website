"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import type uPlot from "uplot";
import Chart, { type ChartBand, type ChartMarker } from "./Chart";
import { WELLS } from "@/lib/wells";
import { CURRENT_INJECTION, LAST_YEAR, OFFICIAL_SHUT_IN } from "@/lib/testPlan";
import { indexAtOrBefore } from "@/lib/analysis";
import { checkReadings, comparesWith, loadPastRuns, type PastRun, type PastTest } from "@/lib/pastTests";
import {
  analyze,
  buildAnalog,
  confirmFactor,
  DEFAULT_DETECTION,
  estimateStart,
  fitPressure,
  flagFactor,
  METHOD,
  type Analog,
  type Analysis,
  type DetectionSettings,
  type EstimateResult,
  type FlatRun,
} from "@/lib/radialFlow";
import { defaultInputs, GPM_TO_BPD, INPUT_FIELDS, khSkin, type InputKey, type ReservoirInputs } from "@/lib/reservoir";

/* ---------- formatting ---------- */

const hrs = (v: number) => (v < 9.95 ? v.toFixed(1) : String(Math.round(v)));
const num = (v: number, digits = 0) =>
  v.toLocaleString(undefined, { minimumFractionDigits: digits, maximumFractionDigits: digits });
const fmtElapsed = (h: number) => (h < 1 ? `${num(h * 60)} min` : `${num(h, h < 10 ? 2 : 1)} h`);
const fmtPsi = (v: number) => `${num(v, 1)} psi`;
const fmtWhen = (d: Date) =>
  d.toLocaleString(undefined, { year: "numeric", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
/** Name of a past test as seen from a well's view: a test on another well carries that well's name. */
const pastLabel = (test: PastTest, well: string) =>
  `${test.well === well ? "" : `${test.well} `}${test.label}${test.kind === "unplanned" ? " (unplanned)" : ""}`;

/* ---------- tracker state ---------- */

export interface LiveFalloff {
  /** Hours since shut-in, ascending. */
  dt: number[];
  pressure: number[];
  /** Pressure at shut-in, psi. */
  p0: number;
}

interface LiveRun {
  analysis: Analysis;
  p0: number;
  rateGpm: number | null;
  injectionHours: number | null;
  rateBasis: string;
  flags: string[];
}

export interface Tracker {
  /** The well with the live test, and that test's year. */
  well: string;
  year: number;
  shutIn: Date;
  tentative: boolean;
  pending: boolean;
  /** Clock hours since shut-in, null before it. */
  elapsed: number | null;
  settings: DetectionSettings;
  setSettings: (next: DetectionSettings) => void;
  inputs: Record<string, ReservoirInputs>;
  setInput: (well: string, key: InputKey, value: number | null) => void;
  /** null while the past test files are loading. */
  past: { run: PastRun; analysis: Analysis }[] | null;
  pastFailed: boolean;
  live: LiveRun | null;
  /** Earlier tests the live well is compared against that reached radial flow. */
  analogs: Analog[];
  estimate: EstimateResult | null;
}

const SETTINGS_KEY = "falloff.detection.v2";
const INPUTS_KEY = "falloff.reservoir";

const LIMITS: Record<keyof DetectionSettings, [number, number]> = {
  slopeTol: [0.02, 0.5],
  minSpan: [0.1, 1.5],
  smoothing: [0.05, 0.5],
};

function readSettings(): DetectionSettings {
  const out = { ...DEFAULT_DETECTION };
  try {
    const raw = JSON.parse(window.localStorage.getItem(SETTINGS_KEY) ?? "null");
    if (raw) {
      (Object.keys(LIMITS) as (keyof DetectionSettings)[]).forEach((k) => {
        const v = Number(raw[k]);
        if (Number.isFinite(v) && v >= LIMITS[k][0] && v <= LIMITS[k][1]) out[k] = v;
      });
    }
  } catch {
    // unreadable storage: fall back to the defaults
  }
  return out;
}

function readInputs(): Record<string, ReservoirInputs> {
  let stored: Record<string, Partial<ReservoirInputs>> = {};
  try {
    stored = JSON.parse(window.localStorage.getItem(INPUTS_KEY) ?? "{}") ?? {};
  } catch {
    // unreadable storage: fall back to lib/reservoir.ts
  }
  const out: Record<string, ReservoirInputs> = {};
  WELLS.forEach((w) => {
    const base = defaultInputs(w.id);
    const mine = stored[w.id] ?? {};
    INPUT_FIELDS.forEach((f) => {
      const v = mine[f.key];
      if (typeof v === "number" && Number.isFinite(v) && v > 0) base[f.key] = v;
    });
    out[w.id] = base;
  });
  return out;
}

function store(key: string, value: unknown) {
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // private mode or full storage: the value still applies until the page is closed
  }
}

export function useTracker(args: {
  well: string;
  year: number;
  live: LiveFalloff | null;
  shutIn: Date;
  tentative: boolean;
  pending: boolean;
  now: number;
}): Tracker {
  const { well, year, live: liveFalloff, shutIn, tentative, pending, now } = args;
  const [settings, setSettingsState] = useState(readSettings);
  const [inputs, setInputs] = useState(readInputs);
  const [pastRuns, setPastRuns] = useState<PastRun[] | null>(null);
  const [pastFailed, setPastFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    loadPastRuns()
      .then((runs) => !cancelled && setPastRuns(runs))
      .catch((err) => {
        console.error("Failed to load past tests:", err);
        if (!cancelled) setPastFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const setSettings = useCallback((next: DetectionSettings) => {
    setSettingsState(next);
    store(SETTINGS_KEY, next);
  }, []);

  const setInput = useCallback((w: string, key: InputKey, value: number | null) => {
    setInputs((prev) => {
      const next = { ...prev, [w]: { ...prev[w], [key]: value } };
      store(INPUTS_KEY, next);
      return next;
    });
  }, []);

  const past = useMemo(
    () => (pastRuns ? pastRuns.map((run) => ({ run, analysis: analyze(run.input, settings) })) : null),
    [pastRuns, settings]
  );

  const shutInMs = shutIn.getTime();
  const live = useMemo<LiveRun | null>(() => {
    if (!liveFalloff) return null;
    const plan = CURRENT_INJECTION[well];
    const since = plan ? (shutInMs - new Date(plan.since).getTime()) / 3600e3 : NaN;
    const injectionHours = since > 0 ? since : null;
    const dt: number[] = [];
    const pressure: number[] = [];
    let dropped = 0;
    for (let i = 0; i < liveFalloff.dt.length; i++) {
      const p = liveFalloff.pressure[i];
      if (!(p > 0)) {
        dropped++;
        continue;
      }
      dt.push(liveFalloff.dt[i]);
      pressure.push(p);
    }
    const flags = checkReadings(dt, dropped);
    if (OFFICIAL_SHUT_IN && new Date(OFFICIAL_SHUT_IN.time).getTime() === shutInMs) flags.unshift(...OFFICIAL_SHUT_IN.notes);
    if (dt.length > 0 && dt[0] > 0.5) {
      flags.unshift(
        `The loaded readings start ${hrs(dt[0])} h after shut-in. Move the From date back to the shut-in date to include the start of the fall-off.`
      );
    }
    if (dt.length > 3 && dt[dt.length - 1] - dt[dt.length - 2] > 0.3) {
      flags.push(
        `Readings are ${num((dt[dt.length - 1] - dt[dt.length - 2]) * 60)} minutes apart. A shorter sample interval gives a sharper curve.`
      );
    }
    if (injectionHours === null) {
      flags.push("No injection history is set for this well, so plain elapsed time is used with no rate correction.");
    }
    return {
      analysis: analyze({ dt, pressure, p0: liveFalloff.p0, injectionHours }, settings),
      p0: liveFalloff.p0,
      rateGpm: plan ? plan.rateGpm : null,
      injectionHours,
      rateBasis: plan ? plan.basis : "Not set. Add this well to CURRENT_INJECTION in lib/testPlan.ts.",
      flags,
    };
  }, [liveFalloff, well, shutInMs, settings]);

  const analogs = useMemo(() => {
    const out: Analog[] = [];
    (pastRuns ?? []).forEach((run) => {
      if (!comparesWith(run.test, well)) return;
      const analog = buildAnalog(pastLabel(run.test, well), run.input, settings);
      if (analog) out.push(analog);
    });
    return out;
  }, [pastRuns, well, settings]);

  const estimate = useMemo(
    () => (pastRuns ? estimateStart(live ? live.analysis : null, analogs, settings) : null),
    [pastRuns, live, analogs, settings]
  );

  const elapsed = pending ? null : (now - shutInMs) / 3600e3;

  return useMemo(
    () => ({
      well,
      year,
      shutIn,
      tentative,
      pending,
      elapsed,
      settings,
      setSettings,
      inputs,
      setInput,
      past,
      pastFailed,
      live,
      analogs,
      estimate,
    }),
    // shutIn is covered by shutInMs
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [well, year, shutInMs, tentative, pending, elapsed, settings, setSettings, inputs, setInput, past, pastFailed, live, analogs, estimate]
  );
}

/* ---------- what to say ---------- */

interface Figure {
  label: string;
  value: string;
  note?: string;
}

interface Status {
  /** Which lamp is lit: 0 none, 1 early time, 2 transition, 3 radial flow. */
  lamp: 0 | 1 | 2 | 3;
  /** Radial lamp half lit: flat, but not for long enough yet. */
  confirming: boolean;
  title: string;
  /** One line for the strip on the main page. */
  summary: string;
  lines: string[];
  figures: Figure[];
  basis: string[];
}

function describe(t: Tracker): Status {
  const s = t.settings;
  const cf = confirmFactor(s);
  const growth = Math.pow(10, s.minSpan);
  const hold = `the flat has to hold while elapsed time grows ${num(growth, 1)}-fold`;
  const analysis = t.live ? t.live.analysis : null;
  const elapsed = t.elapsed;
  const when = `${fmtWhen(t.shutIn)}${t.tentative ? " (tentative)" : ""}`;
  /** Clock time a number of hours after shut-in. */
  const clock = (h: number) =>
    new Date(t.shutIn.getTime() + h * 3600e3).toLocaleString(undefined, { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

  const figures: Figure[] = [
    { label: "Elapsed since shut-in", value: elapsed === null ? "Not shut in yet" : `${hrs(elapsed)} h`, note: when },
  ];
  const lines: string[] = [];
  const basis: string[] = [];
  let estimateSummary = "";

  // Time remaining, for the stages before a flat has been seen.
  const addEstimate = () => {
    if (t.pastFailed) {
      lines.push("The past test files could not be loaded, so there is no estimate of time remaining.");
      return;
    }
    const est = t.estimate;
    if (!est) {
      lines.push("Loading past tests…");
      return;
    }
    const others = (t.past ?? []).filter((p) => comparesWith(p.run.test, t.well) && !p.analysis.radial);
    const skipped = others.map((p) => {
      const longest = longestFlat(p.analysis, s);
      return `${pastLabel(p.run.test, t.well)} did not reach radial flow in its ${hrs(p.run.hours)} h record, so it is not counted.${
        longest
          ? ` Its derivative was flat only from ${hrs(longest.startDt)} to ${hrs(longest.endDt)} h after shut-in (${num(longest.span, 2)} of the ${num(s.minSpan, 2)} log cycles needed).`
          : ""
      }`;
    });
    if (!est.ok) {
      if (est.reason === "no-analogs") {
        lines.push(
          others.length > 0
            ? `No estimate of time remaining: not enough data. An estimate would rest on ${others
                .map((p) => pastLabel(p.run.test, t.well))
                .join(" and ")}, and ${others.length === 1 ? "that record did not reach" : others.length === 2 ? "neither record reached" : "none of those records reached"} radial flow by this measure.`
            : "No estimate of time remaining: there is no earlier record to base one on."
        );
        estimateSummary = "No estimate of time remaining: no earlier record reached radial flow by this measure.";
      } else {
        lines.push(
          `No estimate of time remaining: the earlier tests had gone flat by ${hrs(est.expectedBy ?? 0)} h after shut-in and this one has not.`
        );
        estimateSummary = "No estimate of time remaining: this test is already later than the earlier ones.";
        basis.push(
          `Earlier tests that reached radial flow: ${est.analogs.map((a) => `${a.label} (flat from ${hrs(a.start)} h)`).join(", ")}.`
        );
      }
      skipped.forEach((line) => basis.push(line));
      figures.push({ label: "Estimated time remaining", value: "No estimate", note: "See below" });
      return;
    }

    const e = est.estimate;
    const range = `${hrs(e.startLow)} to ${hrs(e.startHigh)} h`;
    figures.push({
      label: "Radial flow expected to start",
      value: `about ${clock(e.startBest)}`,
      note: `${hrs(e.startBest)} h after shut-in (range ${range})`,
    });
    figures.push({
      label: "Can be confirmed around",
      value: clock(e.startBest * cf),
      note: `${hrs(e.startBest * cf)} h after shut-in, once the curve has stayed flat long enough`,
    });
    estimateSummary = `Radial flow expected to start about ${clock(e.startBest)} (${hrs(e.startBest)} h after shut-in) and be confirmed around ${clock(e.startBest * cf)}.`;
    if (elapsed !== null && elapsed > e.startHigh) {
      lines.push("The expected start has passed. A flat stretch only shows on the graph a few hours after it begins, because each point needs later readings to be worked out.");
    }

    basis.push(
      `Based on ${plural(e.analogs.length, "earlier test")} that reached radial flow: ${e.analogs
        .map((a) => `${a.label}, flat from ${hrs(a.start)} h after shut-in`)
        .join("; ")}.`
    );
    basis.push(
      `The range covers how far that start moves when "flat" is read looser (slope within ±${num(s.slopeTol * 1.5, 2)}, giving ${e.analogs
        .map((a) => `${hrs(a.startLoose)} h`)
        .join(", ")}) or tighter (±${num(s.slopeTol / 1.5, 2)}, giving ${e.analogs.map((a) => `${hrs(a.startStrict)} h`).join(", ")})${
        e.adjusted ? ", stretched by how well this test's pace can be pinned down" : ""
      }.`
    );
    if (e.adjusted && e.pace !== null) {
      const pct = Math.round(Math.abs(e.pace - 1) * 100);
      basis.push(
        pct < 3
          ? "Adjusted for this test: its derivative is reaching each stage at about the same pace as the earlier test."
          : `Adjusted for this test: its derivative is reaching each stage about ${pct}% ${e.pace < 1 ? "sooner" : "later"} than the earlier test, so the hours are scaled to match.`
      );
    } else {
      basis.push(
        elapsed === null
          ? "Not adjusted for this test yet: that starts once its derivative is past early time."
          : "Not adjusted for this test: its derivative is either still in early time or not following the earlier curve closely enough to scale by."
      );
    }
    if (e.analogs.length === 1) basis.push("One earlier test is thin evidence. Treat the range as rough.");
    skipped.forEach((line) => basis.push(line));
  };

  if (t.pending) {
    addEstimate();
    return {
      lamp: 0,
      confirming: false,
      title: "Not started",
      summary: `Shut-in is planned for ${when}. ${estimateSummary}`.trim(),
      lines: [`Shut-in is planned for ${when}. The tracker starts with the first readings after it.`].concat(lines),
      figures,
      basis,
    };
  }
  if (!analysis || analysis.stage === "waiting") {
    addEstimate();
    return {
      lamp: 0,
      confirming: false,
      title: "Waiting for readings",
      summary: `No pressure readings after shut-in in the loaded date range yet. ${estimateSummary}`.trim(),
      lines: ["No pressure readings after shut-in in the loaded date range yet."].concat(lines),
      figures,
      basis,
    };
  }

  if (analysis.stage === "radial" && analysis.radial) {
    const r = analysis.radial;
    figures.push({ label: "Radial flow began", value: clock(r.startDt), note: `${hrs(r.startDt)} h after shut-in, where the curve went flat` });
    figures.push({
      label: "Radial flow so far",
      value: `${num(r.span, 2)} log cycles`,
      note: `${hrs(r.startDt)} to ${hrs(r.endDt)} h after shut-in`,
    });
    const out = [
      `The curve went flat ${hrs(r.startDt)} h after shut-in (${clock(r.startDt)}) and ${r.ongoing ? "is still flat" : `stayed flat until ${hrs(r.endDt)} h`}.`,
    ];
    if (!r.ongoing) {
      out.push(
        "The curve has since moved off the flat. That usually means a boundary, another well, or a change in rate."
      );
    }
    return {
      lamp: 3,
      confirming: false,
      title: "Yes. Radial flow reached.",
      summary: `The curve went flat ${hrs(r.startDt)} h after shut-in (${clock(r.startDt)})${r.ongoing ? " and is still flat" : ""}.`,
      lines: out,
      figures,
      basis,
    };
  }

  if (analysis.stage === "confirming" && analysis.candidate) {
    const c = analysis.candidate;
    const at = c.startDt * cf;
    const left = elapsed === null ? null : Math.max(0, at - elapsed);
    figures.push({ label: "Curve flat since", value: clock(c.startDt), note: `${hrs(c.startDt)} h after shut-in` });
    figures.push({
      label: "Can be confirmed around",
      value: clock(at),
      note: left === null ? "if the flat holds" : `about ${hrs(left)} h from now, if the flat holds`,
    });
    return {
      lamp: 2,
      confirming: true,
      title: "Probably. Not confirmed yet.",
      summary: `Curve flat since ${hrs(c.startDt)} h after shut-in. Counts as reached if it holds until about ${clock(at)}.`,
      lines: [
        `The curve has been flat since ${hrs(c.startDt)} h after shut-in, which is what radial flow looks like. It counts as reached if it stays flat until about ${clock(at)}.`,
      ],
      figures,
      basis: [
        `This is from the current test alone. The flat began at ${hrs(c.startDt)} h; ${num(s.minSpan, 2)} log cycles of flat plus the lag in the derivative puts confirmation at about ${num(cf, 1)} times that.`,
      ],
    };
  }

  addEstimate();
  const early = analysis.stage === "early";
  return {
    lamp: early ? 1 : 2,
    confirming: false,
    title: "Not yet.",
    summary: estimateSummary,
    lines: [
      early
        ? "Too early. The first hours mostly show the wellbore itself, not the formation, and the curve on the graph is still climbing."
        : "Getting there. The curve has left its early climb but has not levelled off yet. Radial flow is when it goes flat.",
    ].concat(lines),
    figures,
    basis,
  };
}

function Lamps(props: { status: Status }) {
  const { lamp, confirming } = props.status;
  return (
    <div className="ann-panel" role="img" aria-label={`Stage: ${props.status.title}`}>
      <span className={`ann-lamp${lamp === 1 ? " on" : ""}`}>Too early</span>
      <span className={`ann-lamp${lamp === 2 ? " on" : ""}`}>Getting there</span>
      <span className={`ann-lamp go${lamp === 3 ? " on" : confirming ? " half" : ""}`}>Radial flow</span>
    </div>
  );
}

/** The strip on the main page: stage lamps, the answer, and the way into the tracker. */
export function TrackerStrip(props: { tracker: Tracker; onOpen: () => void }) {
  const status = useMemo(() => describe(props.tracker), [props.tracker]);
  return (
    <section className="card annunciator" aria-label="Radial flow tracker">
      <Lamps status={status} />
      <div className="ann-text">
        <div className="ann-kicker">Has the well reached radial flow?</div>
        <h2>{status.title}</h2>
        <p>{status.summary}</p>
      </div>
      <div className="ann-side">
        <button className="btn" onClick={props.onOpen}>
          Open radial flow tracker
        </button>
        <span>Screening estimate</span>
      </div>
    </section>
  );
}

/* ---------- plots ---------- */

function loglogData(a: Analysis): uPlot.AlignedData {
  return [a.te, a.dp.map((v) => (v > 0 ? v : null)), a.derivative.map((v) => (v !== null && v > 0 ? v : null))];
}

function semilogData(a: Analysis): uPlot.AlignedData {
  const fit = a.fit;
  if (!fit) return [a.te, a.pressure];
  // the line runs a little ahead of the fitted stretch, so the bend into it shows
  const from = fit.fromTe / 3;
  return [a.te, a.pressure, a.te.map((te) => (te >= from ? fitPressure(fit, te) : null))];
}

function bandsOf(a: Analysis, labelAt: "top" | "bottom"): ChartBand[] {
  if (a.radial) return [{ from: a.radial.startTe, to: a.radial.endTe, label: "Radial flow", labelAt }];
  if (a.candidate) {
    return [{ from: a.candidate.startTe, to: a.candidate.endTe, label: "Flat so far, not confirmed", dashed: true, labelAt }];
  }
  return [];
}

function interpolateLog(xs: number[], ys: (number | null)[], x: number): number | null {
  if (xs.length === 0 || x < xs[0] || x > xs[xs.length - 1]) return null;
  const i = indexAtOrBefore(xs, x);
  const a = ys[i];
  if (a === null || !(a > 0)) return null;
  if (i >= xs.length - 1) return a;
  const b = ys[i + 1];
  if (b === null || !(b > 0)) return null;
  const frac = Math.log(x / xs[i]) / Math.log(xs[i + 1] / xs[i]);
  return Math.exp(Math.log(a) + frac * Math.log(b / a));
}

/** Every run on one clock: hours since its own shut-in, on a shared log grid. */
function overlayData(runs: { analysis: Analysis }[], what: "derivative" | "dp"): uPlot.AlignedData | null {
  let lo = Infinity;
  let hi = 0;
  runs.forEach((r) => {
    const d = r.analysis.dt;
    if (d.length > 0) {
      lo = Math.min(lo, d[0]);
      hi = Math.max(hi, d[d.length - 1]);
    }
  });
  if (!(hi > lo)) return null;
  const per = 40;
  const x: number[] = [];
  for (let k = Math.ceil((Math.log(lo) / Math.LN10) * per); k <= Math.floor((Math.log(hi) / Math.LN10) * per); k++) {
    x.push(Math.pow(10, k / per));
  }
  if (x.length < 2) return null;
  const columns = runs.map((r) =>
    x.map((h) => interpolateLog(r.analysis.dt, what === "derivative" ? r.analysis.derivative : r.analysis.dp, h))
  );
  return [x, ...columns];
}

const PENS = ["--series-1", "--series-2", "--series-3"];

/* ---------- the tab ---------- */

interface RunView {
  id: string;
  label: string;
  /** Longer name for headings. */
  name: string;
  analysis: Analysis;
  live: boolean;
  pen: string;
  /** Final injection rate, gpm, if known. */
  rateGpm: number | null;
}

/** The longest flat stretch in a record that fell short of counting. Blips of a point or two are left out. */
function longestFlat(analysis: Analysis, settings: DetectionSettings): FlatRun | null {
  let best: FlatRun | null = null;
  for (let i = 0; i < analysis.flatRuns.length; i++) {
    const run = analysis.flatRuns[i];
    if (run.span < settings.minSpan * METHOD.candidateShare) continue;
    if (!best || run.span > best.span) best = run;
  }
  return best;
}

function resultText(analysis: Analysis, hours: number | null, live: boolean): string {
  if (analysis.radial) return `${hrs(analysis.radial.startDt)} h`;
  if (analysis.candidate) return `Flat since ${hrs(analysis.candidate.startDt)} h, not confirmed`;
  if (live) return hours === null ? "Not started" : "Not yet";
  return `Not reached in ${hrs(hours ?? 0)} h`;
}

export default function RadialFlow(props: { tracker: Tracker; narrow: boolean; themeKey: string }) {
  const { tracker: t, narrow, themeKey } = props;
  const [well, setWell] = useState(t.well);
  const [picked, setPicked] = useState<string | null>(null);
  const [overlayMode, setOverlayMode] = useState<"derivative" | "dp">("derivative");

  const status = useMemo(() => describe(t), [t]);
  const isLiveWell = well === t.well;
  const liveStarted = !!t.live && t.live.analysis.te.length >= 3;

  // The runs for the chosen well: this year's first, then the run it is compared against and the well's own earlier shut-ins.
  const runs = useMemo<RunView[]>(() => {
    const out: RunView[] = [];
    if (isLiveWell && t.live && liveStarted) {
      out.push({
        id: "live",
        label: `${t.year} (this test)`,
        name: `${t.well}, ${t.year} test`,
        analysis: t.live.analysis,
        live: true,
        pen: PENS[0],
        rateGpm: t.live.rateGpm,
      });
    }
    (t.past ?? [])
      .filter((p) => comparesWith(p.run.test, well))
      .forEach((p, i) => {
        const test = p.run.test;
        out.push({
          id: test.id,
          label: pastLabel(test, well),
          name: `${test.well}, ${test.label}${test.kind === "unplanned" ? " unplanned shut-in" : " test"}`,
          analysis: p.analysis,
          live: false,
          pen: PENS[Math.min(i + 1, PENS.length - 1)],
          rateGpm: test.rateGpm,
        });
      });
    return out;
  }, [isLiveWell, liveStarted, t.live, t.past, t.well, t.year, well]);

  // The simple graph: this test against last year's, nothing else.
  const lastYear = LAST_YEAR[t.well];
  const mainRuns = useMemo(() => {
    const out: { label: string; pen: string; analysis: Analysis }[] = [];
    if (t.live && liveStarted) out.push({ label: `${t.year} (this test)`, pen: PENS[0], analysis: t.live.analysis });
    (t.past ?? []).forEach((p) => {
      if (lastYear && p.run.test.file === lastYear.file) {
        out.push({ label: `${lastYear.year} test (${p.run.test.well})`, pen: PENS[1], analysis: p.analysis });
      }
    });
    return out;
  }, [t.live, liveStarted, t.past, t.year, lastYear]);
  const mainData = useMemo(() => overlayData(mainRuns, "derivative"), [mainRuns]);
  const mainSeries = useMemo(() => mainRuns.map((r) => ({ label: r.label, colorVar: r.pen })), [mainRuns]);
  const mainBand = useMemo<{ band: ChartBand; key: string } | null>(() => {
    const live = t.live && liveStarted ? t.live.analysis : null;
    if (live && live.radial) return { band: { from: live.radial.startDt, to: live.radial.endDt, label: "Radial flow" }, key: "Radial flow in this test" };
    if (live && live.candidate) {
      return { band: { from: live.candidate.startDt, to: live.candidate.endDt, label: "Flat so far", dashed: true }, key: "Flat so far in this test, not confirmed" };
    }
    const est = t.estimate;
    if (est && est.ok && est.estimate.analogs.length > 0) {
      const e = est.estimate;
      const analog = e.analogs[0];
      const end = analog.analysis.radial ? (analog.analysis.radial.endDt / analog.start) * e.startBest : e.startBest * 2;
      return { band: { from: e.startBest, to: end, label: "Expected radial flow", dashed: true }, key: "Where radial flow is expected, from last year's test" };
    }
    return null;
  }, [t.live, liveStarted, t.estimate]);
  const mainBands = useMemo(() => (mainBand ? [mainBand.band] : []), [mainBand]);

  const ratesDiffer = runs.some((r) => r.rateGpm !== runs[0].rateGpm);
  const shown = runs.find((r) => r.id === picked) ?? runs[0] ?? null;
  const a = shown ? shown.analysis : null;
  const longest = a ? longestFlat(a, t.settings) : null;

  const loglog = useMemo(() => (a && a.te.length >= 3 ? loglogData(a) : null), [a]);
  const semilog = useMemo(() => (a && a.te.length >= 3 ? semilogData(a) : null), [a]);
  const bandsLow = useMemo(() => (a ? bandsOf(a, "bottom") : []), [a]);
  const bandsHigh = useMemo(() => (a ? bandsOf(a, "top") : []), [a]);
  const loglogSeries = useMemo(
    () => [
      { label: "Pressure change", colorVar: "--series-1" },
      { label: "Derivative", colorVar: "--series-2" },
    ],
    []
  );
  const semilogSeries = useMemo(
    () =>
      a && a.fit
        ? [
            { label: "Downhole pressure", colorVar: "--series-1" },
            { label: "Fitted line", colorVar: "--text-primary", dash: true },
          ]
        : [{ label: "Downhole pressure", colorVar: "--series-1" }],
    [a]
  );

  const overlay = useMemo(() => overlayData(runs, overlayMode), [runs, overlayMode]);
  const overlaySeries = useMemo(() => runs.map((r) => ({ label: r.label, colorVar: r.pen })), [runs]);
  const overlayMarkers = useMemo<ChartMarker[]>(
    () =>
      runs
        .filter((r) => r.analysis.radial)
        .map((r) => ({ x: (r.analysis.radial as { startDt: number }).startDt, label: `${r.label}: flat from ${hrs((r.analysis.radial as { startDt: number }).startDt)} h` })),
    [runs]
  );

  const timeAxis = a && a.rateCorrected ? "equivalent hours since shut-in (rate-corrected)" : "hours since shut-in";
  const formatTe = (h: number) => `${fmtElapsed(h)}${a && a.rateCorrected ? " equivalent" : ""}`;

  // One row per test, this year's first.
  const rows = useMemo(() => {
    const out: {
      key: string;
      name: string;
      shutIn: string;
      began: string;
      held: string;
      length: string;
      rate: string;
      slope: string;
      kh: string;
      skin: string;
    }[] = [];
    const add = (
      key: string,
      name: string,
      shutIn: string,
      analysis: Analysis | null,
      hours: number | null,
      rateGpm: number | null,
      p0: number | null,
      wellId: string,
      live: boolean
    ) => {
      const radial = analysis ? analysis.radial : null;
      const calc =
        analysis && radial && p0 !== null ? khSkin(analysis.fit, p0, rateGpm, t.inputs[wellId] ?? defaultInputs(wellId)) : null;
      out.push({
        key,
        name,
        shutIn,
        began: analysis ? resultText(analysis, hours, live) : "Not started",
        held: radial ? `to ${hrs(radial.endDt)} h (${num(radial.span, 2)} cycles)` : "—",
        length: hours === null ? "—" : hrs(hours),
        rate: rateGpm === null ? "Not known" : `${num(rateGpm)}*`,
        slope: analysis && radial && analysis.fit ? num(analysis.fit.m) : "—",
        kh: !calc ? "—" : calc.kh !== null ? num(calc.kh) : "Needs inputs",
        skin: !calc ? "—" : calc.skin !== null ? num(calc.skin, 1) : "Needs inputs",
      });
    };
    add(
      "live",
      `${t.well} · ${t.year} (this test)`,
      `${fmtWhen(t.shutIn)}${t.tentative ? " (tentative)" : ""}`,
      t.live ? t.live.analysis : null,
      t.live ? t.live.analysis.lastDt : null,
      t.live ? t.live.rateGpm : CURRENT_INJECTION[t.well] ? CURRENT_INJECTION[t.well].rateGpm : null,
      t.live ? t.live.p0 : null,
      t.well,
      true
    );
    (t.past ?? []).forEach((p) => {
      const test = p.run.test;
      add(
        test.id,
        `${test.well} · ${test.label}${test.kind === "unplanned" ? " (unplanned)" : ""}`,
        fmtWhen(new Date(test.shutIn)),
        p.analysis,
        p.run.hours,
        test.rateGpm,
        p.run.p0,
        test.well,
        false
      );
    });
    return out;
  }, [t.well, t.year, t.shutIn, t.tentative, t.live, t.past, t.inputs]);

  const wellInputs = t.inputs[well] ?? defaultInputs(well);
  const missing = INPUT_FIELDS.filter((f) => wellInputs[f.key] === null);
  const s = t.settings;
  const isDefault = s.slopeTol === DEFAULT_DETECTION.slopeTol && s.minSpan === DEFAULT_DETECTION.minSpan && s.smoothing === DEFAULT_DETECTION.smoothing;
  const setNumber = (key: keyof DetectionSettings, raw: string) => {
    const v = Number(raw);
    if (raw !== "" && Number.isFinite(v) && v >= LIMITS[key][0] && v <= LIMITS[key][1]) t.setSettings({ ...s, [key]: v });
  };
  const plan = CURRENT_INJECTION[well];

  return (
    <div className="rf">
      <div className="notice" role="note">
        <span className="icon">i</span>
        Screening estimate. This reads the shape of the pressure curve to say where the test stands; it is not a
        substitute for the official fall-off analysis.
      </div>

      <section className="card rf-status" aria-label="Status">
        <div className="rf-status-head">
          <Lamps status={status} />
          <div className="ann-text">
            <div className="ann-kicker">Has {t.well} reached radial flow?</div>
            <h2>{status.title}</h2>
          </div>
        </div>
        <dl className="rf-figures">
          {status.figures.map((f) => (
            <div key={f.label}>
              <dt>{f.label}</dt>
              <dd>{f.value}</dd>
              {f.note && <span>{f.note}</span>}
            </div>
          ))}
        </dl>
        {status.lines.map((line, i) => (
          <p key={i}>{line}</p>
        ))}
      </section>

      <section className="card">
        <div className="chart-head">
          <h2>When will it reach radial flow?</h2>
          <span className="sub">Rate of pressure fall, dP/d(ln t), in psi · against hours since shut-in · both on log scales</span>
        </div>
        <div className="legend rf-legend">
          {mainRuns.map((r) => (
            <span key={r.label}>
              <i className="line-key" style={{ background: `var(${r.pen})` }} />
              {r.label}
            </span>
          ))}
          {!(t.live && liveStarted) && <span>{t.year} (this test): not enough readings to plot yet</span>}
          {mainBand && (
            <span>
              <i className="band-key" />
              {mainBand.key}
            </span>
          )}
        </div>
        {mainData ? (
          <Chart
            data={mainData}
            series={mainSeries}
            xKind="log"
            yLog
            height={narrow ? 320 : 460}
            bands={mainBands}
            formatX={(h) => `${fmtElapsed(h)} after shut-in`}
            formatY={fmtPsi}
            ariaLabel={`Rate of pressure fall for this test and last year's against hours since shut-in`}
            themeKey={themeKey}
          />
        ) : (
          <div className="empty">{t.past === null && !t.pastFailed ? "Loading…" : "Nothing to plot yet."}</div>
        )}
        <p className="rf-read">
          How to read it: each line shows how fast the pressure is falling. Early on it climbs. When it levels off and stays flat, the
          well is in radial flow. Compare the shape and timing of the two lines, not their height: last year&apos;s test was on{" "}
          {lastYear ? lastYear.well : "another well"} at a lower injection rate.
        </p>
      </section>

      <details className="rf-more">
        <summary>
          Technical detail <span className="sum-note">log-log and semi-log plots, results table, data notes, settings</span>
        </summary>
        <div className="rf">
          <div className="rf-pick">
            <div className="segmented" role="group" aria-label="Well">
              {WELLS.map((w) => (
                <button
                  key={w.id}
                  aria-pressed={well === w.id}
                  onClick={() => {
                    setWell(w.id);
                    setPicked(null);
                  }}
                >
                  {w.label}
                </button>
              ))}
            </div>
            {!isLiveWell && <span className="sub">No test is running on {well}: it has no downhole tool right now. Earlier tests only.</span>}
          </div>

          {t.pastFailed && (
            <div className="notice error" role="alert">
              <span className="icon">!</span>
              Could not load the past test files, so there is nothing to compare against.
            </div>
          )}

          {(status.basis.length > 0 || (t.live && t.live.flags.length > 0)) && (
            <section className="card rf-status">
          {status.basis.length > 0 && (
              <>
                <h3>What the estimate is based on</h3>
                <ul className="rf-list">
                  {status.basis.map((line, i) => (
                    <li key={i}>{line}</li>
                  ))}
                </ul>
              </>
            )}
            {t.live && t.live.flags.length > 0 && (
              <>
                <h3>Data flags for this test</h3>
                <ul className="rf-list flags">
                  {t.live.flags.map((line, i) => (
                    <li key={i}>{line}</li>
                  ))}
                </ul>
              </>
            )}
  
            </section>
          )}

          {runs.length === 0 ? (
            <div className="card empty">{t.past === null && !t.pastFailed ? "Loading past tests…" : `No fall-off records for ${well}.`}</div>
          ) : (
            <>
              <section className="card">
                <div className="chart-head">
                  <h2>Pressure change and derivative</h2>
                  <span className="sub">
                    {shown ? shown.name : ""} · log-log · psi against {timeAxis}
                  </span>
                  <span className="spacer" />
                  {runs.length > 1 && (
                    <div className="segmented" role="group" aria-label="Test to plot">
                      {runs.map((r) => (
                        <button key={r.id} aria-pressed={shown !== null && shown.id === r.id} onClick={() => setPicked(r.id)}>
                          {r.label}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
                <div className="legend rf-legend">
                  <span>
                    <i className="line-key" style={{ background: "var(--series-1)" }} />
                    Pressure change from shut-in
                  </span>
                  <span>
                    <i className="line-key" style={{ background: "var(--series-2)" }} />
                    Bourdet derivative
                  </span>
                  <span>
                    <i className="band-key" />
                    {a && a.radial ? "Radial flow period" : a && a.candidate ? "Flat so far, not confirmed" : "Radial flow period (none found)"}
                  </span>
                </div>
                {loglog ? (
                  <Chart
                    data={loglog}
                    series={loglogSeries}
                    xKind="log"
                    yLog
                    height={narrow ? 300 : 440}
                    bands={bandsLow}
                    formatX={formatTe}
                    formatY={fmtPsi}
                    ariaLabel={`Log-log plot of pressure change and its derivative for ${shown ? shown.name : well}`}
                    themeKey={themeKey}
                  />
                ) : (
                  <div className="empty">Not enough readings after shut-in to plot yet.</div>
                )}
                {a && (
                  <p className="rf-read">
                    {a.radial
                      ? `Derivative flat from ${hrs(a.radial.startDt)} to ${hrs(a.radial.endDt)} h after shut-in (${num(a.radial.span, 2)} log cycles) at about ${num(a.radial.level)} psi. ${a.radial.ongoing ? "It was still flat at the last point the derivative can be worked out for." : "It moved off the flat after that."}`
                      : a.candidate
                        ? `Derivative flat since ${hrs(a.candidate.startDt)} h after shut-in (${num(a.candidate.span, 2)} of the ${num(s.minSpan, 2)} log cycles needed).`
                        : shown && shown.live
                          ? "No flat stretch in the derivative yet."
                          : `No flat stretch lasting ${num(s.minSpan, 2)} log cycles anywhere in this record, so radial flow was not reached by this measure.${
                              longest
                                ? ` The longest ran from ${hrs(longest.startDt)} to ${hrs(longest.endDt)} h after shut-in (${num(longest.span, 2)} log cycles) at about ${num(longest.level)} psi.`
                                : ""
                            }`}
                    {a.earlyEndDt !== null ? ` Early time ended about ${hrs(a.earlyEndDt)} h after shut-in.` : ""}
                    {a.lastSlopeDt !== null && a.lastDt !== null
                      ? ` Readings run to ${hrs(a.lastDt)} h; the derivative can be worked out to ${hrs(a.lastSlopeDt)} h.`
                      : ""}
                    {a.rateCorrected ? "" : " Plotted against plain elapsed time: no rate correction for this record."}
                  </p>
                )}
              </section>

              <section className="card">
                <div className="chart-head">
                  <h2>Semi-log plot</h2>
                  <span className="sub">
                    {shown ? shown.name : ""} · downhole pressure (psi) against {timeAxis}, log scale
                  </span>
                </div>
                <div className="legend rf-legend">
                  <span>
                    <i className="line-key" style={{ background: "var(--series-1)" }} />
                    Downhole pressure
                  </span>
                  {a && a.fit && (
                    <span>
                      <i className="line-key dashed" />
                      Straight line fitted over the {a.radial ? "radial flow period" : "flat so far"}
                    </span>
                  )}
                </div>
                {semilog ? (
                  <Chart
                    data={semilog}
                    series={semilogSeries}
                    xKind="log"
                    height={narrow ? 300 : 440}
                    bands={bandsHigh}
                    formatX={formatTe}
                    formatY={fmtPsi}
                    ariaLabel={`Semi-log plot of downhole pressure for ${shown ? shown.name : well}`}
                    themeKey={themeKey}
                  />
                ) : (
                  <div className="empty">Not enough readings after shut-in to plot yet.</div>
                )}
                {a && (
                  <p className="rf-read">
                    {a.fit
                      ? `Fitted line: slope ${num(a.fit.m)} psi per log cycle, ${num(a.fit.p1hr)} psi at 1 hour, fitted to ${a.fit.points} points (R² ${num(a.fit.r2, 4)}).${a.radial ? "" : " Provisional until the flat is confirmed."}`
                      : "No line fitted: there is no flat stretch in the derivative to fit one over."}
                  </p>
                )}
              </section>

              <section className="card">
                <div className="chart-head">
                  <h2>{overlayMode === "derivative" ? "Derivative" : "Pressure change"}, test against test</h2>
                  <span className="sub">log-log · psi against hours since each shut-in</span>
                  <span className="spacer" />
                  <div className="segmented" role="group" aria-label="What to plot">
                    <button aria-pressed={overlayMode === "derivative"} onClick={() => setOverlayMode("derivative")}>
                      Derivative
                    </button>
                    <button aria-pressed={overlayMode === "dp"} onClick={() => setOverlayMode("dp")}>
                      Pressure change
                    </button>
                  </div>
                </div>
                <div className="legend rf-legend">
                  {runs.map((r) => (
                    <span key={r.id}>
                      <i className="line-key" style={{ background: `var(${r.pen})` }} />
                      {r.label}
                    </span>
                  ))}
                  {isLiveWell && !liveStarted && <span>{t.year} (this test): not started</span>}
                </div>
                {overlay ? (
                  <Chart
                    data={overlay}
                    series={overlaySeries}
                    xKind="log"
                    yLog
                    height={narrow ? 300 : 420}
                    markers={overlayMode === "derivative" ? overlayMarkers : undefined}
                    formatX={(h) => `${fmtElapsed(h)} after shut-in`}
                    formatY={fmtPsi}
                    ariaLabel={`${overlayMode === "derivative" ? "Derivative" : "Pressure change"} for each test against hours since shut-in`}
                    themeKey={themeKey}
                  />
                ) : (
                  <div className="empty">Nothing to plot yet.</div>
                )}
                {ratesDiffer && (
                  <p className="rf-read">
                    Injection rates differ between these tests ({runs.map((r) => `${r.label}: ${r.rateGpm === null ? "not known" : `${num(r.rateGpm)} gpm`}`).join("; ")}
                    ), so the curves sit at different heights: a higher rate lifts the whole curve. Compare shape and timing, not height.
                    The time-remaining estimate uses shape only.
                  </p>
                )}
              </section>
            </>
          )}

          <section className="card">
            <div className="chart-head">
              <h2>Results, test by test</h2>
              <span className="sub">The same detection run on every record, with the settings below</span>
            </div>
            <div className="table-wrap">
              <table className="rf-table">
                <thead>
                  <tr>
                    <th>Test</th>
                    <th>Shut-in</th>
                    <th>Radial flow from, calculated (hours after shut-in)</th>
                    <th>Radial flow from, official report</th>
                    <th>Flat held</th>
                    <th>Record length (hours)</th>
                    <th>Final rate (gpm)</th>
                    <th>Semi-log slope (psi per log cycle)</th>
                    <th>kh (md·ft)</th>
                    <th>Skin</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((row) => (
                    <tr key={row.key}>
                      <td>{row.name}</td>
                      <td>{row.shutIn}</td>
                      <td>{row.began}</td>
                      <td>Not provided</td>
                      <td>{row.held}</td>
                      <td>{row.length}</td>
                      <td>{row.rate}</td>
                      <td>{row.slope}</td>
                      <td>{row.kh}</td>
                      <td>{row.skin}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <ul className="rf-list">
              <li>
                Pressures are downhole gauge readings in psi. The permit calls for that gauge at the top of the injection interval, 6,370 ft
                below ground level.
              </li>
              <li>* Plant rate from the plunger pump, not a measurement for that test.</li>
              <li>
                kh and skin read &quot;Needs inputs&quot; until the values under Inputs for kh and skin are filled in. They are only worked
                out for tests that reached radial flow.
              </li>
              <li>No official report figures have been supplied, so there is nothing to set beside the calculated radial flow times.</li>
            </ul>
            <h3>Notes on each record</h3>
            <div className="rf-notes">
              {t.live && (
                <div>
                  <strong>
                    {t.well} · {t.year} (this test)
                  </strong>
                  <span>Live gauge record, at the sample interval chosen above.</span>
                  <ul className="rf-list flags">
                    <li>Rate: {t.live.rateBasis}</li>
                    {t.live.flags.map((line, i) => (
                      <li key={i}>{line}</li>
                    ))}
                  </ul>
                </div>
              )}
              {(t.past ?? []).map((p) => (
                <div key={p.run.test.id}>
                  <strong>
                    {p.run.test.well} · {p.run.test.label}
                    {p.run.test.kind === "unplanned" ? " (unplanned)" : ""}
                  </strong>
                  <span>
                    {p.run.test.source}. {num(p.run.p0)} psi at shut-in, {num(p.run.pEnd)} psi at the end.
                  </span>
                  <ul className="rf-list flags">
                    <li>Rate: {p.run.test.rateBasis}</li>
                    {p.run.test.flags.concat(p.run.dataFlags).map((line, i) => (
                      <li key={i}>{line}</li>
                    ))}
                  </ul>
                </div>
              ))}
            </div>
          </section>

          <details className="card rf-panel" open>
            <summary>
              Detection settings
              <span className="sum-note">
                slope within ±{num(s.slopeTol, 2)} · held {num(s.minSpan, 2)} log cycles · smoothing {num(s.smoothing, 2)}
                {isDefault ? " · these are the defaults" : " · changed from the defaults"}
              </span>
            </summary>
            <div className="rf-fields">
              <label className="field">
                <span>Slope tolerance (±, log-log slope of the derivative)</span>
                <input
                  type="number"
                  inputMode="decimal"
                  step={0.01}
                  min={LIMITS.slopeTol[0]}
                  max={LIMITS.slopeTol[1]}
                  value={s.slopeTol}
                  onChange={(e) => setNumber("slopeTol", e.target.value)}
                />
                <small>Default {DEFAULT_DETECTION.slopeTol}. The derivative counts as flat while its slope stays inside this.</small>
              </label>
              <label className="field">
                <span>Minimum duration (log cycles of time)</span>
                <input
                  type="number"
                  inputMode="decimal"
                  step={0.05}
                  min={LIMITS.minSpan[0]}
                  max={LIMITS.minSpan[1]}
                  value={s.minSpan}
                  onChange={(e) => setNumber("minSpan", e.target.value)}
                />
                <small>
                  Default {DEFAULT_DETECTION.minSpan}, which means the flat has to hold while elapsed time doubles. Now: {num(Math.pow(10, s.minSpan), 1)}-fold.
                </small>
              </label>
              <label className="field">
                <span>Smoothing (log cycles either side)</span>
                <input
                  type="number"
                  inputMode="decimal"
                  step={0.05}
                  min={LIMITS.smoothing[0]}
                  max={LIMITS.smoothing[1]}
                  value={s.smoothing}
                  onChange={(e) => setNumber("smoothing", e.target.value)}
                />
                <small>Default {DEFAULT_DETECTION.smoothing}. The Bourdet derivative window. Wider is steadier but trails the newest reading by more.</small>
              </label>
              <button className="btn" onClick={() => t.setSettings({ ...DEFAULT_DETECTION })} disabled={isDefault}>
                Reset to defaults
              </button>
            </div>
            <ul className="rf-list">
              <li>
                Time axis: Agarwal equivalent time, which is elapsed time corrected for how long the well was injecting before shut-in at a
                constant rate (the same correction as a Horner plot). Records with no injection history use plain elapsed time and say so.
              </li>
              <li>
                Readings are averaged into {METHOD.pointsPerCycle} bins per log cycle, then the Bourdet derivative is taken. Its slope is fitted over a{" "}
                {METHOD.slopeWindow} log-cycle window.
              </li>
              <li>
                Early time is a derivative slope of {METHOD.earlySlope} or more (1 is wellbore storage, 0.5 is linear flow). Radial flow is the
                most recent stretch where the slope stays within the tolerance for the minimum duration. A flat shorter than {num(METHOD.candidateShare * 100)}% of that
                is ignored as noise.
              </li>
              <li>Settings are saved in this browser and apply to every record on this tab.</li>
            </ul>
          </details>

          <details className="card rf-panel" open={missing.length > 0}>
            <summary>
              Inputs for kh and skin
              <span className="sum-note">
                {well} · {missing.length === 0 ? "all set" : `${missing.length} of ${INPUT_FIELDS.length} still needed`}
              </span>
            </summary>
            <div className="rf-fields">
              {INPUT_FIELDS.map((f) => (
                <label className="field" key={f.key}>
                  <span>
                    {f.label}, {f.symbol} ({f.unit})
                  </span>
                  <input
                    type="number"
                    inputMode="decimal"
                    step="any"
                    min={0}
                    placeholder="Not set"
                    value={wellInputs[f.key] ?? ""}
                    onChange={(e) => {
                      const v = Number(e.target.value);
                      t.setInput(well, f.key, e.target.value !== "" && Number.isFinite(v) && v > 0 ? v : null);
                    }}
                  />
                  <small>Used for {f.usedFor}.</small>
                </label>
              ))}
            </div>
            <ul className="rf-list">
              <li>
                Injection rate, q: {plan ? `${num(plan.rateGpm)} gpm, which is ${num(plan.rateGpm * GPM_TO_BPD)} bbl/day. ${plan.basis}` : `not set for ${well} this year. Each earlier test carries its own, listed in the notes above.`}
              </li>
              <li>kh = 162.6 q B μ / m, with q in bbl/day and m the semi-log slope in psi per log cycle. The result is in md·ft.</li>
              <li>
                Skin = 1.151 × [ (pressure at shut-in − pressure at 1 hour on the fitted line) / m − log₁₀( k / (φ μ ct rw²) ) + 3.23 ], with k = kh / h in md.
              </li>
              <li>
                Nothing here is assumed. Blank inputs stay blank and kh and skin are not worked out without them. Values typed here are saved
                in this browser only; to set them for everyone, put them in lib/reservoir.ts.
              </li>
            </ul>
          </details>
        </div>
      </details>
    </div>
  );
}
