// Simulated data for local layout work only (npm run dev, then open /?demo).
// Never reachable in a production build.
import type { FalloffSource } from "./falloffApi";
import { CURRENT_INJECTION } from "./testPlan";

const pad = (n: number) => String(n).padStart(2, "0");
const stamp = (d: Date) =>
  `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;

// /?demo=12 puts the simulated shut-in 12 hours ago. Plain /?demo is 60 hours.
const asked = typeof window === "undefined" ? NaN : Number(new URLSearchParams(window.location.search).get("demo"));
const hoursAgo = asked > 0 ? asked : 60;
let shutIn = new Date(Math.floor(Date.now() / 60000) * 60000 - hoursAgo * 3600e3);
const P_INJ = 4212;

function noise(i: number, k: number) {
  const x = Math.sin(i * 12.9898 + k * 78.233) * 43758.5453;
  return x - Math.floor(x) - 0.5;
}

export const demoSource: FalloffSource = {
  async loadSettings() {
    return { shutIn, pressureAtShutIn: P_INJ };
  },
  async loadWell(_well, startDate, endDate, interval) {
    const step = Number(interval) * 1000;
    const from = new Date(`${startDate}T00:00:00`).getTime();
    const to = Math.min(new Date(`${endDate}T00:00:00`).getTime(), Date.now());
    const lines = ["Timestamp,Downhole Pressure (psi),Wellhead Pressure (psi),Downhole Temp (F),Injection Rate (gpm)"];
    let i = 0;
    for (let t = from; t <= to; t += step, i++) {
      const dtH = (t - shutIn.getTime()) / 3600e3;
      let dhp: number, whp: number, temp: number, rate: number;
      if (dtH <= 0) {
        dhp = P_INJ + noise(i, 1) * 6;
        whp = 1180 + noise(i, 2) * 8;
        temp = 141 + noise(i, 3) * 0.3;
        rate = 310 + noise(i, 4) * 12;
      } else {
        // A quick skin drop, then a derivative that climbs and levels off about a day in, like the
        // real well. It follows equivalent time, as a fall-off after a long injection period does.
        const tp = (shutIn.getTime() - new Date(CURRENT_INJECTION.WDW450.since).getTime()) / 3600e3;
        const te = tp > 0 ? (tp * dtH) / (tp + dtH) : dtH;
        const dp = 240 * (1 - Math.exp(-dtH / 0.05)) + 370 * Math.log(1 + te / 2.5);
        dhp = P_INJ - dp + noise(i, 1) * 0.6;
        whp = Math.max(0, 1180 - dp * 2.4) + noise(i, 2) * 1.5;
        temp = 141 + 9 * (1 - Math.exp(-dtH / 20)) + noise(i, 3) * 0.1;
        rate = 0;
      }
      lines.push(`${stamp(new Date(t))},${dhp.toFixed(2)},${whp.toFixed(2)},${temp.toFixed(2)},${rate.toFixed(1)}`);
    }
    await new Promise((r) => setTimeout(r, 400));
    return { csvText: lines.join("\n"), csvUrl: null };
  },
  async setShutIn(startTime) {
    shutIn = new Date(startTime.replace(" ", "T"));
  },
};
