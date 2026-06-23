/**
 * Makes a fixed-size visx chart fill its container's width so it never causes
 * horizontal scrolling and spreads the x-axis bands across the full panel.
 *
 * The chart components take an explicit `width` and recompute their scales from
 * it, so we just measure the container (ResizeObserver, with a synchronous first
 * measure before paint to avoid a flash) and hand the width to a render prop.
 * SSR-safe: with no DOM (`scripts/selftest.ts` renders server-side) it falls
 * back to `defaultWidth`, so a real <svg> is still produced.
 */
import { useLayoutEffect, useRef, useState } from 'react';

export function ResponsiveChart({
  height: _height,
  minWidth = 320,
  defaultWidth = 900,
  render,
}: {
  /** kept for call-site readability; the chart owns its own height */
  height?: number;
  minWidth?: number;
  defaultWidth?: number;
  render: (width: number) => React.ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState<number>(defaultWidth);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => {
      const w = el.clientWidth;
      if (w > 0) setWidth(Math.max(minWidth, Math.floor(w)));
    };
    measure(); // synchronous first measure (pre-paint) → no width flash
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [minWidth]);

  return (
    <div ref={ref} style={{ width: '100%' }}>
      {render(width)}
    </div>
  );
}
