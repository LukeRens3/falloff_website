export interface Well {
  id: string;
  label: string;
  /** Disabled wells are hidden from the site entirely. */
  enabled: boolean;
}

export const WELLS: Well[] = [
  // WDW449 has no downhole tool installed right now. Flip to true to bring it back.
  { id: "WDW449", label: "WDW449", enabled: false },
  { id: "WDW450", label: "WDW450", enabled: true },
];

export const ACTIVE_WELLS = WELLS.filter((w) => w.enabled);
