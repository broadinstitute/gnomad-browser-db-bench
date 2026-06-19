/** Tiny inline swatch legend (HTML, not SVG) shared across figures. */
import styled from '../styled.ts';
import { COLORS } from '../theme.ts';

const Row = styled.div`
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
  font-size: 11px;
  color: ${COLORS.subtle};
  margin: 4px 0 8px;
`;
const Item = styled.span`
  display: inline-flex;
  align-items: center;
  gap: 5px;
`;
const Swatch = styled.span<{ $c: string; $dashed?: boolean }>`
  width: 12px;
  height: 12px;
  border-radius: 2px;
  background: ${(p) => p.$c};
  border: ${(p) => (p.$dashed ? `1px dashed ${COLORS.axis}` : 'none')};
`;

export function Legend({ items }: { items: Array<{ label: string; color: string; dashed?: boolean }> }) {
  return (
    <Row>
      {items.map((it) => (
        <Item key={it.label}>
          <Swatch $c={it.color} $dashed={it.dashed} />
          {it.label}
        </Item>
      ))}
    </Row>
  );
}
