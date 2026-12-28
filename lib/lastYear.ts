import { parseCsv } from "./csv";
import { indexAtOrBefore } from "./analysis";
import { LAST_YEAR } from "./testPlan";

export interface PastRun {
  year: number;
  well: string;
  /** Hours since shut-in, starting at 0, ascending. */
  dt: number[];
  pressure: number[];
  /** Pressure at shut-in, psi. */
  startPressure: number;
  /** Total drop by the last reading, psi. */
  totalDrop: number;
  /** Length of the run, hours. */
  hours: number;
}

export async function loadLastYear(well: string): Promise<PastRun | null> {
  const run = LAST_YEAR[well];
  if (!run) return null;
  const response = await fetch(run.file);
  if (!response.ok) throw new Error(`Could not load ${run.file} (${response.status})`);
  const data = parseCsv(await response.text());
  const values = data.channels[0]?.values;
  if (!values) return null;

  const shutIn = new Date(run.shutIn).getTime() / 1000;
  const start = indexAtOrBefore(data.time, shutIn);
  if (start < 0) return null;
  const dt: number[] = [];
  const pressure: number[] = [];
  for (let i = start; i < data.time.length; i++) {
    const p = values[i];
    if (p === null) continue;
    dt.push(Math.max(0, (data.time[i] - shutIn) / 3600));
    pressure.push(p);
  }
  if (dt.length < 2) return null;
  return {
    year: run.year,
    well: run.well,
    dt,
    pressure,
    startPressure: pressure[0],
    totalDrop: pressure[0] - pressure[pressure.length - 1],
    hours: dt[dt.length - 1],
  };
}

/** Linear interpolation of ys at x; null outside the data. */
export function interpolate(xs: number[], ys: number[], x: number): number | null {
  if (xs.length === 0 || x < xs[0] || x > xs[xs.length - 1]) return null;
  const i = indexAtOrBefore(xs, x);
  if (i >= xs.length - 1) return ys[xs.length - 1];
  const span = xs[i + 1] - xs[i];
  return span <= 0 ? ys[i] : ys[i] + ((ys[i + 1] - ys[i]) * (x - xs[i])) / span;
}
