/**
 * Inputs for permeability-thickness (kh) and skin, and the two formulas.
 *
 * None of these values are guessed. A well's entry stays null until the real
 * figure is put in, here or in the Inputs panel on the page (which saves to the
 * browser), and kh and skin read "needs inputs" until then.
 */
export interface ReservoirInputs {
  /** Viscosity of the injected fluid at reservoir conditions, cp. */
  viscosity: number | null;
  /** Formation volume factor, reservoir bbl per surface bbl. */
  volumeFactor: number | null;
  /** Net thickness of the injection interval, ft. */
  thickness: number | null;
  /** Porosity, as a fraction (0.20, not 20). */
  porosity: number | null;
  /** Total compressibility, 1/psi. */
  compressibility: number | null;
  /** Wellbore radius, ft. */
  wellboreRadius: number | null;
}

export type InputKey = keyof ReservoirInputs;

export const INPUT_FIELDS: { key: InputKey; symbol: string; label: string; unit: string; usedFor: string }[] = [
  { key: "viscosity", symbol: "μ", label: "Viscosity", unit: "cp", usedFor: "kh and skin" },
  { key: "volumeFactor", symbol: "B", label: "Formation volume factor", unit: "bbl/bbl", usedFor: "kh and skin" },
  { key: "thickness", symbol: "h", label: "Net thickness", unit: "ft", usedFor: "skin" },
  { key: "porosity", symbol: "φ", label: "Porosity", unit: "fraction", usedFor: "skin" },
  { key: "compressibility", symbol: "ct", label: "Total compressibility", unit: "1/psi", usedFor: "skin" },
  { key: "wellboreRadius", symbol: "rw", label: "Wellbore radius", unit: "ft", usedFor: "skin" },
];

const EMPTY: ReservoirInputs = {
  viscosity: null,
  volumeFactor: null,
  thickness: null,
  porosity: null,
  compressibility: null,
  wellboreRadius: null,
};

/** Fill these in from the permit or the last fall-off report to make them the default for everyone. */
export const RESERVOIR: Record<string, ReservoirInputs> = {
  WDW450: { ...EMPTY },
  WDW449: { ...EMPTY },
};

export function defaultInputs(well: string): ReservoirInputs {
  return { ...EMPTY, ...(RESERVOIR[well] ?? {}) };
}

export const GPM_TO_BPD = 1440 / 42;

export interface KhSkin {
  /** Permeability-thickness, md·ft. */
  kh: number | null;
  /** Permeability, md. */
  k: number | null;
  skin: number | null;
  /** Labels of the inputs still needed for each. */
  khNeeds: string[];
  skinNeeds: string[];
}

/**
 * kh = 162.6 q B μ / m, and
 * s = 1.151 [ (p at shut-in − p at 1 h on the line) / m − log10( k / (φ μ ct rw²) ) + 3.23 ],
 * with q in bbl/day, m in psi per log cycle, and the other inputs in the units above.
 */
export function khSkin(
  fit: { m: number; p1hr: number } | null,
  pressureAtShutIn: number,
  rateGpm: number | null,
  inputs: ReservoirInputs
): KhSkin {
  const khNeeds: string[] = [];
  const skinNeeds: string[] = [];
  if (rateGpm === null) khNeeds.push("injection rate");
  if (inputs.viscosity === null) khNeeds.push("viscosity");
  if (inputs.volumeFactor === null) khNeeds.push("formation volume factor");
  if (inputs.thickness === null) skinNeeds.push("net thickness");
  if (inputs.porosity === null) skinNeeds.push("porosity");
  if (inputs.compressibility === null) skinNeeds.push("total compressibility");
  if (inputs.wellboreRadius === null) skinNeeds.push("wellbore radius");

  let kh: number | null = null;
  let k: number | null = null;
  let skin: number | null = null;
  if (fit && fit.m > 0 && khNeeds.length === 0) {
    const q = (rateGpm as number) * GPM_TO_BPD;
    const mu = inputs.viscosity as number;
    kh = (162.6 * q * (inputs.volumeFactor as number) * mu) / fit.m;
    if (skinNeeds.length === 0) {
      k = kh / (inputs.thickness as number);
      const rw = inputs.wellboreRadius as number;
      const group = k / ((inputs.porosity as number) * mu * (inputs.compressibility as number) * rw * rw);
      if (group > 0) {
        skin = 1.151 * ((pressureAtShutIn - fit.p1hr) / fit.m - Math.log(group) / Math.LN10 + 3.23);
      }
    }
  }
  return { kh, k, skin, khNeeds, skinNeeds: khNeeds.concat(skinNeeds) };
}
