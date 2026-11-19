import React, { useState } from 'react';
import { downloadExcel } from './client.mjs';
export function ExportMenu({ client, projectId, document, locked, prepareChartExport, onArchive, onError }: any) {
    const [open, setOpen] = useState(false), [busy, setBusy] = useState(false);
    const exportData = async (scope: 'dataset' | 'chart' = 'dataset') => {
        setBusy(true); setOpen(false);
        try {
            const target = scope === 'chart' ? await prepareChartExport() : { datasetId: document.id, datasetVersion: document.datasetVersion };
            const artifact = await client.call('file.export', { projectId, ...target, scope }); await downloadExcel(artifact);
        }
        catch (e: any) { onError(e.message); } finally { setBusy(false); }
    };
    return <div className="analysis-export-menu">
        <button disabled={!document || busy || locked} aria-expanded={open} onClick={() => setOpen(!open)}>{busy ? '正在导出…' : '导出'}</button>
        {open && <div className="analysis-export-options"><button onClick={() => void exportData()}>导出 Excel 数据</button><button onClick={() => void exportData('chart')}>导出当前图表数据 Excel</button><button onClick={() => { setOpen(false); onArchive(); }}>导出分析档案 JSON</button><button onClick={() => setOpen(false)}>取消</button></div>}
    </div>;
}
