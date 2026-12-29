/**
 * Planned shut-in for this year's test, local time. Shown as "tentative" until
 * there is an official shut-in below, or a shut-in time from this test season
 * is saved under Test setup.
 */
export const PLANNED_SHUT_IN = "2026-12-29T07:00:00";

export interface OfficialShutIn {
  /** Local time. */
  time: string;
  /** Downhole pressure at that moment, psi. null = read it off the loaded data. */
  pressure: number | null;
  /** What the time and pressure rest on, and anything else worth knowing. Shown on the radial flow tab. */
  notes: string[];
}

/**
 * The official shut-in for this year's test. null until the well is shut in.
 * A different time saved under Test setup takes over from it.
 */
export const OFFICIAL_SHUT_IN: OfficialShutIn | null = {
  time: "2026-12-29T08:46:00",
  pressure: 2670.9,
  notes: [
    "Shut-in time is the official one, 8:46 AM on Dec 29, 2026. The 5-second gauge record agrees: the pressure turned over between 08:46:11 and 08:46:16.",
    "Pressure at shut-in is 2,670.9 psi, the 5-second gauge reading at 08:46:00.",
    "In the 15 hours before shut-in the pressure wandered between about 2,580 and 2,725 psi, so the rate going in was not perfectly steady.",
  ],
};

/** A saved shut-in time older than this many days before the plan belongs to an earlier test. */
export const SEASON_WINDOW_DAYS = 30;

/** Injection leading up to this year's shut-in, for the radial flow tracker's rate correction. */
export interface InjectionPlan {
  /** Rate before shut-in, gpm. */
  rateGpm: number;
  /** Local time steady injection last resumed after a full shut-in. Shut-in minus this is the injection time. */
  since: string;
  /** What those two figures rest on. Shown on the page. */
  basis: string;
}

export const CURRENT_INJECTION: Record<string, InjectionPlan> = {
  WDW450: {
    rateGpm: 35,
    since: "2026-11-10T10:30:00",
    basis:
      "35 gpm plant rate (plunger pump drawing from a tank), all of it into WDW450: WDW449 is not on injection. Not a measured rate. Injection time counted from Nov 10, 2026, when the well went back on injection after the last full shut-in in the pressure record.",
  },
};

export interface LastYearRun {
  year: number;
  /** The well that run was on, which may differ from this year's well. */
  well: string;
  /** CSV in /public, columns: Time, PSI. */
  file: string;
  /** Local time, on the clock of the file. The 5-second gauge record puts it at 18:50; the file reads about 4 minutes behind. */
  shutIn: string;
}

/**
 * The run each well is compared against, as sent to the state. The 2025 test
 * was on WDW449, so WDW450 is compared against that.
 */
export const LAST_YEAR: Record<string, LastYearRun> = {
  WDW450: { year: 2025, well: "WDW449", file: "/history/WDW449-2025.csv", shutIn: "2025-12-24T18:46:00" },
  WDW449: { year: 2025, well: "WDW449", file: "/history/WDW449-2025.csv", shutIn: "2025-12-24T18:46:00" },
};
