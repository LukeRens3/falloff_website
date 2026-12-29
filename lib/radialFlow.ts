import { bourdetDerivative } from "./analysis";

/**
 * Radial flow screening for a pressure fall-off.
 *
 * Pressure change and its Bourdet derivative are worked out against equivalent
 * (Horner / Agarwal) time, then the derivative is watched for a flat that lasts.
 * This is a screening aid, not the official fall-off analysis.
 */

export interface DetectionSettings {
  /** Largest log-log slope of the derivative, either way, that still counts as flat. */
  slopeTol: number;
  /** How long the flat has to hold, in log10 cycles of time. 0.3 means elapsed time doubles. */
  minSpan: number;
  /** Bourdet smoothing window either side of each point, in log10 cycles. */
  smoothing: number;
}

export const DEFAULT_DETECTION: DetectionSettings = { slopeTol: 0.3, minSpan: 0.3, smoothing: 0.2 };

/** Fixed parts of the method. Shown on the page beside the adjustable ones. */
export const METHOD = {
  /** Readings are averaged into this many bins per log10 cycle before the derivative is taken. */
  pointsPerCycle: 30,
  /** Width of the window the derivative's slope is fitted over, log10 cycles, centred. */
  slopeWindow: 0.3,
  /** Derivative slope at or above this is early time (1 = wellbore storage, 0.5 = linear flow). */
  earlySlope: 0.4,
  /** A flat shorter than this share of the minimum duration is treated as noise, not as a start. */
  candidateShare: 0.25,
};

export type Stage = "waiting" | "early" | "transition" | "confirming" | "radial";

export interface FlatRun {
  /** Hours since shut-in. */
  startDt: number;
  endDt: number;
  /** Equivalent (rate-corrected) hours. */
  startTe: number;
  endTe: number;
  /** Length in log10 cycles of equivalent time. */
  span: number;
  /** Median derivative over the run, psi per natural-log cycle. */
  level: number;
  /** Still flat at the newest point the slope can be worked out for. */
  ongoing: boolean;
}

export interface SemilogFit {
  /** Semi-log slope, psi per log10 cycle, as a positive number. */
  m: number;
  /** Pressure on the fitted line at 1 hour of equivalent time, psi. */
  p1hr: number;
  r2: number;
  points: number;
  fromTe: number;
  toTe: number;
}

export interface Analysis {
  /** Log-resampled series, ascending. */
  te: number[];
  dt: number[];
  pressure: number[];
  dp: number[];
  derivative: (number | null)[];
  /** Log-log slope of the derivative around each point. */
  slope: (number | null)[];
  stage: Stage;
  /** A flat that has lasted long enough to count. */
  radial: FlatRun | null;
  /** Flat right now, but not for long enough yet. */
  candidate: FlatRun | null;
  /** Every stretch the derivative was flat for, long or short. */
  flatRuns: FlatRun[];
  /** Hours since shut-in when the derivative slope first dropped under the early-time level. */
  earlyEndDt: number | null;
  fit: SemilogFit | null;
  /** True when equivalent time was used, false when plain elapsed time was. */
  rateCorrected: boolean;
  /** Newest reading, and newest point with a slope, hours since shut-in. */
  lastDt: number | null;
  lastSlopeDt: number | null;
}

export interface RunInput {
  /** Hours since shut-in, ascending. Readings at or before shut-in are ignored. */
  dt: number[];
  pressure: number[];
  /** Pressure at shut-in, psi. */
  p0: number;
  /** Hours of injection before shut-in at the final rate. null = no rate correction. */
  injectionHours: number | null;
}

const log10 = (v: number) => Math.log(v) / Math.LN10;

/** Agarwal equivalent time for a shut-in after tp hours at a constant rate. */
export function equivalentTime(dt: number, tp: number | null): number {
  return tp !== null && tp > 0 ? (tp * dt) / (tp + dt) : dt;
}

function resample(input: RunInput) {
  const te: number[] = [];
  const dt: number[] = [];
  const pressure: number[] = [];
  let key = NaN;
  let n = 0;
  let sumTe = 0;
  let sumDt = 0;
  let sumP = 0;
  const flush = () => {
    if (n > 0) {
      te.push(Math.exp(sumTe / n));
      dt.push(Math.exp(sumDt / n));
      pressure.push(sumP / n);
    }
    n = 0;
    sumTe = 0;
    sumDt = 0;
    sumP = 0;
  };
  for (let i = 0; i < input.dt.length; i++) {
    const h = input.dt[i];
    const p = input.pressure[i];
    if (!(h > 0) || !Number.isFinite(p)) continue;
    const e = equivalentTime(h, input.injectionHours);
    const k = Math.floor(log10(e) * METHOD.pointsPerCycle);
    if (k !== key) {
      flush();
      key = k;
    }
    n++;
    sumTe += Math.log(e);
    sumDt += Math.log(h);
    sumP += p;
  }
  flush();
  return { te, dt, pressure };
}

