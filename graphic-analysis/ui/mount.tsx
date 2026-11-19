import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { AnalysisEditor } from '../gw-adapter/integration/editor';
import { AnalysisClient, EditorSession } from '../gw-adapter/session.mjs';
import styles from './feature.css?inline';
import { ImportDialog } from './files/ImportDialog';
import { ExportMenu } from './files/ExportMenu';

function download(name: string, value: string) {
    const url = URL.createObjectURL(new Blob([value], { type: 'application/json;charset=utf-8' }));
    const link = document.createElement('a'); link.href = url; link.download = name; link.click();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
}

function Feature({ host, initialOptions, events, resolveContext, onReady, onStartupError }: any) {
    const client = useRef(new AnalysisClient(initialOptions.apiBase, events)).current;
    const [projects, setProjects] = useState<any[]>([]);
    const [projectId, setProjectId] = useState(initialOptions.projectId);
    const [datasets, setDatasets] = useState<any[]>([]);
    const [document, setDocument] = useState<any>(null);
    const [state, setState] = useState<any>({ renderStatus: 'loading' });
    const [error, setError] = useState('');
    const [excelFile, setExcelFile] = useState<File | null>(null);
    const [connection, setConnection] = useState('connecting');
    const [appearance, setAppearance] = useState<'light' | 'dark'>(globalThis.document.body.hasAttribute('data-ds-dark-theme') ? 'dark' : 'light');
    const sessionRef = useRef<any>(null);
    const editorBody = useRef<HTMLDivElement>(null);
    const fileInput = useRef<HTMLInputElement>(null);
    const destination = useRef<any>(initialOptions);
    const computation = useCallback(async (query: any) => (await client.call('query', { projectId, datasetId: document?.id, datasetVersion: document?.datasetVersion, query })).rows, [client, projectId, document?.id, document?.datasetVersion]);
    const editorCallbacks = useMemo(() => ({
        onReady: (bridge: any) => sessionRef.current.attach(bridge),
        onChange: (snapshot: any) => sessionRef.current.changed(snapshot),
        onRender: (status: string) => sessionRef.current.rendered(status),
        onPendingInput: (value: boolean) => sessionRef.current.pendingInput(value),
        onError: (e: any) => { sessionRef.current.rendered('error'); sessionRef.current.fail(e); },
        onMetaChange: (fid: string, patch: any) => { try { const fields = sessionRef.current.changeMeta(fid, patch); setDocument((doc: any) => ({ ...doc, fields })); } catch (e) { sessionRef.current.fail(e); } }
    }), []);
    const run = async (fn: () => any) => { try { setError(''); await fn(); } catch (error: any) { setError(`${error.code ? error.code + '：' : ''}${error.message}`); } };
    useEffect(() => client.subscribeStatus(setConnection), [client]);

    useEffect(() => {
        const observer = new MutationObserver(() => setAppearance(globalThis.document.body.hasAttribute('data-ds-dark-theme') ? 'dark' : 'light'));
        observer.observe(globalThis.document.body, { attributes: true, attributeFilter: ['data-ds-dark-theme'] });
        const open = (event: any) => {
            destination.current = event.detail;
            if (event.detail.projectId && event.detail.projectId !== projectId) {
                void run(async () => { await sessionRef.current?.flush(); setProjectId(event.detail.projectId); });
            } else if (event.detail.datasetId) void run(() => sessionRef.current?.choose(event.detail.datasetId, event.detail.chartId));
        };
        host.addEventListener('analysis-open', open);
        return () => { observer.disconnect(); host.removeEventListener('analysis-open', open); };
    }, [projectId]);

    useEffect(() => {
        let cancelled = false;
        let session: any;
        let unsubscribe = () => {};
        setDocument(null); setDatasets([]);
        const start = async () => {
            const list = await client.call('projects');
            if (cancelled) return;
            setProjects(list);
            const selected = projectId ?? list[0]?.id;
            if (!selected) throw new Error('没有可用的分析项目，请重新加载');
            if (!projectId) { setProjectId(selected); return; }
            const context = await resolveContext?.(list.find((p: any) => p.id === selected));
            if (cancelled) return;
            session = new EditorSession({
                client, projectId, sessionId: context?.sessionId,
                onState: (next: any) => { if (!cancelled) setState(next); },
                onDocument: (doc: any) => { if (!cancelled) setDocument(doc); },
                setLocked: (locked: boolean) => { if (editorBody.current) editorBody.current.inert = locked; }
            });
            sessionRef.current = session;
            await session.start();
            if (cancelled) { await session.close(); return; }
            const refreshList = async () => { const data = await client.call('datasets', { projectId }); if (!cancelled) setDatasets(data); return data; };
            const data = await refreshList();
            const preference = JSON.parse(localStorage.getItem(session.selectionKey()) || 'null');
            const requested = destination.current?.projectId === projectId ? destination.current : preference;
            const id = data.some((d: any) => d.id === requested?.datasetId) ? requested.datasetId : data[0]?.id;
            if (id) await session.choose(id, requested?.chartId);
            else session.activate();
            if (cancelled) { await session.close(); return; }
            unsubscribe = client.subscribe((event: any) => {
                if (event.type === 'projects') void client.call('projects').then(setProjects);
                if (event.type === 'changed' && event.projectId === projectId) void refreshList().catch((e: any) => setError(e.message));
            });
            if (!cancelled) onReady({
                requestImport: () => fileInput.current?.click(),
                bindSession: (sessionId: string) => sessionRef.current?.bindSession(sessionId),
                async prepareLeave() {
                    const current = sessionRef.current;
                    if (!current) return;
                    if (current.initializing) throw new Error('分析项目正在切换，请稍后返回首页');
                    if (current.state.locked) throw new Error('正在同步分析修改，请稍后返回首页');
                    if (current.state.pendingInput || current.bridge?.hasPendingInput()) throw new Error('请先确认或取消图表中正在编辑的对话框，再返回首页');
                    await current.flush();
                }
            });
        };
        void start().catch(e => { if (!cancelled) { setError(e.message); onStartupError(e); } });
        const leaving = (event: BeforeUnloadEvent) => { if (session?.state.dirty || session?.state.pendingInput) { event.preventDefault(); event.returnValue = ''; } };
        window.addEventListener('beforeunload', leaving);
        return () => { cancelled = true; unsubscribe(); window.removeEventListener('beforeunload', leaving); if (session) void session.close(); };
    }, [projectId]);

    const importFile = async (file: File) => {
        if (file.size > 12 * 1024 * 1024) throw new Error('支持最多 12 MB 的 CSV / JSON / XLSX / XLS 文件');
        if (/\.(xlsx|xls)$/i.test(file.name)) { setExcelFile(file); return; }
        await sessionRef.current.flush();
        const result = await client.call('import', { projectId, name: file.name.replace(/\.(csv|json)$/i, ''), format: /\.csv$/i.test(file.name) ? 'csv' : 'json', content: await file.text(), operationId: crypto.randomUUID() });
        setDatasets(await client.call('datasets', { projectId }));
        await sessionRef.current.choose(result.datasetId);
    };
    const importExample = () => run(async () => {
        await sessionRef.current.flush();
        const result = await client.call('import', { projectId, name: '产线产量示例', rows: [
            { 产线: '产线 A', 月份: '2026-01-01', 产量: 100, 不良数: 3 },
            { 产线: '产线 B', 月份: '2026-01-01', 产量: 200, 不良数: 4 },
            { 产线: '产线 A', 月份: '2026-02-01', 产量: 160, 不良数: 2 },
            { 产线: '产线 B', 月份: '2026-02-01', 产量: 240, 不良数: 5 }
        ], operationId: crypto.randomUUID() });
        setDatasets(await client.call('datasets', { projectId }));
        await sessionRef.current.choose(result.datasetId);
    });
    const hasConflict = ['DRAFT_CONFLICT', 'VERSION_CONFLICT', 'DRAFT_UNREADABLE'].includes(state.error?.code);
    return <section className="analysis-app" aria-label="DSH 数据分析">
        <div className="analysis-toolbar">
            <h1>数据分析</h1>
            <select aria-label="分析项目" value={projectId ?? ''} disabled={state.locked} onChange={e => { const id = e.target.value; void run(async () => { await sessionRef.current?.flush(); destination.current = null; setProjectId(id); }); }}>
                {projects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
            <select aria-label="数据集" value={state.datasetId ?? ''} disabled={state.locked} onChange={e => void run(() => sessionRef.current.choose(e.target.value))}>
                {!datasets.length && <option value="">尚无数据集</option>}
                {datasets.map(d => <option key={d.id} value={d.id}>{d.name} · {d.rowCount} 行</option>)}
            </select>
            <button disabled={state.locked} onClick={() => fileInput.current?.click()}>导入数据</button>
            <button onClick={() => window.dispatchEvent(new CustomEvent('analysis-data-browser'))}>数据目录</button>
            <input ref={fileInput} type="file" accept=".csv,.json,.xlsx,.xls" aria-label="导入 CSV、JSON 或 Excel" onChange={e => { const file = e.target.files?.[0]; if (file) void run(() => importFile(file)); e.target.value = ''; }} />
            <button disabled={!document || state.locked} onClick={() => void run(() => sessionRef.current.flush())}>保存</button>
            <ExportMenu client={client} projectId={projectId} document={document} locked={state.locked} onError={setError} prepareChartExport={async () => {
                const session = sessionRef.current;
                if (session.initializing || session.state.locked || session.state.pendingInput || session.bridge?.hasPendingInput()) throw new Error('请先完成当前图表编辑，再导出图表数据');
                await session.flush(); await session.report();
                return { datasetId: session.state.datasetId, datasetVersion: session.loaded.datasetVersion, chartId: session.state.chartId, expectedRevision: session.state.revision };
            }} onArchive={() => void run(async () => download('analysis-export.json', JSON.stringify({ ...(await client.call('export', { projectId, datasetId: document.id })), draft: sessionRef.current?.draft }, null, 2)))} />
            <span className="analysis-status" role="status" data-testid="analysis-save-status">{state.reconnecting || connection !== 'open' ? '正在恢复同步…' : state.locked ? '正在协调草稿…' : state.dirty ? '有未保存修改' : state.revision ? `已保存 · 第 ${state.revision} 版` : '请选择或导入数据'}</span>
        </div>
        {connection !== 'open' && <div className="analysis-note" role="status" data-testid="analysis-connection-status">{connection === 'reconnecting' ? '实时同步连接中断，正在重新连接…' : '正在连接实时同步…'}</div>}
        {(error || state.error) && <div role="alert" className="analysis-error">
            <span>{error || `${state.error.code}：${state.error.message}`}</span>
            {hasConflict && <>
                <button onClick={() => download('analysis-unsaved-draft.json', localStorage.getItem(sessionRef.current.key()) || '{}')}>导出未保存草稿</button>
                <button onClick={() => { if (window.confirm('确认放弃当前未保存草稿并加载服务端最新版本？')) void run(() => sessionRef.current.discardDraft()); }}>放弃草稿并加载最新</button>
            </>}
        </div>}
        {document && <div className="analysis-note">{document.name} · {document.rowCount} 行 · 手动编辑与 AI 操作共享保存状态 · 支持恢复最近 30 次图表编辑历史</div>}
        <div className="analysis-editor">
            <div className="analysis-editor-body" ref={editorBody} inert={state.locked || hasConflict}>
                {document ? <AnalysisEditor key={document.id} fields={document.fields} appearance={appearance} keyboardScope={host}
                    computation={computation}
                    {...editorCallbacks}
                /> : <div className="analysis-empty">
                    <h2>在 DSH 中分析数据</h2>
                    <p>导入 Excel、CSV 或 JSON，直接拖拽字段创建图表。也可以让左侧 Agent 检查数据、查询分析，并导出 Excel 结果。</p>
                    <button onClick={() => fileInput.current?.click()}>导入数据</button>
                    <button onClick={importExample}>使用产线示例</button>
                </div>}
            </div>
            {state.locked && <div className="analysis-lock" role="status"><span>正在保存草稿并确认分析版本…</span></div>}
        </div>
        {excelFile && <ImportDialog file={excelFile} projectId={projectId} client={client}
            beforeImport={async () => { const session = sessionRef.current; if (session.state.locked || session.state.pendingInput || session.bridge?.hasPendingInput()) throw new Error('请先完成当前图表编辑，再导入数据'); await session.flush(); }}
            onImported={async (result: any) => { setDatasets(await client.call('datasets', { projectId })); await sessionRef.current.choose(result.datasetId); }}
            onClose={() => setExcelFile(null)} />}
    </section>;
}

/** Public DOM + JSON + event interface. No React objects cross the runtime boundary. */
export async function mount(container: HTMLElement, options: any = {}, transport: any = {}) {
    const signal: AbortSignal | undefined = transport.signal;
    signal?.throwIfAborted();
    const host = document.createElement('div'); host.style.cssText = 'height:100%;min-height:0;';
    host.dataset.analysisHost = 'true'; host.className = 'analysis-host'; container.appendChild(host);
    const style = document.createElement('style'); style.textContent = styles; host.appendChild(style);
    let root: ReturnType<typeof createRoot> | undefined, rejectStartup: ((error: any) => void) | undefined, disposed = false;
    const dispose = () => { if (disposed) return; disposed = true; signal?.removeEventListener('abort', abort); root?.unmount(); host.remove(); };
    const abort = () => { rejectStartup?.(signal?.reason ?? new DOMException('Aborted', 'AbortError')); dispose(); };
    signal?.addEventListener('abort', abort, { once: true });
    try {
        const response = await fetch('/features/graphic-analysis/runtime.json', { signal });
        if (!response.ok) throw new Error(`分析资源加载失败（${response.status}）`);
        const meta = await response.json(); signal?.throwIfAborted();
        const target = document.createElement('div'); target.style.cssText = 'height:100%;min-height:0;'; host.appendChild(target);
        const controls: any = await new Promise((resolve, reject) => {
            rejectStartup = reject;
            root = createRoot(target, { identifierPrefix: 'gw-analysis-', onUncaughtError: reject });
            root.render(<Feature host={host} initialOptions={options} events={transport.events} resolveContext={transport.resolveContext} onReady={resolve} onStartupError={reject} />);
        });
        signal?.throwIfAborted();
        return {
            open(value: any) { host.dispatchEvent(new CustomEvent('analysis-open', { detail: JSON.parse(JSON.stringify(value)) })); },
            dispose,
            prepareLeave: controls.prepareLeave,
            requestImport: controls.requestImport,
            bindSession: controls.bindSession,
            runtime: { react: React.version, reactDom: meta.reactDom }
        };
    } catch (error) { dispose(); throw error; }
}
