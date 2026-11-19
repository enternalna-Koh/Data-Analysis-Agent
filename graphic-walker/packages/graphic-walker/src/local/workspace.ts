import { createMemoryProvider } from '../dataSourceProvider/memory';

export type WorkspaceStatus = { state: 'saved' | 'saving' | 'error'; message: string };
interface Snapshot {
    version: 1;
    revision: number;
    data: string;
    selectedId: string;
    chartIndices: Record<string, number>;
}

// Separate from the SDK's in-memory providers: this is the standalone app's workspace.
export async function openWorkspace() {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open('graphic-walker-local', 1);
        request.onupgradeneeded = () => request.result.createObjectStore('workspace');
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
        request.onblocked = () => reject(new Error('请关闭其他旧版 Graphic Walker 标签页后重试。'));
    });
    const stored = await new Promise<Snapshot | undefined>((resolve, reject) => {
        const request = db.transaction('workspace').objectStore('workspace').get('current');
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
    });
    if (stored && stored.version !== 1) throw new Error('本地工作区版本不兼容，请保留浏览器数据并导出备份。');
    let legacy: string | null = null;
    if (!stored) {
        try { legacy = localStorage.getItem('KANARIES_GRAPHIC_WALKER_DATA'); } catch { /* IndexedDB remains usable. */ }
    }
    const provider = createMemoryProvider(stored?.data ?? legacy);
    let revision = stored?.revision ?? 0;
    let selectedId = stored?.selectedId ?? '';
    const chartIndices = { ...stored?.chartIndices };
    let status: WorkspaceStatus = { state: 'saved', message: stored ? '已恢复本地工作区 · 自动保存已开启' : '自动保存已开启' };
    const listeners = new Set<() => void>();
    let writes: Promise<void> = Promise.resolve();
    let pending = 0;
    let conflict = false;
    const report = (next: WorkspaceStatus) => {
        status = next;
        listeners.forEach((fn) => fn());
    };
    const reportError = (error: unknown) => report({ state: 'error', message: `保存失败：${error instanceof Error ? error.message : String(error)}。请先使用“保存到文件”备份。` });
    function save() {
        if (conflict) return;
        let snapshot: Snapshot;
        try {
            snapshot = { version: 1, revision: 0, data: provider.exportData(), selectedId, chartIndices: { ...chartIndices } };
        } catch (error) { reportError(error); return; }
        pending++;
        report({ state: 'saving', message: '正在保存到本机…' });
        writes = writes.then(() => new Promise<void>((resolve, reject) => {
            if (conflict) { reject(new Error('其他标签页已更新工作区，请备份当前页面后刷新')); return; }
            const tx = db.transaction('workspace', 'readwrite');
            const store = tx.objectStore('workspace');
            const request = store.get('current');
            let conflictError: Error | undefined;
            request.onsuccess = () => {
                if ((request.result?.revision ?? 0) !== revision) {
                    conflict = true;
                    conflictError = new Error('其他标签页已更新工作区，请备份当前页面后刷新');
                    tx.abort();
                    return;
                }
                store.put({ ...snapshot, revision: revision + 1 }, 'current');
            };
            tx.oncomplete = () => { revision++; resolve(); };
            tx.onabort = () => reject(conflictError ?? tx.error ?? new Error('浏览器未完成写入'));
            tx.onerror = () => { /* onabort reports the transaction failure. */ };
        })).then(() => {
            pending--;
            if (!pending) report({ state: 'saved', message: '已自动保存到本机' });
        }, (error) => { pending--; reportError(error); });
    }
    provider.registerCallback(save);
    if (legacy) save();
    return {
        provider,
        getStatus: () => status,
        subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
        flush: () => writes,
        retry: save,
        persistence: {
            selectedId,
            chartIndices,
            onChange: (id: string, index: number) => {
                if (id === selectedId && chartIndices[id] === index) return;
                selectedId = id;
                chartIndices[id] = index;
                save();
            },
            onError: reportError,
        },
    };
}

export type LocalWorkspace = Awaited<ReturnType<typeof openWorkspace>>;
