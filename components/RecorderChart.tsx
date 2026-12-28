"use client";

export interface RecorderRun {
  label: string;
  /** Hours since shut-in, ascending. */
  dt: number[];
  /** Pressure drop since shut-in, psi. */
  drop: number[];
}

const C = 190;
const R_OUT = 150;
const R_IN = 34;

/**
 * A circular recorder chart: time runs clockwise from 12 o'clock, pressure
 * falls inward from the outer ring. One pen per year.
 */
export default function RecorderChart(props: { current: RecorderRun | null; past: RecorderRun; center: string }) {
  const { current, past } = props;
  const lastOf = (a: number[]) => (a.length ? a[a.length - 1] : 0);
  const spanH = Math.max(120, Math.ceil(Math.max(lastOf(past.dt), current ? lastOf(current.dt) : 0) / 24) * 24);
  const deepest = Math.max(...past.drop, ...(current ? current.drop : [0]));
  const ringStep = deepest > 2500 ? 1000 : 500;
  const maxDrop = Math.max(ringStep, Math.ceil(deepest / ringStep) * ringStep);

  const angle = (h: number) => (h / spanH) * 2 * Math.PI - Math.PI / 2;
  const radius = (drop: number) => R_OUT - (Math.max(0, Math.min(maxDrop, drop)) / maxDrop) * (R_OUT - R_IN);
  const point = (h: number, r: number): [number, number] => [C + r * Math.cos(angle(h)), C + r * Math.sin(angle(h))];
  const trace = (run: RecorderRun) =>
    run.dt.map((h, i) => point(h, radius(run.drop[i])).map((v) => v.toFixed(1)).join(",")).join(" ");

  const rings: number[] = [];
  for (let d = 0; d <= maxDrop; d += ringStep) rings.push(d);
  const spokes: number[] = [];
  for (let h = 0; h < spanH; h += 6) spokes.push(h);

  const pen = current && current.dt.length ? point(lastOf(current.dt), radius(lastOf(current.drop))) : point(0, R_OUT);
  const pivot: [number, number] = [C + R_OUT + 26, C - R_OUT - 18];

  return (
    <svg
      className="recorder"
      viewBox="0 0 380 380"
      role="img"
      aria-label={`Recorder chart of pressure drop since shut-in: ${current ? current.label + " against " : ""}${past.label}`}
    >
      <circle cx={C} cy={C} r={R_OUT + 24} className="rec-paper" />
      {spokes.map((h) => {
        const [x1, y1] = point(h, R_IN);
        const [x2, y2] = point(h, R_OUT);
        return <line key={h} x1={x1} y1={y1} x2={x2} y2={y2} className={h % 24 === 0 ? "rec-grid major" : "rec-grid"} />;
      })}
      {rings.map((d) => (
        <circle key={d} cx={C} cy={C} r={radius(d)} className={d === 0 ? "rec-grid major" : "rec-grid"} fill="none" />
      ))}
      {spokes
        .filter((h) => h % 24 === 0)
        .map((h) => {
          const [x, y] = point(h, R_OUT + 13);
          return (
            <text key={h} x={x} y={y} className="rec-label" textAnchor="middle" dominantBaseline="middle">
              {h}h
            </text>
          );
        })}
      {rings
        .filter((d) => d > 0 && radius(d) > R_IN + 12)
        .map((d) => {
          const [x, y] = point(spanH - 2.5, radius(d));
          return (
            <text key={d} x={x - 3} y={y} className="rec-label" textAnchor="end" dominantBaseline="middle">
              −{d.toLocaleString()}
            </text>
          );
        })}
      <polyline points={trace(past)} className="rec-trace past" />
      {current && current.dt.length > 1 && <polyline points={trace(current)} className="rec-trace current" />}
      <line x1={pivot[0]} y1={pivot[1]} x2={pen[0]} y2={pen[1]} className="rec-arm" />
      <circle cx={pivot[0]} cy={pivot[1]} r={6} className="rec-pivot" />
      <circle cx={pen[0]} cy={pen[1]} r={4.5} className="rec-pen" />
      <circle cx={C} cy={C} r={R_IN - 6} className="rec-hub" />
      <text x={C} y={C} className="rec-hub-text" textAnchor="middle" dominantBaseline="middle">
        {props.center}
      </text>
    </svg>
  );
}
