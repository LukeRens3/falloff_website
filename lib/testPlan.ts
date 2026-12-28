/**
 * Planned shut-in for this year's test, local time. Shown as "tentative" until
 * a shut-in time from this test season is saved under Test setup, which then
 * takes over.
 */
export const PLANNED_SHUT_IN = "2026-12-29T07:00:00";

/** A saved shut-in time older than this many days before the plan belongs to an earlier test. */
export const SEASON_WINDOW_DAYS = 30;

export interface LastYearRun {
  year: number;
  /** The well that run was on, which may differ from this year's well. */
  well: string;
  /** CSV in /public, columns: Time, PSI. */
  file: string;
  /** Local time. Taken from the last reading before the pressure started falling. */
  shutIn: string;
}

/**
 * The run each well is compared against, as sent to the state. The 2025 test
 * was on WDW449, so WDW450 is compared against that.
 */
export const LAST_YEAR: Record<string, LastYearRun> = {
  WDW450: { year: 2025, well: "WDW449", file: "/history/WDW449-2025.csv", shutIn: "2025-12-24T18:40:00" },
  WDW449: { year: 2025, well: "WDW449", file: "/history/WDW449-2025.csv", shutIn: "2025-12-24T18:40:00" },
};