function localSlopes(te: number[], derivative: (number | null)[]): (number | null)[] {
  const n = te.length;
  const x = te.map(log10);
  const half = METHOD.slopeWindow / 2;
  const out: (number | null)[] = new Array(n).fill(null);
  let a = 0;
  let b = 0;
  for (let i = 0; i < n; i++) {
    if (derivative[i] === null) continue;
    while (x[i] - x[a] > half) a++;
    if (b < i) b = i;
    while (b + 1 < n && x[b + 1] - x[i] <= half) b++;
    let count = 0;
    let sx = 0;
    let sy = 0;
    let sxx = 0;
    let sxy = 0;
    let lo = Infinity;
    let hi = -Infinity;
    let bad = false;
    for (let j = a; j <= b; j++) {
      const d = derivative[j];
      if (d === null) continue;
      if (d <= 0) {
        bad = true;
        break;
      }
      const y = log10(d);
      count++;
      sx += x[j];
      sy += y;
      sxx += x[j] * x[j];
      sxy += x[j] * y;
      lo = Math.min(lo, x[j]);
      hi = Math.max(hi, x[j]);
    }
    // a slope from under half a window of points says little
    if (bad || count < 4 || hi - lo < half) continue;
    const denom = count * sxx - sx * sx;
    if (denom > 0) out[i] = (count * sxy - sx * sy) / denom;
  }
  return out;
}

