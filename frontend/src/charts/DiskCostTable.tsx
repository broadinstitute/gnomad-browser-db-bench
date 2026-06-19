/**
 * Disk / RAM / ingest / $ table — the cost half of the "fastest AND cheapest"
 * question. Data comes from `arm_footprints` (Phase-4 ingest `df -h` + Phase-0
 * sizing). Rows flagged `is_estimate` are marked "(est.)" so a projected number
 * is never mistaken for a measured one.
 */
import styled from '../styled.ts';
import type { Footprint } from '../data/types.ts';
import { sortArms, fmtBytes, fmtUsd, fmtInt, fmtSecs, COLORS } from '../theme.ts';

const Table = styled.table`
  border-collapse: collapse;
  width: 100%;
  font-size: 12px;
  th,
  td {
    padding: 6px 10px;
    text-align: right;
    border-bottom: 1px solid ${COLORS.grid};
  }
  th:first-child,
  td:first-child {
    text-align: left;
    font-weight: 600;
  }
  thead th {
    border-bottom: 2px solid ${COLORS.axis};
    color: ${COLORS.subtle};
    font-weight: 600;
  }
  tbody tr:hover {
    background: ${COLORS.pageBg};
  }
`;

const Est = styled.span`
  color: ${COLORS.warn};
  font-size: 10px;
  margin-left: 4px;
`;

const Empty = styled.div`
  padding: 16px;
  color: ${COLORS.subtle};
  font-size: 12px;
  font-style: italic;
`;

export function DiskCostTable({ rows }: { rows: Footprint[] }) {
  if (rows.length === 0) {
    return (
      <Empty>
        No footprint rows yet — <code>arm_footprints</code> is populated by the Phase-4 ingest final
        pass (<code>df -h</code> per DB VM) and the Phase-0 sizing extrapolation. The table renders once
        that data lands in the results store.
      </Empty>
    );
  }
  const sorted = sortArms(rows);
  return (
    <Table>
      <thead>
        <tr>
          <th>arm</th>
          <th>disk</th>
          <th>RAM</th>
          <th>ingest</th>
          <th>variants</th>
          <th>cache blobs</th>
          <th>VM</th>
          <th>cost</th>
        </tr>
      </thead>
      <tbody>
        {sorted.map((f) => (
          <tr key={`${f.arm}-${f.scale}-${f.schemaWidth}`}>
            <td>
              {f.arm}
              {f.isEstimate ? <Est>(est.)</Est> : null}
            </td>
            <td>{fmtBytes(f.diskBytes)}</td>
            <td>{fmtBytes(f.ramBytes)}</td>
            <td>{fmtSecs(f.ingestSecs)}</td>
            <td>{fmtInt(f.nVariants)}</td>
            <td>{fmtInt(f.cacheBlobCount)}</td>
            <td style={{ textAlign: 'left' }}>{f.vmType ?? '—'}</td>
            <td>{fmtUsd(f.monthlyCostUsd)}</td>
          </tr>
        ))}
      </tbody>
    </Table>
  );
}
