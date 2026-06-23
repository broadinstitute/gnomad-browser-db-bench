/**
 * Placeholder shown when a figure's cell has no rows yet (e.g. a partial sweep,
 * or axis-2/axis-3 not run). Keeps the panel a stable-sized, exportable <svg>
 * with a centered note instead of blank axes — and stops a degenerate empty
 * domain from ever reaching the scales.
 */
import { COLORS } from '../theme.ts';

export function EmptyChart({
  width = 640,
  height = 360,
  title,
  label = 'No data for this cell yet.',
}: {
  width?: number;
  height?: number;
  title?: string;
  label?: string;
}) {
  return (
    <svg width={width} height={height} role="img" aria-label={title ?? 'no data'}>
      {title ? (
        <text x={16} y={16} fontSize={13} fontWeight={600} fill={COLORS.ink}>
          {title}
        </text>
      ) : null}
      <text
        x={width / 2}
        y={height / 2}
        fontSize={12}
        fontStyle="italic"
        fill={COLORS.subtle}
        textAnchor="middle"
      >
        {label}
      </text>
    </svg>
  );
}
