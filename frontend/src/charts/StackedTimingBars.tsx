/**
 * "Where does the time go" — stacked bars decomposing each arm's median wall
 * latency into datastore query (db), JSON deserialize, and the remaining
 * API-route/network time. Isolating db vs deserialize is the whole point of the
 * split-timing methodology (Rust's fast serde must not mask real DB latency).
 * Linear y-axis: these are additive parts of one total, so a linear scale reads
 * honestly (segments literally sum to the bar height = p50 wall).
 */
import { scaleBand, scaleLinear } from '@visx/scale';
import { AxisBottom, AxisLeft } from '@visx/axis';
import { Group } from '@visx/group';
import type { TimingSegments } from '../data/selectors.ts';
import { COLORS, SEGMENT_COLORS, fmtMs } from '../theme.ts';
import { MARGIN, LABEL_OFFSET, niceLinearDomain, shortArm } from './chartUtils.ts';
import { EmptyChart } from './EmptyChart.tsx';

export interface StackedTimingBarsProps {
  rows: TimingSegments[];
  width?: number;
  height?: number;
  title?: string;
  /**
   * When false, the route+network remainder is dropped so the bars (and the
   * y-axis) show only server-side compute (db + deserialize) — the ~6.5 s
   * payload/transfer floor no longer dwarfs the real datastore cost.
   */
  includeRemainder?: boolean;
}

export function StackedTimingBars({
  rows,
  width = 640,
  height = 360,
  title,
  includeRemainder = true,
}: StackedTimingBarsProps) {
  const innerW = width - MARGIN.left - MARGIN.right;
  const innerH = height - MARGIN.top - MARGIN.bottom;

  if (rows.length === 0) return <EmptyChart width={width} height={height} title={title} />;

  // total a bar sums to: wall (all 3 segments) or server-only (db + deserialize)
  const totalOf = (r: { db: number; deserialize: number; total: number }) =>
    includeRemainder ? r.total : r.db + r.deserialize;

  const labels = rows.map((r) => shortArm(r.arm));
  const x = scaleBand<string>({ domain: labels, range: [0, innerW], padding: 0.3 });
  const y = scaleLinear<number>({
    domain: niceLinearDomain(rows.map(totalOf)),
    range: [innerH, 0],
  });
  const bw = Math.min(x.bandwidth(), 56);

  return (
    <svg width={width} height={height} role="img" aria-label={title ?? 'timing breakdown'}>
      {title ? (
        <text x={MARGIN.left} y={16} fontSize={13} fontWeight={600} fill={COLORS.ink}>
          {title}
        </text>
      ) : null}
      <Group left={MARGIN.left} top={MARGIN.top}>
        <AxisLeft
          scale={y}
          numTicks={5}
          tickFormat={(v) => fmtMs(Number(v))}
          stroke={COLORS.axis}
          tickStroke={COLORS.axis}
          tickLabelProps={() => ({ fontSize: 10, fill: COLORS.subtle, dx: -4, dy: 3, textAnchor: 'end' })}
          label="median latency"
          labelOffset={LABEL_OFFSET}
          labelProps={{ fontSize: 11, fill: COLORS.subtle }}
        />
        {rows.map((r) => {
          const label = shortArm(r.arm);
          const left = (x(label) ?? 0) + (x.bandwidth() - bw) / 2;
          const segs: Array<{ v: number; c: string }> = [
            { v: r.db, c: SEGMENT_COLORS.db },
            { v: r.deserialize, c: SEGMENT_COLORS.deserialize },
            ...(includeRemainder ? [{ v: r.remainder, c: SEGMENT_COLORS.remainder }] : []),
          ];
          let acc = 0;
          return (
            <Group key={r.runId}>
              {segs.map((s, si) => {
                const y0 = y(acc);
                const y1 = y(acc + s.v);
                acc += s.v;
                return (
                  <rect
                    key={si}
                    x={left}
                    y={Math.min(y0, y1)}
                    width={bw}
                    height={Math.max(0, Math.abs(y1 - y0))}
                    fill={s.c}
                  />
                );
              })}
              <text x={left + bw / 2} y={y(totalOf(r)) - 4} fontSize={9} fill={COLORS.ink} textAnchor="middle">
                {fmtMs(totalOf(r))}
              </text>
            </Group>
          );
        })}
        <AxisBottom
          top={innerH}
          scale={x}
          stroke={COLORS.axis}
          tickStroke={COLORS.axis}
          tickLabelProps={() => ({ fontSize: 10, fill: COLORS.ink, textAnchor: 'middle', dy: 2 })}
        />
      </Group>
    </svg>
  );
}
