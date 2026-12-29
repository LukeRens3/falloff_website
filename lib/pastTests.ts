import { parseCsv } from "./csv";
import { indexAtOrBefore } from "./analysis";
import type { RunInput } from "./radialFlow";
import { LAST_YEAR } from "./testPlan";

/**
 * Earlier shut-ins the radial flow tracker runs its detection on.
 *
 * Add a test by dropping its CSV in /public/history (first column time, second
 * column downhole pressure in psi) and adding an entry here. Nothing in an entry
 * is guessed by the code: what is not known stays null and shows as missing.
 */
export interface PastTest {
  id: string;
  well: string;
  year: number;
  /** Short name for legends and tables. */
  label: string;
  kind: "annual" | "unplanned";
  file: string;
  /** Where the readings came from. */
  source: string;
  /** Local time, on the clock of the file. */
  shutIn: string;
  /** Local time of the last reading that belongs to the fall-off. Omit to use the whole file. */
  end?: string;
  /** Final injection rate, gpm. null = not known. */
  rateGpm: number | null;
  /** Hours of injection before shut-in. null = unknown, so no rate correction is applied. */
  injectionHours: number | null;
  /** What the rate and injection time rest on. */
  rateBasis: string;
  /** Figures from the official report, when we have them. */
  report: { radialFlowHours: number | null; kh: number | null; skin: number | null } | null;
  /** Things a reader should know about this record. */
  flags: string[];
}

/** Plant injection rates (a plunger pump drawing from a tank), as given by the plant. Not measured per test. */
const RATE_2025_GPM = 25;
const RATE_2026_GPM = 35;

export const PAST_TESTS: PastTest[] = [
  {
    id: "WDW449-2025-12",
    well: "WDW449",
    year: 2025,
    label: "Dec 2025",
    kind: "annual",
    file: "/history/WDW449-2025.csv",
    source: "File sent to the state, 10-minute readings",
    // The 5-second gauge record has the pressure turning over at 18:50; this file's clock reads about 4 minutes behind it.
    shutIn: "2025-12-24T18:46:00",
    rateGpm: RATE_2025_GPM,
    injectionHours: null,
    rateBasis:
      "25 gpm, the plant's rate that year, not measured. No rate correction: the rate into this well changed 2 h 24 min before shut-in and how much it took before that is not recorded.",
    report: null,
    flags: [
      "Pressure climbed 575 psi in the 2 h 24 min before shut-in. A short burst of extra injection like that distorts the early fall-off.",
      "This file reads about 10 psi higher than the live gauge record for the same hours.",
      "10-minute readings, so the shut-in time is good to a few minutes. That only matters in the first hour.",
    ],
  },
  {
    id: "WDW450-2026-11",
    well: "WDW450",
    year: 2026,
    label: "Nov 2026",
    kind: "unplanned",
    file: "/history/WDW450-2026-11.csv",
    source: "Live gauge record, 1-minute averages",
    shutIn: "2026-11-08T18:13:50",
    end: "2026-11-10T10:00:00",
    rateGpm: RATE_2026_GPM,
    // Oct 13, 2026 about noon (pressure recovering from the October shut-in) to shut-in.
    injectionHours: 630,
    rateBasis:
      "35 gpm plant rate, not measured. Injection time counted from Oct 13, 2026, when pressure recovered from the previous shut-in.",
    report: null,
    flags: [
      "Not a planned test: an unplanned shut-in found in the gauge record.",
      "Pressure dipped 44 psi and recovered between 17:49 and 18:13, just before shut-in, so the rate was not steady going in.",
      "Injection restarted after 40 hours, which is short for confirming radial flow.",
    ],
  },
];

/** Whether a past test belongs in a well's comparison: the well's own shut-ins, plus the run that well is compared against. */
export function comparesWith(test: PastTest, well: string): boolean {
  const run = LAST_YEAR[well];
  return test.well === well || (!!run && run.file === test.file);
}

export interface PastRun {
  test: PastTest;
  input: RunInput;
  /** Length of the fall-off record, hours. */
  hours: number;
  /** Pressure at shut-in and at the last reading, psi. */
  p0: number;
  pEnd: number;
  /** Problems found in the readings themselves. */
  dataFlags: string[];
}

const fmtHours = (h: number) => (h < 10 ? h.toFixed(1) : h.toFixed(0));

/** Gaps and bad readings in a fall-off, as plain sentences. dt in hours since shut-in, ascending. */
export function checkReadings(dt: number[], dropped: number): string[] {
  const out: string[] = [];
  if (dropped > 0) {
    out.push(`${dropped} reading${dropped === 1 ? " was" : "s were"} missing or not a valid pressure and left out.`);
  }
  if (dt.length < 3) return out;
  const steps: number[] = [];
  for (let i = 1; i < dt.length; i++) steps.push(dt[i] - dt[i - 1]);
  const sorted = steps.slice().sort((a, b) => a - b);
  const typical = sorted[sorted.length >> 1];
  for (let i = 1; i < dt.length; i++) {
    const gap = dt[i] - dt[i - 1];
    if (gap > typical * 3 && gap > 0.25) {
      out.push(`No readings between ${fmtHours(dt[i - 1])} h and ${fmtHours(dt[i])} h after shut-in. Nothing was filled in.`);
    }
  }
  return out;
}

/** Turn a test's CSV into the fall-off the detector runs on. */
export function buildPastRun(test: PastTest, csvText: string): PastRun | null {
  const data = parseCsv(csvText);
  const values = data.channels[0]?.values;
  if (!values) return null;
  const shutIn = new Date(test.shutIn).getTime() / 1000;
  const end = test.end ? new Date(test.end).getTime() / 1000 : Infinity;
  const at = indexAtOrBefore(data.time, shutIn);
  if (at < 0) return null;
  const p0 = values[at];
  if (p0 === null || !(p0 > 0)) return null;

  const dt: number[] = [];
  const pressure: number[] = [];
  let dropped = 0;
  for (let i = at + 1; i < data.time.length && data.time[i] <= end; i++) {
    const p = values[i];
    if (p === null || !(p > 0)) {
      dropped++;
      continue;
    }
    dt.push((data.time[i] - shutIn) / 3600);
    pressure.push(p);
  }
  if (dt.length < 3) return null;
  return {
    test,
    input: { dt, pressure, p0, injectionHours: test.injectionHours },
    hours: dt[dt.length - 1],
    p0,
    pEnd: pressure[pressure.length - 1],
    dataFlags: checkReadings(dt, dropped),
  };
}

export async function loadPastRuns(): Promise<PastRun[]> {
  const runs = await Promise.all(
    PAST_TESTS.map(async (test) => {
      const response = await fetch(test.file);
      if (!response.ok) throw new Error(`Could not load ${test.file} (${response.status})`);
      return buildPastRun(test, await response.text());
    })
  );
  return runs.filter((r): r is PastRun => r !== null);
}
