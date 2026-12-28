import { demoSource } from "./demo";

const API = "https://k6u4wj1e04.execute-api.us-east-2.amazonaws.com/production";

async function post(path: string, body?: unknown) {
  const response = await fetch(`${API}/${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`${path} failed (${response.status})`);
  const result = await response.json();
  // The Lambdas report their own failures inside a 200 response.
  if (result?.errorMessage) throw new Error(`${path} failed: ${result.errorMessage}`);
  if (typeof result?.statusCode === "number" && result.statusCode >= 400) {
    throw new Error(`${path} failed (${result.statusCode}): ${result.body}`);
  }
  return result;
}

export interface FalloffSettings {
  /** Shut-in (test start) time. */
  shutIn: Date;
  /** Downhole pressure recorded when the start time was set, psi. */
  pressureAtShutIn: number | null;
}

export interface WellCsv {
  csvText: string;
  csvUrl: string | null;
}

export interface FalloffSource {
  loadSettings(): Promise<FalloffSettings>;
  /** startDate / endDate are YYYY-MM-DD; interval is seconds between samples. */
  loadWell(well: string, startDate: string, endDate: string, interval: string): Promise<WellCsv>;
  /** startTime is "YYYY-MM-DD HH:mm:ss". */
  setShutIn(startTime: string): Promise<void>;
}

export const liveSource: FalloffSource = {
  async loadSettings() {
    const result = await post("FalloffGettSettings");
    const row = JSON.parse(result.body).data[0];
    const dhp = Number(row.CurrentDHP);
    return {
      // "YYYY-MM-DD HH:mm:ss", local time. The T keeps Safari happy.
      shutIn: new Date(String(row.Date).replace(" ", "T")),
      pressureAtShutIn: Number.isFinite(dhp) && dhp !== 0 ? dhp : null,
    };
  },

  async loadWell(well, startDate, endDate, interval) {
    const result = await post("Falloff", {
      Dates: JSON.stringify({ firstDate: new Date(startDate), secondDate: new Date(endDate) }),
      timeInterval: interval,
      WDW: well,
    });
    const csvUrl: string = result.body;
    const csv = await fetch(csvUrl);
    if (!csv.ok) throw new Error(`CSV download failed (${csv.status})`);
    return { csvText: await csv.text(), csvUrl };
  },

  async setShutIn(startTime) {
    await post("FalloffSetter", startTime);
  },
};

export function getSource(demo: boolean): FalloffSource {
  return demo ? demoSource : liveSource;
}
