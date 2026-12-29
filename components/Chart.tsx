"use client";

import { useEffect, useRef } from "react";
import uPlot from "uplot";
import "uplot/dist/uPlot.min.css";

export interface ChartSeries {
  label: string;
  /** Name of a CSS custom property holding the series color, e.g. "--series-1". */
  colorVar: string;
  /** Light wash of the series color under the line. */
  fill?: boolean;
  /** Dashed line, for a fitted or reference line rather than readings. */
  dash?: boolean;
}

export interface ChartMarker {
  x: number;
  label: string;
}

/** A shaded stretch of the x axis. */
export interface ChartBand {
  from: number;
  to: number;
  label: string;
  /** Dashed edges, for a stretch that is not settled yet. */
  dashed?: boolean;
  /** Where the label sits, to keep it clear of the curves. Top by default. */
  labelAt?: "top" | "bottom";
}

interface Props {
  /** [x, ...series], x strictly ascending. */
  data: uPlot.AlignedData;
  series: ChartSeries[];
  xKind: "time" | "log" | "linear";
  /** Join the line across missing values (for series sampled at different x). */
  spanGaps?: boolean;
  yLog?: boolean;
  height: number;
  /** Charts sharing a key share a crosshair. */
  syncKey?: string;
  /** Small panel: the hover readout sits in the panel header instead of floating over the plot. */
  compact?: boolean;
  /** Dashed vertical reference lines. */
  markers?: ChartMarker[];
  /** Shaded x ranges, drawn under the lines. */
  bands?: ChartBand[];
  /** Controlled x zoom. null = show everything. Leave undefined for an uncontrolled chart. */
  xRange?: [number, number] | null;
  onXRange?: (range: [number, number] | null) => void;
  formatX: (x: number) => string;
  formatY: (y: number) => string;
  ariaLabel: string;
  /** Changes when the color scheme does, so the canvas is rebuilt with the new inks. */
  themeKey: string;
}

