/**
 * "End-to-End Client Latency" — axis-2 (live prod / rust-stack) and axis-3
 * (browser-direct, client-wasm) charted TOGETHER, deliberately apart from the
 * axis-1 in-zone DB figures. Axis-3 is only comparable to a full client
 * round-trip, never to a warm in-zone DB query, so mixing it with axis-1 would
 * be the apples-to-oranges trap DESIGN warns about.
 *
 * For client-wasm arms the hot bar is network-RTT + wasm-decode (the per-query
 * cost). The one-time WASM module init is drawn as a SEPARATE greyed bar tagged
 * "init 1×" — never stacked into the hot bar — making "$0 server compute paid in
 * round-trips + a one-time init" explicit. RTT count is annotated.
 */
import { scaleBand, scaleLinear } from '@visx/scale';
import { AxisBottom, AxisLeft } from '@visx/axis';
import { Group } from '@visx/group';
import type { EndToEndBar } from '../data/selectors.ts';
import { COLORS, SEGMENT_COLORS, fmtMs } from '../theme.ts';
import { MARGIN, LABEL_OFFSET, niceLinearDomain, shortArm } from './chartUtils.ts';
import { EmptyChart } from './EmptyChart.tsx';

export interface EndToEndBarsProps {
  bars: EndToEndBar[];
  width?: number;
  height?: number;
  title?: string;
}

export function EndToEndBars({ bars, width = 680, height = 380, title }: EndToEndBarsProps) {
  const innerW = width - MARGIN.left - MARGIN.right;
  const innerH = height - MARGIN.top - MARGIN.bottom;

  if (bars.length === 0)
    return <EmptyChart width={width} height={height} title={title} label="No axis-2 / axis-3 runs yet." />;

  const labels = bars.map((b) => `${shortArm(b.arm)}·${b.queryType}`);
  const x = scaleBand<string>({ domain: labels, range: [0, innerW], padding: 0.3 });
  const y = scaleLinear<number>({
    domain: niceLinearDomain(bars.map((b) => Math.max(b.hotMs, b.wasmInitMs ?? 0))),
    range: [innerH, 0],
  });
  const band = x.bandwidth();
  const hotW = Math.min(band * 0.55, 34);
  const initW = Math.min(band * 0.3, 18);

  return (
    <svg width={width} height={height} role="img" aria-label={title ?? 'end-to-end client latency'}>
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
          label="per-query latency"
          labelOffset={LABEL_OFFSET}
          labelProps={{ fontSize: 11, fill: COLORS.subtle }}
        />
        {bars.map((b, i) => {
          const label = labels[i];
          const x0 = x(label) ?? 0;
          const isWasm = b.tier === 'client-wasm';
          const hotLeft = x0 + 2;
          // client-wasm hot bar = network + decode (stacked); axis-2 = single p50.
          const segs: Array<{ v: number; c: string }> = isWasm
            ? [
                { v: b.networkRttMs ?? 0, c: SEGMENT_COLORS.networkRtt },
                { v: b.wasmDecodeMs ?? 0, c: SEGMENT_COLORS.wasmDecode },
              ]
            : [{ v: b.hotMs, c: SEGMENT_COLORS.db }];
          let acc = 0;
          return (
            <Group key={b.runId + b.queryType + i}>
              {segs.map((s, si) => {
                const y0 = y(acc);
                const y1 = y(acc + s.v);
                acc += s.v;
                return (
                  <rect
                    key={si}
                    x={hotLeft}
                    y={Math.min(y0, y1)}
                    width={hotW}
                    height={Math.max(0, Math.abs(y1 - y0))}
                    fill={s.c}
                  />
                );
              })}
              <text x={hotLeft + hotW / 2} y={y(b.hotMs) - 4} fontSize={9} fill={COLORS.ink} textAnchor="middle">
                {fmtMs(b.hotMs)}
              </text>
              {b.rttCount != null ? (
                <text x={hotLeft + hotW / 2} y={innerH + 22} fontSize={8} fill={COLORS.subtle} textAnchor="middle">
                  {b.rttCount} RTT
                </text>
              ) : null}
              {/* one-time WASM init — separate greyed bar, never summed in */}
              {b.wasmInitMs != null && b.wasmInitMs > 0 ? (
                <Group>
                  <rect
                    x={hotLeft + hotW + 3}
                    y={y(b.wasmInitMs)}
                    width={initW}
                    height={innerH - y(b.wasmInitMs)}
                    fill={SEGMENT_COLORS.wasmInit}
                    stroke={COLORS.axis}
                    strokeDasharray="2 2"
                    strokeWidth={0.75}
                  />
                  <text
                    x={hotLeft + hotW + 3 + initW / 2}
                    y={y(b.wasmInitMs) - 4}
                    fontSize={8}
                    fill={COLORS.subtle}
                    textAnchor="middle"
                  >
                    init 1×
                  </text>
                </Group>
              ) : null}
            </Group>
          );
        })}
        <AxisBottom
          top={innerH}
          scale={x}
          stroke={COLORS.axis}
          tickStroke={COLORS.axis}
          tickLabelProps={() => ({ fontSize: 9, fill: COLORS.ink, textAnchor: 'middle', dy: 2 })}
        />
      </Group>
    </svg>
  );
}
