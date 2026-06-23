/**
 * Latency-distribution box plot (vertical, log y-axis).
 *
 * Truthful encoding (the HUMAN GATE cares about this):
 *   - box   = p25 … p75 (interquartile range)
 *   - line  = p50 (median) — never a mean
 *   - whisker low/high = min … p95
 *   - tail dot = p99 (so a fat tail can't hide behind a short whisker)
 *   - n is printed under each arm
 * The y-axis is LOG because datastore latencies span orders of magnitude; a
 * linear axis would visually flatten a 10× difference. The axis is labeled
 * "log" and shows real tick values so the scale is never silently misleading.
 */
import { scaleBand, scaleLog } from '@visx/scale';
import { AxisBottom, AxisLeft } from '@visx/axis';
import { Group } from '@visx/group';
import type { ArmBox } from '../data/selectors.ts';
import { armColor, COLORS, fmtMs } from '../theme.ts';
import { MARGIN, LABEL_OFFSET, niceLogDomain, shortArm } from './chartUtils.ts';
import { EmptyChart } from './EmptyChart.tsx';

export interface BoxPlotProps {
  boxes: ArmBox[];
  width?: number;
  height?: number;
  title?: string;
  /** Override each band's label (default: short arm name). */
  labelOf?: (b: ArmBox) => string;
}

export function BoxPlot({ boxes, width = 640, height = 360, title, labelOf }: BoxPlotProps) {
  const innerW = width - MARGIN.left - MARGIN.right;
  const innerH = height - MARGIN.top - MARGIN.bottom;

  if (boxes.length === 0) return <EmptyChart width={width} height={height} title={title} />;

  const labels = boxes.map((b, i) => labelOf?.(b) ?? `${shortArm(b.arm)}#${i}`);
  const x = scaleBand<string>({
    domain: labels,
    range: [0, innerW],
    padding: 0.35,
  });
  const allVals = boxes.flatMap((b) => [b.box.min, b.box.p99, b.box.max]);
  const y = scaleLog<number>({
    domain: niceLogDomain(allVals),
    range: [innerH, 0],
  });

  const bw = Math.min(x.bandwidth(), 48);

  return (
    <svg width={width} height={height} role="img" aria-label={title ?? 'latency distribution'}>
      {title ? (
        <text x={MARGIN.left} y={16} fontSize={13} fontWeight={600} fill={COLORS.ink}>
          {title}
        </text>
      ) : null}
      <Group left={MARGIN.left} top={MARGIN.top}>
        <AxisLeft
          scale={y}
          numTicks={4}
          tickFormat={(v) => fmtMs(Number(v))}
          stroke={COLORS.axis}
          tickStroke={COLORS.axis}
          tickLabelProps={() => ({ fontSize: 10, fill: COLORS.subtle, dx: -4, dy: 3, textAnchor: 'end' })}
          label="latency (log)"
          labelOffset={LABEL_OFFSET}
          labelProps={{ fontSize: 11, fill: COLORS.subtle }}
        />
        {boxes.map((b, i) => {
          const label = labels[i];
          const cx = (x(label) ?? 0) + x.bandwidth() / 2;
          const left = cx - bw / 2;
          const color = armColor(b.arm);
          const yP25 = y(Math.max(b.box.p25, 0.01));
          const yP75 = y(Math.max(b.box.p75, 0.01));
          const yP50 = y(Math.max(b.box.p50, 0.01));
          const yMin = y(Math.max(b.box.min, 0.01));
          const yP95 = y(Math.max(b.box.p95, 0.01));
          const yP99 = y(Math.max(b.box.p99, 0.01));
          return (
            <Group key={b.runId + b.queryType + i}>
              {/* whisker line min..p95 */}
              <line x1={cx} x2={cx} y1={yMin} y2={yP95} stroke={color} strokeWidth={1} />
              <line x1={cx - 5} x2={cx + 5} y1={yMin} y2={yMin} stroke={color} strokeWidth={1} />
              <line x1={cx - 5} x2={cx + 5} y1={yP95} y2={yP95} stroke={color} strokeWidth={1} />
              {/* IQR box */}
              <rect
                x={left}
                y={Math.min(yP25, yP75)}
                width={bw}
                height={Math.max(1, Math.abs(yP75 - yP25))}
                fill={color}
                fillOpacity={0.25}
                stroke={color}
                strokeWidth={1.25}
              />
              {/* median */}
              <line x1={left} x2={left + bw} y1={yP50} y2={yP50} stroke={color} strokeWidth={2.5} />
              {/* p99 tail dot */}
              <circle cx={cx} cy={yP99} r={2.5} fill={color} stroke="#fff" strokeWidth={0.75} />
              {/* n */}
              <text x={cx} y={innerH + 30} fontSize={9} fill={COLORS.subtle} textAnchor="middle">
                n={b.box.n}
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
