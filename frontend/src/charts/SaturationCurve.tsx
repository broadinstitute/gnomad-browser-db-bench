/**
 * Concurrency-saturation curves: p95 latency vs offered concurrency, one line
 * per arm. Both axes are log (concurrency sweeps 1→250; latency spans orders of
 * magnitude) so the knee where an arm saturates is visible rather than crushed
 * into the corner. Points where the run logged errors are ringed in red so a
 * "fast" line that is actually shedding load can't masquerade as a win.
 */
import { scaleLog } from '@visx/scale';
import { AxisBottom, AxisLeft } from '@visx/axis';
import { Group } from '@visx/group';
import { LinePath } from '@visx/shape';
import type { SaturationCurve as Curve } from '../data/selectors.ts';
import { armColor, COLORS, fmtMs } from '../theme.ts';
import { MARGIN, LABEL_OFFSET, niceLogDomain, shortArm } from './chartUtils.ts';
import { EmptyChart } from './EmptyChart.tsx';

export interface SaturationCurveProps {
  curves: Curve[];
  width?: number;
  height?: number;
  title?: string;
  /** 'p95' (default) or 'throughput' on the y-axis. */
  metric?: 'p95' | 'throughput';
}

export function SaturationCurveChart({
  curves,
  width = 680,
  height = 380,
  title,
  metric = 'p95',
}: SaturationCurveProps) {
  const innerW = width - MARGIN.left - MARGIN.right;
  const innerH = height - MARGIN.top - MARGIN.bottom;

  const yOf = (p: { p95Ms: number | null; throughputRps: number | null }): number | null =>
    metric === 'p95' ? p.p95Ms : p.throughputRps;

  const xVals = curves.flatMap((c) => c.points.map((p) => p.targetConcurrency));
  const yVals = curves.flatMap((c) => c.points.map(yOf).filter((v): v is number => v != null));
  if (yVals.length === 0) return <EmptyChart width={width} height={height} title={title} />;
  const x = scaleLog<number>({ domain: niceLogDomain(xVals, 1.2), range: [0, innerW] });
  const y = scaleLog<number>({ domain: niceLogDomain(yVals), range: [innerH, 0] });

  return (
    <svg width={width} height={height} role="img" aria-label={title ?? 'saturation curves'}>
      {title ? (
        <text x={MARGIN.left} y={16} fontSize={13} fontWeight={600} fill={COLORS.ink}>
          {title}
        </text>
      ) : null}
      <Group left={MARGIN.left} top={MARGIN.top}>
        <AxisLeft
          scale={y}
          numTicks={4}
          tickFormat={(v) => (metric === 'p95' ? fmtMs(Number(v)) : `${Math.round(Number(v))}/s`)}
          stroke={COLORS.axis}
          tickStroke={COLORS.axis}
          tickLabelProps={() => ({ fontSize: 10, fill: COLORS.subtle, dx: -4, dy: 3, textAnchor: 'end' })}
          label={metric === 'p95' ? 'p95 latency (log)' : 'throughput (log)'}
          labelOffset={LABEL_OFFSET}
          labelProps={{ fontSize: 11, fill: COLORS.subtle }}
        />
        <AxisBottom
          top={innerH}
          scale={x}
          numTicks={4}
          tickFormat={(v) => `${Number(v)}`}
          stroke={COLORS.axis}
          tickStroke={COLORS.axis}
          tickLabelProps={() => ({ fontSize: 10, fill: COLORS.ink, textAnchor: 'middle', dy: 2 })}
          label="offered concurrency (log)"
          labelProps={{ fontSize: 11, fill: COLORS.subtle, dy: 12 }}
        />
        {curves.map((c) => {
          const color = armColor(c.arm);
          const pts = c.points
            .map((p) => ({ ...p, yv: yOf(p) }))
            .filter((p): p is typeof p & { yv: number } => p.yv != null && p.yv > 0);
          return (
            <Group key={c.arm}>
              <LinePath
                data={pts}
                x={(p) => x(p.targetConcurrency)}
                y={(p) => y(p.yv)}
                stroke={color}
                strokeWidth={1.75}
              />
              {pts.map((p, i) => (
                <circle
                  key={i}
                  cx={x(p.targetConcurrency)}
                  cy={y(p.yv)}
                  r={3}
                  fill={color}
                  stroke={p.nErrors > 0 ? COLORS.bad : '#fff'}
                  strokeWidth={p.nErrors > 0 ? 2 : 0.75}
                />
              ))}
              {pts.length > 0 ? (
                <text
                  x={x(pts[pts.length - 1].targetConcurrency) + 4}
                  y={y(pts[pts.length - 1].yv)}
                  fontSize={9}
                  fill={color}
                  dy={3}
                >
                  {shortArm(c.arm)}
                </text>
              ) : null}
            </Group>
          );
        })}
      </Group>
    </svg>
  );
}
