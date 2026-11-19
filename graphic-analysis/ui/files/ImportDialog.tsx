import React, { useEffect, useRef, useState } from 'react';
import { uploadExcel } from './client.mjs';
import { ExcelPreview } from '../tables/ExcelPreview';
import { readTablePreference, writeTablePreference } from '../../table-host/view.mjs';

export function ImportDialog({ file, projectId, client, beforeImport, onImported, onClose }: any) {
    const dialog = useRef<HTMLDialogElement>(null);
    const [fileId, setFileId] = useState(''), [preview, setPreview] = useState<any>(null);
    const [sheet, setSheet] = useState(''), [headerRow, setHeaderRow] = useState(1);
    const [columnTypes, setColumnTypes] = useState<any[]>([]), [missingFormula, setMissingFormula] = useState('error');
    const [name, setName] = useState(file.name.replace(/\.(xlsx|xls)$/i, ''));
    const [busy, setBusy] = useState(true), [saving, setSaving] = useState(false), [error, setError] = useState('');
    const [previewValid, setPreviewValid] = useState(false);
    const [useVTable, setUseVTable] = useState(() => readTablePreference('excel'));
    const [appearance, setAppearance] = useState(document.body.hasAttribute('data-ds-dark-theme') ? 'dark' : 'light');
    useEffect(() => { const observer = new MutationObserver(() => setAppearance(document.body.hasAttribute('data-ds-dark-theme') ? 'dark' : 'light')); observer.observe(document.body, { attributes: true, attributeFilter: ['data-ds-dark-theme'] }); return () => observer.disconnect(); }, []);
    const sequence = useRef(0), operation = useRef({ signature: '', id: '' });
    const options = { ...(sheet ? { sheet } : {}), headerRow, columnTypes, missingFormula };
    useEffect(() => {
        dialog.current?.showModal(); const abort = new AbortController();
        uploadExcel(projectId, file, abort.signal).then(value => { if (!abort.signal.aborted) setFileId(value.fileId); }).catch(e => { if (!abort.signal.aborted) { setError(e.message); setBusy(false); } });
        return () => { abort.abort(); sequence.current++; };
    }, []);
    useEffect(() => {
        if (!fileId) return;
        const id = ++sequence.current; setBusy(true); setError(''); setPreviewValid(false);
        client.call('file.preview', { projectId, fileId, options }).then((value: any) => {
            if (id !== sequence.current) return;
            setPreview(value);
            setPreviewValid(true);
            if (!sheet && value.selectedSheet) setSheet(value.selectedSheet);
        }).catch((e: any) => { if (id === sequence.current) setError(e.message); }).finally(() => { if (id === sequence.current) setBusy(false); });
        return () => { sequence.current++; };
    }, [fileId, sheet, headerRow, JSON.stringify(columnTypes), missingFormula]);
    const submit = async () => {
        setSaving(true); setError('');
        try {
            await beforeImport();
            const signature = JSON.stringify({ fileId, name, options });
            if (operation.current.signature !== signature) operation.current = { signature, id: crypto.randomUUID() };
            const result = await client.call('file.import', { projectId, fileId, name, options, operationId: operation.current.id });
            await onImported(result); onClose();
        } catch (e: any) { setError(e.message); } finally { setSaving(false); }
    };
    return <dialog ref={dialog} className="analysis-file-dialog" aria-labelledby="excel-import-title" onCancel={e => { e.preventDefault(); if (!saving) onClose(); }}>
        <div className="analysis-file-heading"><h2 id="excel-import-title">导入 Excel</h2><button aria-label="关闭导入" disabled={saving} onClick={onClose}>×</button></div>
        <p>{file.name} · 请选择需要分析的工作表，检查表头和数据类型。</p>
        <div className="analysis-file-options">
            <label>数据集名称<input value={name} disabled={saving} onChange={e => setName(e.target.value)} /></label>
            <label>工作表<select aria-label="工作表" value={sheet} disabled={saving || !preview} onChange={e => { setSheet(e.target.value); setColumnTypes([]); }}><option value="">请选择工作表</option>{preview?.sheets?.map((s: any) => <option key={s.name}>{s.name}</option>)}</select></label>
            <label>表头行<input aria-label="表头行" type="number" min="1" max="100001" value={headerRow} disabled={saving} onChange={e => { setHeaderRow(Number(e.target.value)); setColumnTypes([]); }} /></label>
            <label>公式缺少结果<select aria-label="公式缺少结果" value={missingFormula} disabled={saving} onChange={e => setMissingFormula(e.target.value)}><option value="error">阻止导入（默认）</option><option value="blank">明确作为空值导入</option></select></label>
        </div>
        {error && <p role="alert" className="analysis-file-error">{error}</p>}
        {busy && <p role="status">正在读取工作表…</p>}
        {!busy && preview?.requiresSheet && <p>此文件包含多个工作表，请选择其中一个。</p>}
        {!busy && preview?.columns?.length > 0 && <>
            <p>{preview.rowCount} 行 · {preview.columns.length} 列 · 以下最多预览 20 行</p>
            <label className="analysis-preview-renderer">预览显示 <select aria-label="Excel 预览显示" value={useVTable ? 'vtable' : 'native'} onChange={e => { const enabled = e.target.value === 'vtable'; writeTablePreference('excel', enabled); setUseVTable(enabled); }}><option value="vtable">VTable</option><option value="native">原生表格</option></select></label>
            {useVTable ? <ExcelPreview preview={preview} columnTypes={columnTypes} setColumnTypes={setColumnTypes} disabled={saving || busy} appearance={appearance} /> :
            <div className="analysis-file-preview"><table><thead><tr>{preview.columns.map((c: any) => <th key={c.column}>{c.name}<select aria-label={`${c.name}类型`} value={columnTypes.find(t => t.column === c.column)?.type ?? c.type} disabled={saving} onChange={e => setColumnTypes([...columnTypes.filter(t => t.column !== c.column), { column: c.column, type: e.target.value }])}>{[['text','文本'],['number','数值'],['date','日期'],['boolean','布尔']].map(([value,label]) => <option key={value} value={value}>{label}</option>)}</select></th>)}</tr></thead><tbody>{preview.rows.map((r: any, i: number) => <tr key={i}>{preview.columns.map((c: any) => <td key={c.column}>{r[c.name] === null ? '—' : String(r[c.name])}</td>)}</tr>)}</tbody></table></div>}
        </>}
        {preview?.warnings?.map((warning: string, i: number) => <p className="analysis-file-warning" key={i}>{warning}</p>)}
        <div className="analysis-file-actions"><button disabled={saving} onClick={onClose}>取消</button><button disabled={busy || saving || !previewValid || !preview?.canImport || !name.trim()} onClick={() => void submit()}>{saving ? '正在导入…' : '确认导入'}</button></div>
    </dialog>;
}
