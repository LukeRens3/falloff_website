/** Index of the last sample at or before t, or -1. */
export function indexAtOrBefore(time: number[], t: number): number {
  let lo = 0;
  let hi = time.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (time[mid] <= t) {
      ans = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return ans;
}

/** Last non-null value at or before index i. */
export function lastValueAt(values: (number | null)[], i: number): { value: number; index: number } | null {
  for (let k = i; k >= 0; k--) {
    const v = values[k];
    if (v !== null) return { value: v, index: k };
  }
  return null;
}

export interface FalloffSeries {
  /** Hours since shut-in, strictly > 0, ascending. */
  dt: number[];
  pressure: number[];
  /** Pressure drop from the shut-in pressure, psi. */
  dp: number[];
}

export function falloffSeries(
  time: number[],
  pressure: (number | null)[],
  shutIn: number,
  pressureAtShutIn: number
): FalloffSeries {
  const out: FalloffSeries = { dt: [], pressure: [], dp: [] };
  for (let i = 0; i < time.length; i++) {
    const p = pressure[i];
    if (p === null || time[i] <= shutIn) continue;
    out.dt.push((time[i] - shutIn) / 3600);
    out.pressure.push(p);
    out.dp.push(pressureAtShutIn - p);
  }
  return out;
}

/**
 * Bourdet pressure derivative, d(dp)/d(ln dt), smoothed over L log10 cycles
 * either side of each point. Near either end of the data the window shrinks to
 * what is available; points with less than half a window on a side are left out.
 */
export function bourdetDerivative(dt: number[], dp: number[], L = 0.1): (number | null)[] {
  const n = dt.length;
  const x = dt.map((t) => Math.log(t));
  const win = L * Math.LN10;
  const out: (number | null)[] = new Array(n).fill(null);
  let j = 0;
  let k = 0;
  for (let i = 1; i < n - 1; i++) {
    while (j + 1 < i && x[i] - x[j + 1] >= win) j++;
    if (k <= i) k = i + 1;
    while (k < n - 1 && x[k] - x[i] < win) k++;
    const dx1 = x[i] - x[j];
    const dx2 = x[k] - x[i];
    if (dx1 < win / 2 || dx2 < win / 2) continue;
    const d1 = (dp[i] - dp[j]) / dx1;
    const d2 = (dp[k] - dp[i]) / dx2;
    out[i] = (d1 * dx2 + d2 * dx1) / (dx1 + dx2);
  }
  return out;
}
