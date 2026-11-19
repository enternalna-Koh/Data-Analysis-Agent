import React, { useMemo } from 'react';
import { createTableView } from '../../table-host/view.mjs';
import type { DataTableSurfaceProps } from '../../../graphic-walker/packages/graphic-walker/src/integration/data-table-renderer';
const TableView = createTableView(React);

/** GW owns queries, filters, paging, statistics and formatting; this adapter owns presentation. */
export function GwDataTable({ columns, rows, offset, loading, renderFieldControls, formatValue, appearance, showRowNumbers = true }: DataTableSurfaceProps & { appearance: 'light' | 'dark'; showRowNumbers?: boolean }) {
    const snapshot = useMemo(() => ({
        label: 'GW 数据表',
        columns: columns.map(c => ({ key: c.key, label: c.path?.join(' / ') ?? c.label, width: 190, align: c.numeric ? 'right' : 'left', format: (_: unknown, row: any) => formatValue(c.key, row) })),
        rows, offset, loading, theme: appearance, scopeLabel: '当前页', textAlign: 'left', showRowNumbers,
    }), [columns, rows, offset, loading, formatValue, appearance, showRowNumbers]);
    return <div data-testid="gw-table-surface" style={{ minHeight: 0, flex: 1, overflow: 'auto' }}>
        <details open style={{ borderBottom: '1px solid #8883' }}>
            <summary style={{ padding: '6px 12px', cursor: 'pointer', fontSize: 12 }}>字段、筛选与统计</summary>
            <div style={{ display: 'flex', overflowX: 'auto', gap: 12, padding: '6px 12px 12px' }}>
                {columns.map(c => <div key={c.key} className="group/th" style={{ width: 200, minWidth: 200, padding: 8, border: '1px solid #8883', borderRadius: 6 }}>
                    {c.path && c.path.length > 1 && <div style={{ fontSize: 11, opacity: .6 }}>{c.path.slice(0, -1).join(' / ')}</div>}
                    {renderFieldControls(c.key)}
                </div>)}
            </div>
        </details>
        <TableView snapshot={snapshot} height={Math.min(430, Math.max(185, rows.length * 36 + 90))} testId="gw-data-table" />
    </div>;
}
