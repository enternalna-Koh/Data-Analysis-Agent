import React, { useMemo } from 'react';
import { createTableView } from '../../table-host/view.mjs';
const TableView = createTableView(React);

export function ExcelPreview({ preview, columnTypes, setColumnTypes, disabled, appearance }: any) {
    const snapshot = useMemo(() => ({
        label: 'Excel 导入预览', columns: preview.columns.map((c: any) => ({ key: c.name, label: c.name, width: 180, align: c.type === 'number' ? 'right' : 'left' })),
        rows: preview.rows, theme: appearance, scopeLabel: `前 ${preview.rows.length} 行，共 ${preview.rowCount} 行`,
    }), [preview, appearance]);
    return <>
        <details className="analysis-column-types" open>
            <summary>字段类型</summary>
            <div className="analysis-column-type-list">{preview.columns.map((c: any) => <label key={c.column}>
                <span title={c.name}>{c.name}</span>
                <select aria-label={`${c.name}类型`} value={columnTypes.find((t: any) => t.column === c.column)?.type ?? c.type} disabled={disabled}
                    onChange={e => setColumnTypes([...columnTypes.filter((t: any) => t.column !== c.column), { column: c.column, type: e.target.value }])}>
                    {[['text','文本'],['number','数值'],['date','日期'],['boolean','布尔']].map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                </select>
            </label>)}</div>
        </details>
        <TableView snapshot={snapshot} height={`min(${Math.min(340, Math.max(160, preview.rows.length * 36 + 90))}px, 35vh)`} testId="excel-preview-table" />
    </>;
}
