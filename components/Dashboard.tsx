"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type uPlot from "uplot";
import Chart from "./Chart";
import RecorderChart from "./RecorderChart";
import RadialFlow, { TrackerStrip, useTracker } from "./RadialFlow";
import { ACTIVE_WELLS } from "@/lib/wells";
import { getSource, type FalloffSettings } from "@/lib/falloffApi";
import { guessPressureChannel, parseCsv, type WellData } from "@/lib/csv";
import { interpolate, loadLastYear, type PastRun } from "@/lib/lastYear";
import { OFFICIAL_SHUT_IN, PLANNED_SHUT_IN, SEASON_WINDOW_DAYS } from "@/lib/testPlan";
import { bourdetDerivative, falloffSeries, indexAtOrBefore, lastValueAt } from "@/lib/analysis";

/* ---------- formatting ---------- */

const pad = (n: number) => String(n).padStart(2, "0");
const toDateInput = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const toDateTimeInput = (d: Date) =>
  `${toDateInput(d)}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
const addDays = (d: Date, days: number) => new Date(d.getTime() + days * 86400e3);

const fmtNum = (v: number, digits = 1) =>
  v.toLocaleString(undefined, { minimumFractionDigits: digits, maximumFractionDigits: digits });
const fmtPsi = (v: number) => `${fmtNum(v)} psi`;
const fmtDateTime = (sec: number) =>
  new Date(sec * 1000).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
const fmtClock = (ms: number) => new Date(ms).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
const fmtElapsed = (hours: number) => (hours < 1 ? `${fmtNum(hours * 60)} min` : `${fmtNum(hours, 2)} h`);
function fmtDuration(sec: number) {
  const s = Math.max(0, Math.floor(sec));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  return d > 0 ? `${d}d ${h}h ${m}m` : h > 0 ? `${h}h ${m}m` : `${m}m`;
}

function useThemeKey() {
  const [key, setKey] = useState("light");
  useEffect(() => {
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const update = () => setKey(mq.matches ? "dark" : "light");
    update();
    mq.addEventListener("change", update);
    return () => mq.removeEventListener("change", update);
  }, []);
  return key;
}

/** True on phone-width screens, where charts get shorter and hover hints are dropped. */
function useNarrow() {
  const [narrow, setNarrow] = useState(() => window.matchMedia("(max-width: 640px)").matches);
  useEffect(() => {
    const mq = window.matchMedia("(max-width: 640px)");
    const update = () => setNarrow(mq.matches);
    mq.addEventListener("change", update);
    return () => mq.removeEventListener("change", update);
  }, []);
  return narrow;
}

/* ---------- small pieces ---------- */

function Tile(props: { label: string; value: string | null; unit?: string; note?: string; hero?: boolean }) {
  return (
    <div className={`card tile${props.hero ? " hero" : ""}`}>
      <div className="label">{props.label}</div>
      <div className="value">
        {props.value ?? "—"}
        {props.value !== null && props.unit && <span className="unit">{props.unit}</span>}
      </div>
      <div className="note">{props.note}</div>
    </div>
  );
}

function SetupDialog(props: {
  current: Date | null;
  onClose: () => void;
  onSave: (startTime: string) => Promise<void>;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [value, setValue] = useState(() => toDateTimeInput(props.current ?? new Date()));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    ref.current?.showModal();
  }, []);

  const save = async () => {
    if (!value) return;
    setSaving(true);
    setError(null);
    try {
      const full = value.length === 16 ? `${value}:00` : value;
      await props.onSave(full.replace("T", " "));
      props.onClose();
    } catch (err) {
      console.error("Failed to set shut-in time:", err);
      setError("Could not save the shut-in time. Try again.");
      setSaving(false);
    }
  };

  return (
    <dialog ref={ref} onClose={props.onClose}>
      <h2>Test setup</h2>
      <p>
        Set when the well was shut in. Fall-off, elapsed time and the semi-log and log-log plots are all measured
        from this time.
      </p>
      <div className="row">
        <label className="field" style={{ flex: 1 }}>
          <span>Shut-in time</span>
          <input
            type="datetime-local"
            step={1}
            value={value}
            onChange={(e) => setValue(e.target.value)}
            disabled={saving}
          />
        </label>
        <button className="btn" onClick={() => setValue(toDateTimeInput(new Date()))} disabled={saving}>
          Now
        </button>
      </div>
      {error && (
        <div className="notice error" role="alert" style={{ marginTop: 12 }}>
          <span className="icon">!</span>
          {error}
        </div>
      )}
      <div className="actions">
        <button className="btn" onClick={props.onClose} disabled={saving}>
          Cancel
        </button>
        <button className="btn primary" onClick={save} disabled={saving || !value}>
          {saving ? "Saving…" : "Save shut-in time"}
        </button>
      </div>
    </dialog>
  );
}

const PAGE = 200;

function DataTable(props: { data: WellData; onDownload: () => void }) {
  const { data } = props;
  const [limit, setLimit] = useState(PAGE);
  const total = data.rows.length;
  const shown = Math.min(limit, total);
  // newest first
  const rows = useMemo(() => {
    const out: string[][] = [];
    for (let i = total - 1; i >= total - shown; i--) out.push(data.rows[i]);
    return out;
  }, [data, total, shown]);

  return (
    <details className="card">
      <summary>Data table ({total.toLocaleString()} rows)</summary>
      <div className="table-bar">
        <span>
          Showing the latest {shown.toLocaleString()} of {total.toLocaleString()} rows
        </span>
        {shown < total && (
          <button className="btn" onClick={() => setLimit(limit + PAGE)}>
            Show {Math.min(PAGE, total - shown)} more
          </button>
        )}
        <span className="spacer" />
        <button className="btn" onClick={props.onDownload}>
          Download CSV
        </button>
      </div>
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              {data.headers.map((h, i) => (
                <th key={i}>{h}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row, r) => (
              <tr key={r}>
                {row.map((c, i) => (
                  <td key={i}>{c}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </details>
  );
}

/* ---------- dashboard ---------- */

const RATE_WINDOWS = [
  { steps: 1, label: "10 min" },
  { steps: 3, label: "30 min" },
  { steps: 6, label: "1 hour" },
];

type Tab = "history" | "radial" | "compare" | "semilog" | "loglog";

/**
 * The shut-in this page counts from: a time saved under Test setup this season,
 * else the official shut-in, else the tentative plan.
 */
function resolveTest(settings: FalloffSettings | null) {
  const planned = new Date(PLANNED_SHUT_IN);
  const cutoff = planned.getTime() - SEASON_WINDOW_DAYS * 86400e3;
  const official = OFFICIAL_SHUT_IN ? { shutIn: new Date(OFFICIAL_SHUT_IN.time), pressureAtShutIn: OFFICIAL_SHUT_IN.pressure, tentative: false } : null;
  if (settings && settings.shutIn.getTime() >= cutoff) {
    // Saving the same time under Test setup records the pressure at the moment of saving, not at shut-in.
    if (official && Math.abs(settings.shutIn.getTime() - official.shutIn.getTime()) < 60e3) return official;
    return { shutIn: settings.shutIn, pressureAtShutIn: settings.pressureAtShutIn, tentative: false };
  }
  return official ?? { shutIn: planned, pressureAtShutIn: null, tentative: true };
}

function Lane(props: { name: string; note: string; value: number | null; ghost?: number; scale: number; kind: string }) {
  const pct = (v: number) => `${Math.max(0, Math.min(100, (v / props.scale) * 100))}%`;
  return (
    <div className="lane">
      <div className="lane-name">
        <strong>
          <i className="pen-key" style={{ background: props.kind === "this" ? "var(--series-1)" : "var(--ghost)" }} />
          {props.name}
        </strong>
        <span>{props.note}</span>
      </div>
      <div className="track">
        {props.ghost !== undefined && <div className="fill ghost" style={{ width: pct(props.ghost) }} />}
        {props.value !== null && props.value > 0 && (
          <div className={`fill ${props.kind}`} style={{ width: pct(props.value) }} />
        )}
      </div>
      <div className="lane-value">{props.value !== null ? `${fmtNum(props.value)} psi` : "—"}</div>
    </div>
  );
}

export default function Dashboard(props: { demo?: boolean }) {
  const source = useMemo(() => getSource(!!props.demo), [props.demo]);
  const themeKey = useThemeKey();
  const narrow = useNarrow();

  const [well, setWell] = useState(ACTIVE_WELLS[0]?.id ?? "");
  const [startDate, setStartDate] = useState(() => toDateInput(addDays(new Date(), -4)));
  const [endDate, setEndDate] = useState(() => toDateInput(addDays(new Date(), 1)));
  const [interval, setIntervalSec] = useState("600");
  const [autoRefresh, setAutoRefresh] = useState("300");

  const [settings, setSettings] = useState<FalloffSettings | null>(null);
  const [settingsFailed, setSettingsFailed] = useState(false);
  const [ready, setReady] = useState(false);
  const [data, setData] = useState<WellData | null>(null);
  const [csvText, setCsvText] = useState<string | null>(null);
  const [lastYear, setLastYear] = useState<PastRun | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [updatedAt, setUpdatedAt] = useState<number | null>(null);

  const [pressureName, setPressureName] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>(() => {
    const fromHash = window.location.hash.slice(1);
    return (["history", "radial", "compare", "semilog", "loglog"] as string[]).includes(fromHash)
      ? (fromHash as Tab)
      : "history";
  });
  const [compareMode, setCompareMode] = useState<"change" | "pressure" | "rate">("change");
  const [rateSteps, setRateSteps] = useState(1);
  const [xRange, setXRange] = useState<[number, number] | null>(null);
  const [setupOpen, setSetupOpen] = useState(false);
  const [now, setNow] = useState(() => Date.now());

  const loadSettings = useCallback(async () => {
    try {
      const s = await source.loadSettings();
      if (Number.isNaN(s.shutIn.getTime())) throw new Error("Invalid shut-in time in settings");
      setSettings(s);
      setSettingsFailed(false);
      return s;
    } catch (err) {
      console.error("Failed to load test settings:", err);
      setSettingsFailed(true);
      return null;
    }
  }, [source]);

  const requestId = useRef(0);
  const loadData = useCallback(
    async (w: string, start: string, end: string, iv: string) => {
      if (!w) return;
      if (!start || !end || start > end) {
        setError("The start date must be on or before the end date.");
        return;
      }
      const id = ++requestId.current;
      setLoading(true);
      setError(null);
      try {
        const result = await source.loadWell(w, start, end, iv);
        if (id !== requestId.current) return;
        setData(parseCsv(result.csvText));
        setCsvText(result.csvText);
        setUpdatedAt(Date.now());
      } catch (err) {
        if (id !== requestId.current) return;
        console.error("Failed to load fall-off data:", err);
        setError("Could not load fall-off data. Check your connection and try again.");
      } finally {
        if (id === requestId.current) setLoading(false);
      }
    },
    [source]
  );

  // First visit: read the test settings, start the window a day before shut-in.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const s = await loadSettings();
      if (cancelled) return;
      const shutIn = resolveTest(s).shutIn;
      if (Math.abs(Date.now() - shutIn.getTime()) < 45 * 86400e3) {
        setStartDate(toDateInput(addDays(shutIn, -1)));
        if (shutIn.getTime() > Date.now()) setEndDate(toDateInput(addDays(shutIn, 1)));
      }
      setReady(true);
    })();
    return () => {
      cancelled = true;
    };
  }, [loadSettings]);

  // Filters scope everything: any change reloads.
  useEffect(() => {
    if (!ready) return;
    setXRange(null);
    loadData(well, startDate, endDate, interval);
  }, [ready, well, startDate, endDate, interval, loadData]);

  useEffect(() => {
    let cancelled = false;
    setLastYear(null);
    loadLastYear(well)
      .then((run) => !cancelled && setLastYear(run))
      .catch((err) => console.error("Failed to load last year's run:", err));
    return () => {
      cancelled = true;
    };
  }, [well]);

  const refresh = useCallback(() => {
    loadSettings();
    loadData(well, startDate, endDate, interval);
  }, [loadSettings, loadData, well, startDate, endDate, interval]);

  useEffect(() => {
    const sec = Number(autoRefresh);
    if (!ready || !sec) return;
    const timer = window.setInterval(refresh, sec * 1000);
    return () => window.clearInterval(timer);
  }, [ready, autoRefresh, refresh]);

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30000);
    return () => window.clearInterval(timer);
  }, []);

  const onXRange = useCallback((r: [number, number] | null) => {
    setXRange((prev) => (prev === r || (prev && r && prev[0] === r[0] && prev[1] === r[1]) ? prev : r));
  }, []);

  const downloadCsv = useCallback(() => {
    if (!csvText) return;
    const url = URL.createObjectURL(new Blob([csvText], { type: "text/csv" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = `falloff_${well}_${startDate}_to_${endDate}.csv`;
    link.click();
    URL.revokeObjectURL(url);
  }, [csvText, well, startDate, endDate]);

  /* ----- derived ----- */

  const test = useMemo(() => resolveTest(settings), [settings]);
  const shutInSec = test.shutIn.getTime() / 1000;
  const pending = shutInSec > now / 1000;
  const thisYear = test.shutIn.getFullYear();

  const pIdx = useMemo(() => {
    if (!data || data.channels.length === 0) return -1;
    const names = data.channels.map((c) => c.name);
    const chosen = pressureName ? names.indexOf(pressureName) : -1;
    return chosen >= 0 ? chosen : guessPressureChannel(names);
  }, [data, pressureName]);
  const pressure = data && pIdx >= 0 ? data.channels[pIdx] : null;

  const stats = useMemo(() => {
    if (!data || !pressure) return null;
    const { time } = data;
    const latest = lastValueAt(pressure.values, time.length - 1);
    if (!latest) return null;
    const latestTime = time[latest.index];
    const started = latestTime > shutInSec;
    const atShutIn = started ? lastValueAt(pressure.values, indexAtOrBefore(time, shutInSec)) : null;
    const reference = started ? test.pressureAtShutIn ?? atShutIn?.value ?? null : null;
    let rate: number | null = null;
    const prev = lastValueAt(pressure.values, indexAtOrBefore(time, latestTime - 3600));
    if (prev && latestTime > time[prev.index]) {
      rate = (latest.value - prev.value) / ((latestTime - time[prev.index]) / 3600);
    }
    return {
      latest: latest.value,
      latestTime,
      reference,
      started,
      elapsedHours: started ? (latestTime - shutInSec) / 3600 : null,
      falloff: started && reference !== null ? reference - latest.value : null,
      rate,
    };
  }, [data, pressure, shutInSec, test.pressureAtShutIn]);

  const historyData = useMemo<uPlot.AlignedData | null>(
    () => (data && pressure ? [data.time, pressure.values] : null),
    [data, pressure]
  );
  const otherChannels = useMemo(() => (data ? data.channels.filter((_, i) => i !== pIdx) : []), [data, pIdx]);
  const otherData = useMemo<uPlot.AlignedData[]>(
    () => (data ? otherChannels.map((c) => [data.time, c.values]) : []),
    [data, otherChannels]
  );

  const falloff = useMemo(() => {
    if (!data || !pressure || !stats || stats.reference === null) return null;
    const f = falloffSeries(data.time, pressure.values, shutInSec, stats.reference);
    return f.dt.length >= 1 ? f : null;
  }, [data, pressure, shutInSec, stats]);
  const semilogData = useMemo<uPlot.AlignedData | null>(
    () => (falloff && falloff.dt.length >= 3 ? [falloff.dt, falloff.pressure] : null),
    [falloff]
  );
  const loglogData = useMemo<uPlot.AlignedData | null>(() => {
    if (!falloff || falloff.dt.length < 3) return null;
    const derivative = bourdetDerivative(falloff.dt, falloff.dp);
    return [
      falloff.dt,
      falloff.dp.map((v) => (v > 0 ? v : null)),
      derivative.map((v) => (v !== null && v > 0 ? v : null)),
    ];
  }, [falloff]);

  // The same fall-off, handed to the radial flow tracker.
  const liveFalloff = useMemo(() => {
    const ref = stats?.reference ?? null;
    return falloff && ref !== null ? { dt: falloff.dt, pressure: falloff.pressure, p0: ref } : null;
  }, [falloff, stats]);
  const tracker = useTracker({
    well,
    year: thisYear,
    live: liveFalloff,
    shutIn: test.shutIn,
    tentative: test.tentative,
    pending,
    now,
  });

  // This year's run from shut-in: hours and pressure, starting at the shut-in pressure.
  const thisRun = useMemo(() => {
    const ref = stats?.reference ?? null;
    if (!falloff || ref === null) return null;
    return { dt: [0, ...falloff.dt], pressure: [ref, ...falloff.pressure], start: ref };
  }, [falloff, stats]);

  // Both years on one clock: hours since each shut-in, every 10 minutes.
  const compareData = useMemo<uPlot.AlignedData | null>(() => {
    if (!lastYear) return null;
    const end = Math.max(lastYear.hours, thisRun ? thisRun.dt[thisRun.dt.length - 1] : 0);
    const at = (run: { dt: number[]; pressure: number[] } | null, h: number) =>
      run ? interpolate(run.dt, run.pressure, h) : null;
    const value = (run: { dt: number[]; pressure: number[] } | null, start: number, h: number) => {
      const p = at(run, h);
      if (p === null) return null;
      if (compareMode === "pressure") return p;
      if (compareMode === "change") return p - start;
      // psi lost over the window ending at h; the log axis cannot show zero or a rise
      const before = at(run, h - rateSteps / 6);
      return before !== null && before - p > 0 ? before - p : null;
    };
    const x: number[] = [];
    const a: (number | null)[] = [];
    const b: (number | null)[] = [];
    for (let k = compareMode === "rate" ? rateSteps : 0; k / 6 <= end + 1e-9; k++) {
      const h = k / 6;
      x.push(h);
      a.push(value(thisRun, thisRun?.start ?? 0, h));
      b.push(value(lastYear, lastYear.startPressure, h));
    }
    return x.length >= 2 ? [x, a, b] : null;
  }, [lastYear, thisRun, compareMode, rateSteps]);

  // Drop and 10-minute drop rate at fixed times after shut-in, both years.
  const checkpoints = useMemo(() => {
    if (!lastYear) return [];
    const read = (run: { dt: number[]; pressure: number[] } | null, start: number, h: number) => {
      if (!run) return { drop: null, per10: null };
      const p = interpolate(run.dt, run.pressure, h);
      const before = interpolate(run.dt, run.pressure, h - 1 / 6);
      return { drop: p === null ? null : start - p, per10: p === null || before === null ? null : before - p };
    };
    return [1, 2, 4, 8, 12, 24, 36, 48, 72, 96, 120, 144, 168]
      .map((h) => ({ h, now: read(thisRun, thisRun?.start ?? 0, h), past: read(lastYear, lastYear.startPressure, h) }))
      .filter((row) => row.now.drop !== null || row.past.drop !== null);
  }, [lastYear, thisRun]);

  const recorderPast = useMemo(
    () =>
      lastYear
        ? { label: String(lastYear.year), dt: lastYear.dt, drop: lastYear.pressure.map((p) => lastYear.startPressure - p) }
        : null,
    [lastYear]
  );
  const recorderCurrent = useMemo(
    () =>
      thisRun ? { label: String(thisYear), dt: thisRun.dt, drop: thisRun.pressure.map((p) => thisRun.start - p) } : null,
    [thisRun, thisYear]
  );

  const race = useMemo(() => {
    if (!lastYear) return null;
    const elapsed = stats?.elapsedHours ?? null;
    const mine = stats?.falloff ?? null;
    const past = elapsed !== null ? interpolate(lastYear.dt, lastYear.pressure, elapsed) : null;
    const theirs = past !== null ? lastYear.startPressure - past : null;
    return {
      elapsed,
      mine,
      theirs,
      beyond: elapsed !== null && elapsed > lastYear.hours,
      scale: Math.max(lastYear.totalDrop, mine ?? 0) * 1.04,
    };
  }, [lastYear, stats]);

  const markers = useMemo(
    () => [{ x: shutInSec, label: test.tentative ? "Planned shut-in" : "Shut-in" }],
    [shutInSec, test.tentative]
  );
  const pressureSeries = useMemo(
    () => [{ label: pressure?.name ?? "Pressure", colorVar: "--series-1" }],
    [pressure?.name]
  );
  const semilogSeries = useMemo(
    () => [{ label: pressure?.name ?? "Pressure", colorVar: "--series-1" }],
    [pressure?.name]
  );
  const loglogSeries = useMemo(
    () => [
      { label: "Pressure change", colorVar: "--series-1" },
      { label: "Derivative", colorVar: "--series-2" },
    ],
    []
  );
  const pastLabel = lastYear
    ? `${lastYear.year}${lastYear.well !== well ? ` (${lastYear.well})` : ""}`
    : "";
  const compareSeries = useMemo(
    () => [
      { label: String(thisYear), colorVar: "--series-1" },
      { label: pastLabel, colorVar: "--ghost" },
    ],
    [thisYear, pastLabel]
  );

  const rateLabel = RATE_WINDOWS.find((w) => w.steps === rateSteps)?.label ?? "10 min";
  const wellLabel = ACTIVE_WELLS.find((w) => w.id === well)?.label ?? well;
  const sinceShutIn = now / 1000 - shutInSec;
  const shutInText = `${fmtDateTime(shutInSec)}${test.tentative ? " (tentative)" : ""}`;
  const noFalloffMessage = pending
    ? `Shut-in is planned for ${shutInText}. This plot fills in once the well is shut in.`
    : "No pressure readings after shut-in in this date range yet.";
  const tabs: { id: Tab; label: string }[] = [
    { id: "history", label: "Pressure history" },
    { id: "radial", label: "Radial flow" },
    ...(lastYear ? [{ id: "compare" as Tab, label: `${thisYear} vs ${lastYear.year}` }] : []),
    { id: "semilog", label: "Semi-log" },
    { id: "loglog", label: "Log-log diagnostic" },
  ];

  let raceHeadline = "";
  if (lastYear && race) {
    const lastRun = `In ${lastYear.year} ${lastYear.well} fell ${fmtNum(lastYear.totalDrop, 0)} psi over ${fmtNum(lastYear.hours, 0)} hours.`;
    if (race.mine === null || race.elapsed === null) {
      raceHeadline = pending
        ? `Shut-in is planned for ${shutInText}, in ${fmtDuration(-sinceShutIn)}. ${lastRun}`
        : `Waiting for the first readings after shut-in. ${lastRun}`;
    } else if (race.theirs === null) {
      raceHeadline = `${fmtDuration(race.elapsed * 3600)} in, down ${fmtNum(race.mine)} psi. ${lastYear.year}'s record stops at ${fmtNum(lastYear.hours, 0)} hours. ${lastRun}`;
    } else {
      const gap = race.mine - race.theirs;
      raceHeadline =
        `${fmtDuration(race.elapsed * 3600)} in, down ${fmtNum(race.mine)} psi: ` +
        (Math.abs(gap) < 0.05
          ? `level with ${lastYear.year} at the same point.`
          : `${fmtNum(Math.abs(gap))} psi ${gap > 0 ? "more" : "less"} than ${lastYear.year} at the same point.`);
    }
  }

  if (ACTIVE_WELLS.length === 0) {
    return (
      <main className="app">
        <div className="card empty">No wells are enabled. Enable one in lib/wells.ts.</div>
      </main>
    );
  }

  return (
    <main className="app">
      <header className="plate">
        <span className="well-tag">{wellLabel}</span>
        <div>
          <h1>Pressure fall-off test</h1>
          <div className="plate-sub">
            Annual shut-in test · {thisYear}
            <span aria-live="polite">{loading ? " · loading…" : updatedAt ? ` · updated ${fmtClock(updatedAt)}` : ""}</span>
          </div>
        </div>
        <span className={`lamp${pending ? "" : " live"}`}>
          <i />
          {pending
            ? `Shut-in planned ${shutInText} · in ${fmtDuration(-sinceShutIn)}`
            : `Shut in ${shutInText} · ${fmtDuration(sinceShutIn)} ago`}
        </span>
        <span className="spacer" />
        <button className="btn download" onClick={downloadCsv} disabled={!csvText}>
          <svg viewBox="0 0 16 16" width="18" height="18" aria-hidden="true">
            <path d="M8 2v8m0 0L4.5 6.5M8 10l3.5-3.5M3 13h10" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
          Download CSV
        </button>
        <button className="btn on-plate" onClick={refresh} disabled={loading || !ready}>
          Refresh
        </button>
        <button className="btn on-plate" onClick={() => setSetupOpen(true)}>
          Test setup
        </button>
      </header>

      {props.demo && (
        <div className="notice" role="status">
          <span className="icon">i</span>
          Simulated demo data. Nothing on this page comes from the well, except last year&apos;s run.
        </div>
      )}

      <div className="filters">
        {ACTIVE_WELLS.length > 1 && (
          <label className="field">
            <span>Well</span>
            <select value={well} onChange={(e) => setWell(e.target.value)}>
              {ACTIVE_WELLS.map((w) => (
                <option key={w.id} value={w.id}>
                  {w.label}
                </option>
              ))}
            </select>
          </label>
        )}
        <label className="field">
          <span>From</span>
          <input type="date" value={startDate} max={endDate} onChange={(e) => setStartDate(e.target.value)} />
        </label>
        <label className="field">
          <span>To</span>
          <input type="date" value={endDate} min={startDate} onChange={(e) => setEndDate(e.target.value)} />
        </label>
        <label className="field">
          <span>Sample interval</span>
          <select value={interval} onChange={(e) => setIntervalSec(e.target.value)}>
            <option value="60">1 minute</option>
            <option value="300">5 minutes</option>
            <option value="600">10 minutes</option>
            <option value="900">15 minutes</option>
            <option value="1800">30 minutes</option>
            <option value="3600">1 hour</option>
          </select>
        </label>
        <label className="field">
          <span>Auto-refresh</span>
          <select value={autoRefresh} onChange={(e) => setAutoRefresh(e.target.value)}>
            <option value="0">Off</option>
            <option value="60">Every minute</option>
            <option value="300">Every 5 minutes</option>
            <option value="900">Every 15 minutes</option>
          </select>
        </label>
        {data && data.channels.length > 1 && (
          <label className="field">
            <span>Downhole pressure column</span>
            <select value={pressure?.name ?? ""} onChange={(e) => setPressureName(e.target.value)}>
              {data.channels.map((c) => (
                <option key={c.name} value={c.name}>
                  {c.name}
                </option>
              ))}
            </select>
          </label>
        )}
      </div>

      {error && (
        <div className="notice error" role="alert">
          <span className="icon">!</span>
          {error}
        </div>
      )}
      {settingsFailed && (
        <div className="notice error" role="alert">
          <span className="icon">!</span>
          Could not load the saved test settings, so the shut-in time shown may not be current.
        </div>
      )}

      <section className="tiles" aria-label="Test summary">
        <Tile
          hero
          label="Downhole pressure now"
          value={stats ? fmtNum(stats.latest) : null}
          unit="psi"
          note={stats ? `Latest reading, ${fmtDateTime(stats.latestTime)}` : undefined}
        />
        <Tile
          label="Pressure at shut-in"
          value={stats && stats.reference !== null ? fmtNum(stats.reference) : null}
          unit="psi"
          note={pending ? `Planned ${shutInText}` : shutInText}
        />
        <Tile
          label="Fall-off since shut-in"
          value={stats && stats.falloff !== null ? fmtNum(stats.falloff) : null}
          unit="psi"
          note={
            stats && stats.falloff !== null && stats.reference
              ? `${fmtNum((stats.falloff / stats.reference) * 100)}% of shut-in pressure`
              : pending
                ? "Starts at shut-in"
                : undefined
          }
        />
        <Tile
          label={pending ? "Shut-in starts in" : "Time since shut-in"}
          value={fmtDuration(Math.abs(sinceShutIn))}
          note={`${fmtNum(Math.abs(sinceShutIn) / 3600)} hours`}
        />
        <Tile
          label="Drop per 10 minutes"
          value={stats && stats.rate !== null ? fmtNum(-stats.rate / 6, 2) : null}
          unit="psi"
          note="Average over the last hour"
        />
      </section>

      <TrackerStrip tracker={tracker} onOpen={() => setTab("radial")} />

      {lastYear && race && (
        <section className="card race" aria-label={`${thisYear} against ${lastYear.year}`}>
          <RecorderChart current={recorderCurrent} past={recorderPast!} center={wellLabel} />
          <div className="race-side">
            <h2>
              {thisYear} vs {pastLabel}
            </h2>
            <p>{raceHeadline}</p>
          <Lane
            name={String(thisYear)}
            note={race.elapsed !== null ? `${fmtDuration(race.elapsed * 3600)} after shut-in` : "not started"}
            value={race.mine}
            scale={race.scale}
            kind="this"
          />
          <Lane
            name={String(lastYear.year)}
            note={
              race.elapsed === null || race.beyond
                ? `full run, ${fmtNum(lastYear.hours, 0)} hours`
                : "at the same point"
            }
            value={race.elapsed === null || race.beyond ? lastYear.totalDrop : race.theirs}
            ghost={lastYear.totalDrop}
            scale={race.scale}
            kind="past"
          />
          <div className="race-foot">
            Bars and chart show pressure drop since shut-in. The hatched bar is the full {pastLabel} run:{" "}
            {fmtNum(lastYear.startPressure, 0)} psi down to {fmtNum(lastYear.startPressure - lastYear.totalDrop, 0)} psi.
          </div>
          <div>
            <button className="btn" onClick={() => setTab("compare")}>
              Compare curves and drop rate
            </button>
          </div>
          </div>
        </section>
      )}

      <div className="tabs" role="tablist">
        {tabs.map((t) => (
          <button key={t.id} role="tab" className="tab" aria-selected={tab === t.id} onClick={() => setTab(t.id)}>
            {t.label}
          </button>
        ))}
      </div>

      <div className={loading ? "stale" : undefined} role="tabpanel">
        {tab !== "compare" && tab !== "radial" && !data && (
          <div className="card empty">{loading || !ready ? "Loading fall-off data…" : "No data loaded."}</div>
        )}
        {tab !== "compare" && tab !== "radial" && data && !historyData && (
          <div className="card empty">No readings in this date range.</div>
        )}

        {tab === "radial" && <RadialFlow tracker={tracker} narrow={narrow} themeKey={themeKey} />}

        {tab === "history" && historyData && (
          <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
            <section className="card">
              <div className="chart-head">
                <h2>Downhole pressure</h2>
                <span className="sub">
                  {pressure?.name}
                  {narrow ? " · tap for a reading" : " · drag to zoom, double-click to reset"}
                </span>
                <span className="spacer" />
                {xRange && (
                  <button className="btn" onClick={() => setXRange(null)}>
                    Reset zoom
                  </button>
                )}
              </div>
              <Chart
                data={historyData}
                series={pressureSeries}
                xKind="time"
                height={narrow ? 260 : 380}
                syncKey="history"
                markers={markers}
                xRange={xRange}
                onXRange={onXRange}
                formatX={fmtDateTime}
                formatY={fmtPsi}
                ariaLabel={`Downhole pressure over time for ${wellLabel}`}
                themeKey={themeKey}
              />
            </section>
            {otherChannels.length > 0 && (
              <div className="channels">
                {otherChannels.map((c, i) => (
                  <section className="card" key={c.name}>
                    <div className="chart-head">
                      <h3>{c.name}</h3>
                    </div>
                    <Chart
                      data={otherData[i]}
                      series={[{ label: c.name, colorVar: "--series-1" }]}
                      xKind="time"
                      height={narrow ? 150 : 170}
                      compact
                      syncKey="history"
                      markers={markers}
                      xRange={xRange}
                      onXRange={onXRange}
                      formatX={fmtDateTime}
                      formatY={(v) => fmtNum(v, 2)}
                      ariaLabel={`${c.name} over time for ${wellLabel}`}
                      themeKey={themeKey}
                    />
                  </section>
                ))}
              </div>
            )}
          </div>
        )}

        {tab === "compare" && lastYear && (
          <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
            <section className="card">
              <div className="chart-head">
                <h2>
                  {compareMode === "change"
                    ? "Pressure change since shut-in"
                    : compareMode === "pressure"
                      ? "Downhole pressure"
                      : `Pressure lost per ${rateLabel}`}
                </h2>
                <span className="sub">
                  Both years lined up at shut-in · hours since shut-in{compareMode === "rate" ? " · log scale" : ""}
                </span>
                <span className="spacer" />
                <div className="legend">
                  <span>
                    <i className="line-key" style={{ background: "var(--series-1)" }} />
                    {thisYear}
                    {thisRun ? "" : " (not started)"}
                  </span>
                  <span>
                    <i className="line-key" style={{ background: "var(--ghost)" }} />
                    {pastLabel}
                  </span>
                </div>
                {compareMode === "rate" && (
                  <div className="segmented" role="group" aria-label="Rate window">
                    {RATE_WINDOWS.map((w) => (
                      <button key={w.steps} aria-pressed={rateSteps === w.steps} onClick={() => setRateSteps(w.steps)}>
                        {w.label}
                      </button>
                    ))}
                  </div>
                )}
                <div className="segmented" role="group" aria-label="What to plot">
                  <button aria-pressed={compareMode === "change"} onClick={() => setCompareMode("change")}>
                    Total drop
                  </button>
                  <button aria-pressed={compareMode === "rate"} onClick={() => setCompareMode("rate")}>
                    Drop rate
                  </button>
                  <button aria-pressed={compareMode === "pressure"} onClick={() => setCompareMode("pressure")}>
                    Actual pressure
                  </button>
                </div>
              </div>
              {compareData && (
                <Chart
                  data={compareData}
                  series={compareSeries}
                  xKind="linear"
                  yLog={compareMode === "rate"}
                  height={narrow ? 300 : 440}
                  formatX={(h) => `${fmtDuration(h * 3600)} after shut-in`}
                  formatY={(v) => (compareMode === "rate" ? `${fmtNum(v, 2)} psi per ${rateLabel}` : fmtPsi(v))}
                  ariaLabel={`Pressure since shut-in, ${thisYear} against ${lastYear.year}`}
                  themeKey={themeKey}
                />
              )}
            </section>

            <section className="card">
              <div className="chart-head">
                <h2>Checkpoints</h2>
                <span className="sub">Total drop and 10-minute drop at set times after shut-in</span>
              </div>
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>After shut-in</th>
                      <th>{thisYear} drop</th>
                      <th>{lastYear.year} drop</th>
                      <th>Difference</th>
                      <th>{thisYear} per 10 min</th>
                      <th>{lastYear.year} per 10 min</th>
                    </tr>
                  </thead>
                  <tbody>
                    {checkpoints.map((row) => (
                      <tr key={row.h}>
                        <td>{row.h} h</td>
                        <td>{row.now.drop !== null ? fmtNum(row.now.drop) : "—"}</td>
                        <td>{row.past.drop !== null ? fmtNum(row.past.drop) : "—"}</td>
                        <td>
                          {row.now.drop !== null && row.past.drop !== null
                            ? `${row.now.drop - row.past.drop >= 0 ? "+" : "−"}${fmtNum(Math.abs(row.now.drop - row.past.drop))}`
                            : "—"}
                        </td>
                        <td>{row.now.per10 !== null ? fmtNum(row.now.per10, 2) : "—"}</td>
                        <td>{row.past.per10 !== null ? fmtNum(row.past.per10, 2) : "—"}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <p className="race-foot" style={{ marginTop: 8 }}>
                All values in psi. A positive difference means {thisYear} has dropped more than {lastYear.year} by that time.
              </p>
            </section>
          </div>
        )}

        {tab === "semilog" && historyData && (
          <section className="card">
            <div className="chart-head">
              <h2>Pressure vs. time since shut-in</h2>
              <span className="sub">Semi-log (MDH) · hours since shut-in on a log scale</span>
            </div>
            {semilogData ? (
              <Chart
                data={semilogData}
                series={semilogSeries}
                xKind="log"
                height={narrow ? 300 : 460}
                formatX={fmtElapsed}
                formatY={fmtPsi}
                ariaLabel="Downhole pressure against log of hours since shut-in"
                themeKey={themeKey}
              />
            ) : (
              <div className="empty">{noFalloffMessage}</div>
            )}
          </section>
        )}

        {tab === "loglog" && historyData && (
          <section className="card">
            <div className="chart-head">
              <h2>Pressure change and derivative</h2>
              <span className="sub">Log-log · psi against hours since shut-in</span>
              <span className="spacer" />
              <div className="legend">
                <span>
                  <i className="line-key" style={{ background: "var(--series-1)" }} />
                  Pressure change from shut-in
                </span>
                <span>
                  <i className="line-key" style={{ background: "var(--series-2)" }} />
                  Bourdet derivative
                </span>
              </div>
            </div>
            {loglogData ? (
              <Chart
                data={loglogData}
                series={loglogSeries}
                xKind="log"
                yLog
                height={narrow ? 300 : 460}
                formatX={fmtElapsed}
                formatY={fmtPsi}
                ariaLabel="Log-log plot of pressure change and its derivative against hours since shut-in"
                themeKey={themeKey}
              />
            ) : (
              <div className="empty">{noFalloffMessage}</div>
            )}
          </section>
        )}
      </div>

      {data && data.rows.length > 0 && <DataTable data={data} onDownload={downloadCsv} />}

      {setupOpen && (
        <SetupDialog
          current={test.shutIn}
          onClose={() => setSetupOpen(false)}
          onSave={async (startTime) => {
            await source.setShutIn(startTime);
            await new Promise((r) => setTimeout(r, 1000));
            await loadSettings();
          }}
        />
      )}
    </main>
  );
}