export default function Chart(props: Props) {
  const { data, series, xKind, spanGaps, yLog, height, syncKey, compact, markers, bands, xRange, themeKey, ariaLabel } = props;
  const hostRef = useRef<HTMLDivElement>(null);
  const plotRef = useRef<uPlot | null>(null);
  const latest = useRef(props);
  latest.current = props;

  const seriesKey = series.map((s) => `${s.label}|${s.colorVar}|${s.fill ? 1 : 0}|${s.dash ? 1 : 0}`).join(",");

  useEffect(() => {
    const host = hostRef.current!;
    const css = getComputedStyle(host);
    const ink = (name: string) => css.getPropertyValue(name).trim();
    const secondary = ink("--text-secondary");
    const surface = ink("--surface");
    const colors = latest.current.series.map((s) => ink(s.colorVar));
    const fontFamily = css.fontFamily;
    const narrow = host.clientWidth < 520;
    const axis: uPlot.Axis = {
      stroke: secondary,
      font: `${narrow ? 11 : 12}px ${fontFamily}`,
      grid: { stroke: ink("--grid"), width: 1 },
      ticks: { stroke: ink("--grid"), width: 1, size: 4 },
    };

    const tip = document.createElement("div");
    tip.className = compact ? "chart-tip inline" : "chart-tip";
    tip.hidden = true;
    host.appendChild(tip);

    const showTip = (u: uPlot) => {
      const { left, idx } = u.cursor;
      if (idx == null || left == null || left < 0) {
        tip.hidden = true;
        return;
      }
      const p = latest.current;
      tip.replaceChildren();
      const head = document.createElement("div");
      head.className = "chart-tip-x";
      head.textContent = p.formatX(u.data[0][idx]);
      tip.appendChild(head);
      let rows = 0;
      p.series.forEach((s, i) => {
        const v = u.data[i + 1]?.[idx];
        if (v == null) return;
        const row = document.createElement("div");
        row.className = "chart-tip-row";
        const key = document.createElement("span");
        key.className = "line-key";
        key.style.background = colors[i];
        const value = document.createElement("strong");
        value.textContent = p.formatY(v);
        const name = document.createElement("span");
        name.textContent = s.label;
        row.append(key, value, name);
        tip.appendChild(row);
        rows++;
      });
      if (rows === 0) {
        tip.hidden = true;
        return;
      }
      tip.hidden = false;
      if (compact) return;
      const x = u.over.offsetLeft + left;
      const flip = x + tip.offsetWidth + 16 > host.clientWidth;
      const wanted = flip ? x - tip.offsetWidth - 12 : x + 12;
      // never let the readout leave the chart, which matters most on a phone
      const tipLeft = Math.max(4, Math.min(wanted, host.clientWidth - tip.offsetWidth - 4));
      tip.style.left = `${tipLeft}px`;
      tip.style.top = `${u.over.offsetTop + 8}px`;
    };

    const drawMarkers = (u: uPlot) => {
      const list = latest.current.markers ?? [];
      const { min, max } = u.scales.x;
      if (min == null || max == null) return;
      const pr = devicePixelRatio || 1;
      const ctx = u.ctx;
      list.forEach((m) => {
        if (m.x < min || m.x > max) return;
        const x = Math.round(u.valToPos(m.x, "x", true));
        ctx.save();
        ctx.strokeStyle = secondary;
        ctx.fillStyle = secondary;
        ctx.lineWidth = 1.5 * pr;
        ctx.setLineDash([6 * pr, 4 * pr]);
        ctx.beginPath();
        ctx.moveTo(x, u.bbox.top);
        ctx.lineTo(x, u.bbox.top + u.bbox.height);
        ctx.stroke();
        ctx.font = `${12 * pr}px ${fontFamily}`;
        ctx.textBaseline = "top";
        const nearRight = x + ctx.measureText(m.label).width + 12 * pr > u.bbox.left + u.bbox.width;
        ctx.textAlign = nearRight ? "right" : "left";
        ctx.fillText(m.label, x + (nearRight ? -6 : 6) * pr, u.bbox.top + 4 * pr);
        ctx.restore();
      });
    };

    const bandFill = ink("--band");
    const bandEdge = ink("--brass-dark");
    const drawBands = (u: uPlot) => {
      const list = latest.current.bands ?? [];
      const { min, max } = u.scales.x;
      if (min == null || max == null) return;
      const pr = devicePixelRatio || 1;
      const ctx = u.ctx;
      const top = u.bbox.top;
      const bottom = u.bbox.top + u.bbox.height;
      list.forEach((b) => {
        const from = Math.max(b.from, min);
        const to = Math.min(b.to, max);
        if (!(to > from)) return;
        const x0 = Math.round(u.valToPos(from, "x", true));
        const x1 = Math.round(u.valToPos(to, "x", true));
        ctx.save();
        ctx.fillStyle = bandFill;
        ctx.fillRect(x0, top, x1 - x0, bottom - top);
        ctx.strokeStyle = bandEdge;
        ctx.lineWidth = 1.5 * pr;
        if (b.dashed) ctx.setLineDash([5 * pr, 4 * pr]);
        ctx.beginPath();
        ctx.moveTo(x0, top);
        ctx.lineTo(x0, bottom);
        ctx.moveTo(x1, top);
        ctx.lineTo(x1, bottom);
        ctx.stroke();
        ctx.fillStyle = secondary;
        ctx.font = `600 ${12 * pr}px ${fontFamily}`;
        const width = ctx.measureText(b.label).width;
        // inside the band when it fits, otherwise hanging off its left edge
        const inside = x1 - x0 >= width + 12 * pr;
        const roomLeft = x0 - u.bbox.left >= width + 12 * pr;
        ctx.textAlign = inside || !roomLeft ? "left" : "right";
        ctx.textBaseline = b.labelAt === "bottom" ? "bottom" : "top";
        const tx = inside || !roomLeft ? x0 + 6 * pr : x0 - 6 * pr;
        ctx.fillText(b.label, tx, b.labelAt === "bottom" ? bottom - 6 * pr : top + 6 * pr);
        ctx.restore();
      });
    };

    const opts: uPlot.Options = {
      width: host.clientWidth || 600,
      height,
      legend: { show: false },
      cursor: {
        y: false,
        drag: { x: true, y: false },
        sync: syncKey ? { key: syncKey } : undefined,
        points: {
          size: 10,
          width: 2,
          stroke: () => surface,
          fill: (_u: uPlot, si: number) => colors[si - 1],
        },
      },
      scales: {
        x: { time: xKind === "time", distr: xKind === "log" ? 3 : 1 },
        y: { distr: yLog ? 3 : 1 },
      },
      axes: [axis, { ...axis, size: narrow ? 46 : 64 }],
      series: [
        {},
        ...latest.current.series.map((s, i) => ({
          label: s.label,
          stroke: colors[i],
          width: 2,
          fill: s.fill ? `${colors[i]}1f` : undefined,
          dash: s.dash ? [8, 6] : undefined,
          spanGaps: !!spanGaps,
          points: { show: false },
        })),
      ],
      hooks: {
        setCursor: [showTip],
        drawAxes: [drawBands],
        draw: [drawMarkers],
        setScale: [
          (u, key) => {
            if (key !== "x") return;
            const cb = latest.current.onXRange;
            const xs = u.data[0];
            const { min, max } = u.scales.x;
            if (!cb || xs.length < 2 || min == null || max == null) return;
            const all = min <= xs[0] && max >= xs[xs.length - 1];
            cb(all ? null : [min, max]);
          },
        ],
      },
    };

    const plot = new uPlot(opts, latest.current.data, host);
    plotRef.current = plot;

    const resize = new ResizeObserver(() => {
      if (host.clientWidth > 0) plot.setSize({ width: host.clientWidth, height });
    });
    resize.observe(host);

    return () => {
      resize.disconnect();
      plot.destroy();
      tip.remove();
      plotRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [seriesKey, xKind, spanGaps, yLog, height, syncKey, compact, themeKey]);

  useEffect(() => {
    const plot = plotRef.current;
    if (plot && plot.data !== data) plot.setData(data);
  }, [data]);

  useEffect(() => {
    const plot = plotRef.current;
    if (!plot || xRange === undefined) return;
    const xs = plot.data[0];
    if (xs.length < 2) return;
    const [min, max] = xRange ?? [xs[0], xs[xs.length - 1]];
    if (plot.scales.x.min !== min || plot.scales.x.max !== max) plot.setScale("x", { min, max });
  }, [xRange, data, seriesKey, themeKey]);

  useEffect(() => {
    plotRef.current?.redraw(false);
  }, [markers, bands]);

  return <div ref={hostRef} className="chart" role="img" aria-label={ariaLabel} />;
}
