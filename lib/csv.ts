export interface Channel {
  name: string;
  values: (number | null)[];
}

export interface WellData {
  headers: string[];
  /** Raw rows, time-ascending, for the table view. */
  rows: string[][];
  /** Epoch seconds, ascending. */
  time: number[];
  /** Numeric columns only (everything after the timestamp column). */
  channels: Channel[];
}

/** Timestamps without a zone are read as local time, same as the start-time setting. */
function parseTime(s: string): number {
  if (/^\d+(\.\d+)?$/.test(s)) {
    const n = Number(s);
    return n > 1e11 ? n / 1000 : n;
  }
  const iso = /^\d{4}-\d\d-\d\d \d/.test(s) ? s.replace(" ", "T") : s;
  return Date.parse(iso) / 1000;
}

const cell = (c: string) => c.trim().replace(/^"(.*)"$/, "$1");

export function parseCsv(text: string): WellData {
  const lines = text.split(/\r?\n/).filter((l) => l.trim() !== "");
  if (lines.length === 0) return { headers: [], rows: [], time: [], channels: [] };

  const headers = lines[0].split(",").map(cell);
  const parsed: { t: number; row: string[] }[] = [];
  for (let i = 1; i < lines.length; i++) {
    const row = lines[i].split(",").map(cell);
    const t = parseTime(row[0] ?? "");
    if (Number.isFinite(t)) parsed.push({ t, row });
  }
  parsed.sort((a, b) => a.t - b.t);
  // uPlot needs strictly ascending x
  const unique = parsed.filter((p, i) => i === 0 || p.t > parsed[i - 1].t);

  const channels: Channel[] = [];
  for (let c = 1; c < headers.length; c++) {
    const values = unique.map((p) => {
      const raw = p.row[c];
      if (raw === undefined || raw === "") return null;
      const n = Number(raw);
      return Number.isFinite(n) ? n : null;
    });
    if (values.some((v) => v !== null)) channels.push({ name: headers[c], values });
  }

  return { headers, rows: unique.map((p) => p.row), time: unique.map((p) => p.t), channels };
}

/** Best guess at which column is the downhole gauge. The user can override it. */
export function guessPressureChannel(names: string[]): number {
  const patterns = [/dhp|down[\s_-]*hole|bhp|bottom[\s_-]*hole/i, /press|psi/i];
  for (let p = 0; p < patterns.length; p++) {
    const preferred = names.findIndex((n) => patterns[p].test(n) && /press|psi|dhp|bhp/i.test(n));
    if (preferred >= 0) return preferred;
  }
  return 0;
}