function median(values: number[]): number {
  const s = values.slice().sort((p, q) => p - q);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

export function analyze(input: RunInput, settings: DetectionSettings = DEFAULT_DETECTION): Analysis {
  const { te, dt, pressure } = resample(input);
  const dp = pressure.map((p) => input.p0 - p);
  const derivative = te.length >= 3 ? bourdetDerivative(te, dp, settings.smoothing) : te.map(() => null);
  const slope = localSlopes(te, derivative);

  let lastSlope = -1;
  for (let i = te.length - 1; i >= 0; i--) {
    if (slope[i] !== null) {
      lastSlope = i;
      break;
    }
  }

  // Stretches where the derivative stays flat. A point with no slope ends a stretch.
  const flatRuns: FlatRun[] = [];
  let start = -1;
  const close = (end: number) => {
    if (start < 0) return;
    const levels: number[] = [];
    for (let j = start; j <= end; j++) levels.push(derivative[j] as number);
    flatRuns.push({
      startDt: dt[start],
      endDt: dt[end],
      startTe: te[start],
      endTe: te[end],
      span: log10(te[end] / te[start]),
      level: median(levels),
      ongoing: end === lastSlope,
    });
    start = -1;
  };
  for (let i = 0; i < te.length; i++) {
    const s = slope[i];
    const flat = s !== null && Math.abs(s) <= settings.slopeTol;
    if (flat && start < 0) start = i;
    if (!flat && start >= 0 && derivative[i] !== null) close(i - 1);
  }
  if (start >= 0) close(lastSlope);

  // The most recent flat that lasted long enough is the radial flow period.
  let radial: FlatRun | null = null;
  for (let i = flatRuns.length - 1; i >= 0; i--) {
    if (flatRuns[i].span >= settings.minSpan) {
      radial = flatRuns[i];
      break;
    }
  }
  const newest = flatRuns.length > 0 ? flatRuns[flatRuns.length - 1] : null;
  const candidate =
    newest &&
    newest.ongoing &&
    newest !== radial &&
    newest.span < settings.minSpan &&
    newest.span >= settings.minSpan * METHOD.candidateShare
      ? newest
      : null;

  let earlyEndDt: number | null = null;
  for (let i = 0; i < te.length; i++) {
    const s = slope[i];
    if (s !== null && s < METHOD.earlySlope) {
      earlyEndDt = dt[i];
      break;
    }
  }

  let stage: Stage;
  if (te.length === 0) stage = "waiting";
  else if (radial && (radial.ongoing || !candidate)) stage = "radial";
  else if (candidate) stage = radial ? "radial" : "confirming";
  else stage = earlyEndDt === null ? "early" : "transition";

  const fitRun = radial ?? candidate;
  let fit: SemilogFit | null = null;
  if (fitRun) {
    let count = 0;
    let sx = 0;
    let sy = 0;
    let sxx = 0;
    let sxy = 0;
    let syy = 0;
    for (let i = 0; i < te.length; i++) {
      if (te[i] < fitRun.startTe || te[i] > fitRun.endTe) continue;
      const x = log10(te[i]);
      count++;
      sx += x;
      sy += pressure[i];
      sxx += x * x;
      sxy += x * pressure[i];
      syy += pressure[i] * pressure[i];
    }
    const denom = count * sxx - sx * sx;
    if (count >= 3 && denom > 0) {
      const b = (count * sxy - sx * sy) / denom;
      const a = (sy - b * sx) / count;
      const ssTot = syy - (sy * sy) / count;
      const ssRes = ssTot - b * (sxy - (sx * sy) / count);
      fit = {
        m: -b,
        p1hr: a,
        r2: ssTot > 0 ? 1 - ssRes / ssTot : 1,
        points: count,
        fromTe: fitRun.startTe,
        toTe: fitRun.endTe,
      };
    }
  }

  return {
    te,
    dt,
    pressure,
    dp,
    derivative,
    slope,
    stage,
    radial,
    candidate,
    flatRuns,
    earlyEndDt,
    fit,
    rateCorrected: input.injectionHours !== null && input.injectionHours > 0,
    lastDt: dt.length > 0 ? dt[dt.length - 1] : null,
    lastSlopeDt: lastSlope >= 0 ? dt[lastSlope] : null,
  };
}

/** Pressure on the fitted semi-log line at an equivalent time. */
export function fitPressure(fit: SemilogFit, te: number): number {
  return fit.p1hr - fit.m * log10(te);
}

/**
 * The newest point the derivative can be worked out for trails the newest reading:
 * half a smoothing window has to exist to its right, plus a resampling bin or two.
 */
export function derivativeLag(settings: DetectionSettings): number {
  return Math.pow(10, settings.smoothing / 2 + 1.5 / METHOD.pointsPerCycle);
}

/** Elapsed time at which a flat that began at `start` hours first shows up here, as a multiple of start. */
export function flagFactor(settings: DetectionSettings): number {
  return derivativeLag(settings) * Math.pow(10, settings.minSpan * METHOD.candidateShare);
}

/** Elapsed time at which a flat that began at `start` hours can be confirmed, as a multiple of start. */
export function confirmFactor(settings: DetectionSettings): number {
  return Math.pow(10, settings.minSpan) * derivativeLag(settings);
}

/* ---------- time remaining ---------- */

/** A finished test, of the same well or the one it is compared against, that reached radial flow. */
export interface Analog {
  label: string;
  /** Hours after shut-in when the derivative went flat, at the page's tolerance. */
  start: number;
  /** The same with the tolerance half as wide again, and two-thirds as wide. */
  startLoose: number;
  startStrict: number;
  analysis: Analysis;
}

export function buildAnalog(label: string, input: RunInput, settings: DetectionSettings): Analog | null {
  const analysis = analyze(input, settings);
  if (!analysis.radial) return null;
  const start = analysis.radial.startDt;
  const loose = analyze(input, { ...settings, slopeTol: settings.slopeTol * 1.5 }).radial;
  const strict = analyze(input, { ...settings, slopeTol: settings.slopeTol / 1.5 }).radial;
  return {
    label,
    start,
    startLoose: loose ? Math.min(loose.startDt, start) : start,
    startStrict: strict ? Math.max(strict.startDt, start) : start,
    analysis,
  };
}

/** The analog's derivative slope at an elapsed time, between its points. */
function slopeAt(analysis: Analysis, hours: number): number | null {
  const { dt, slope } = analysis;
  if (dt.length === 0 || hours < dt[0] || hours > dt[dt.length - 1]) return null;
  let i = 0;
  while (i + 1 < dt.length && dt[i + 1] <= hours) i++;
  const a = slope[i];
  if (a === null) return null;
  if (i + 1 >= dt.length) return a;
  const b = slope[i + 1];
  if (b === null) return a;
  const frac = Math.log(hours / dt[i]) / Math.log(dt[i + 1] / dt[i]);
  return a + (b - a) * frac;
}

/** Limits on how far the current test's pace may stretch a past test's clock. */
const PACE_MIN = 0.5;
const PACE_MAX = 2;
/** Above this RMS gap in derivative slope the two curves are not following each other. */
const PACE_MAX_MISFIT = 0.08;
/** How far past the point a flat should have shown before the estimate is withdrawn. */
const OVERDUE_GRACE = 1.2;

interface Pace {
  best: number;
  low: number;
  high: number;
}

/**
 * The time stretch that best lays the current derivative-slope curve over the
 * analog's: 1 is the same pace, 0.8 means the current test gets to each stage in
 * 80% of the time. null when the two do not line up well enough to say.
 */
function matchPace(samples: { dt: number; s: number }[], analog: Analog): Pace | null {
  const steps = 60;
  let best = -1;
  let bestErr = Infinity;
  const errs: number[] = [];
  for (let k = 0; k <= steps; k++) {
    const f = PACE_MIN * Math.pow(PACE_MAX / PACE_MIN, k / steps);
    let sum = 0;
    let count = 0;
    for (let i = 0; i < samples.length; i++) {
      const then = slopeAt(analog.analysis, samples[i].dt / f);
      if (then === null) continue;
      sum += (samples[i].s - then) * (samples[i].s - then);
      count++;
    }
    const err = count >= Math.max(4, samples.length * 0.75) ? Math.sqrt(sum / count) : Infinity;
    errs.push(err);
    if (err < bestErr) {
      bestErr = err;
      best = k;
    }
  }
  if (best < 0 || bestErr > PACE_MAX_MISFIT) return null;
  const at = (k: number) => PACE_MIN * Math.pow(PACE_MAX / PACE_MIN, k / steps);
  const ok = Math.max(bestErr * 1.5, bestErr + 0.02);
  let lo = best;
  let hi = best;
  while (lo > 0 && errs[lo - 1] <= ok) lo--;
  while (hi < steps && errs[hi + 1] <= ok) hi++;
  return { best: at(best), low: at(lo), high: at(hi) };
}

export interface Estimate {
  /** Hours after shut-in when the derivative is expected to go flat. */
  startLow: number;
  startBest: number;
  startHigh: number;
  /** True when the current derivative was used to scale the past tests. */
  adjusted: boolean;
  /** Current pace against the past tests: under 1 is running ahead of them. */
  pace: number | null;
  analogs: Analog[];
}

export type EstimateResult =
  | { ok: true; estimate: Estimate }
  | { ok: false; reason: "no-analogs" | "overdue"; analogs: Analog[]; expectedBy?: number };

/**
 * When radial flow should begin, from past tests of the same well, scaled by how
 * the current derivative is tracking against them. The range covers how gradual
 * the flattening was in the past tests (the start moves with the tolerance) and
 * how well the current pace can be pinned down.
 */
export function estimateStart(
  current: Analysis | null,
  analogs: Analog[],
  settings: DetectionSettings
): EstimateResult {
  if (analogs.length === 0) return { ok: false, reason: "no-analogs", analogs };

  // The current slope curve through the transition. The newest half window is
  // left out: slopes there look back only, and read high while the curve bends.
  const samples: { dt: number; s: number }[] = [];
  if (current && current.lastSlopeDt !== null && current.earlyEndDt !== null) {
    const until = current.lastSlopeDt / Math.pow(10, METHOD.slopeWindow / 2);
    for (let i = 0; i < current.dt.length; i++) {
      const s = current.slope[i];
      if (s !== null && current.dt[i] >= current.earlyEndDt && current.dt[i] <= until) {
        samples.push({ dt: current.dt[i], s });
      }
    }
  }

  let low = Infinity;
  let high = -Infinity;
  let bestSum = 0;
  let paceSum = 0;
  let paced = 0;
  for (let a = 0; a < analogs.length; a++) {
    const analog = analogs[a];
    const pace = samples.length >= 4 ? matchPace(samples, analog) : null;
    if (pace) {
      paceSum += pace.best;
      paced++;
    }
    low = Math.min(low, (pace ? pace.low : 1) * analog.startLoose);
    high = Math.max(high, (pace ? pace.high : 1) * analog.startStrict);
    bestSum += (pace ? pace.best : 1) * analog.start;
  }
  const best = Math.min(Math.max(bestSum / analogs.length, low), high);

  // Well past the latest expected start, allowing for the time a new flat takes to show, and still not flat.
  const elapsed = current?.lastDt ?? 0;
  const stillMoving = current && current.stage !== "radial" && current.stage !== "confirming";
  if (stillMoving && elapsed > high * flagFactor(settings) * OVERDUE_GRACE) {
    return { ok: false, reason: "overdue", analogs, expectedBy: high };
  }
  return {
    ok: true,
    estimate: {
      startLow: low,
      startBest: best,
      startHigh: high,
      adjusted: paced > 0,
      pace: paced > 0 ? paceSum / paced : null,
      analogs,
    },
  };
}
