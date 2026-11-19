import React, { useEffect, useRef } from 'react';
import { reaction } from 'mobx';
import { GraphicWalker } from '../../../graphic-walker/packages/graphic-walker/src/root';
import { KeyboardScopeContext } from '../../../graphic-walker/packages/graphic-walker/src/integration/keyboard-scope';
import { PendingInputContext } from '../../../graphic-walker/packages/graphic-walker/src/integration/pending-input';
import type { VizSpecStore } from '../../../graphic-walker/packages/graphic-walker/src/store/visualSpecStore';
import type { IGWHandler } from '../../../graphic-walker/packages/graphic-walker/src/interfaces';
import { DataTableRendererContext } from '../../../graphic-walker/packages/graphic-walker/src/integration/data-table-renderer';
import { GwDataTable } from '../tables/DataTable';
import { GwPivotTable } from '../tables/PivotTable';
import { PivotTableRendererContext } from '../../../graphic-walker/packages/graphic-walker/src/integration/pivot-table-renderer';
import { readTablePreference, writeTablePreference } from '../../table-host/view.mjs';
import { EditorLayoutContext } from '../../../graphic-walker/packages/graphic-walker/src/integration/editor-layout';
import { NotebookWorkbench, NotebookSourceContext } from './notebook-workbench';

/** The only editor interface used by the external application adapter. */
export interface EditorBridge {
    snapshot(): { histories: string[]; chartId: string | null; charts: any[] };
    load(histories: string[], chartId?: string | null): void;
    select(chartId: string): void;
    hasPendingInput(): boolean;
}

export const AnalysisEditor = React.memo(function AnalysisEditor({ fields, computation, keyboardScope, appearance, onReady, onChange, onRender, onError, onMetaChange, onPendingInput, forceVTable = false, hideChartNav = false, showTableRowNumbers = true, notebookSource }: any) {
    const storeRef = useRef<VizSpecStore>(null);
    const handlerRef = useRef<IGWHandler>(null);
    const callbacks = useRef({ onReady, onChange, onRender, onError, onPendingInput });
    callbacks.current = { onReady, onChange, onRender, onError, onPendingInput };
    const pending = useRef(new Set<string>());
    const [useVTable, setUseVTable] = React.useState(() => readTablePreference('gw'));
    const TableSurface = React.useMemo(() => (props: any) => <GwDataTable {...props} appearance={appearance} showRowNumbers={showTableRowNumbers} />, [appearance, showTableRowNumbers]);
    const PivotSurface = React.useMemo(() => (props: any) => <GwPivotTable {...props} appearance={appearance} />, [appearance]);
    const reportInput = React.useCallback((id: string, open: boolean) => {
        if (open) pending.current.add(id); else pending.current.delete(id);
        callbacks.current.onPendingInput?.(pending.current.size > 0);
    }, []);
    useEffect(() => {
        let cancelled = false;
        let frame: number;
        let disposeChange = () => {};
        let disposeRender = () => {};
        const attach = () => {
            const store = storeRef.current;
            const handler = handlerRef.current;
            if (cancelled) return;
            if (!store || !handler) { frame = requestAnimationFrame(attach); return; }
            let loading = false;
            const snapshot = () => {
                const charts = store.exportCode();
                return { histories: store.exportAllCharts(true), chartId: charts[store.visIndex]?.visId ?? null, charts: JSON.parse(JSON.stringify(charts)) };
            };
            const bridge: EditorBridge = {
                snapshot,
                hasPendingInput: () => pending.current.size > 0,
                load(histories, chartId) {
                    loading = true;
                    try {
                        store.importRaw(histories);
                        const index = store.exportCode().findIndex(c => c.visId === chartId);
                        store.selectVisualization(Math.max(0, index));
                    } finally { loading = false; }
                },
                select(chartId) {
                    const index = store.exportCode().findIndex(c => c.visId === chartId);
                    if (index >= 0) store.selectVisualization(index);
                }
            };
            callbacks.current.onReady(bridge);
            disposeChange = reaction(() => JSON.stringify([store.exportAllCharts(true), store.visIndex]), () => { if (!loading) callbacks.current.onChange(snapshot()); });
            disposeRender = handler.onRenderStatusChange(status => callbacks.current.onRender(status));
        };
        attach();
        return () => { cancelled = true; cancelAnimationFrame(frame); disposeChange(); disposeRender(); };
    }, []);
    return <PendingInputContext.Provider value={reportInput}><KeyboardScopeContext.Provider value={keyboardScope}>
        {!forceVTable && <div style={{ display: 'flex', justifyContent: 'flex-end', padding: '2px 12px', fontSize: 12 }}>
            <label title="控制数据页明细表和可视化中的透视表">表格显示（明细 / 透视） <select aria-label="GW 数据表显示" value={useVTable ? 'vtable' : 'native'}
                onChange={e => { const enabled = e.target.value === 'vtable'; writeTablePreference('gw', enabled); setUseVTable(enabled); }}>
                <option value="vtable">VTable</option><option value="native">原生表格</option>
            </select></label>
        </div>}
        <DataTableRendererContext.Provider value={forceVTable || useVTable ? TableSurface : null}>
        <PivotTableRendererContext.Provider value={forceVTable || useVTable ? PivotSurface : null}>
        <NotebookSourceContext.Provider value={notebookSource??{}}><EditorLayoutContext.Provider value={notebookSource?NotebookWorkbench:null}>
        <GraphicWalker ref={handlerRef} storeRef={storeRef} fields={fields} computation={computation}
            i18nLang="zh-CN" appearance={appearance} vizThemeConfig="g2"
            onError={(error) => callbacks.current.onError(error)} onMetaChange={onMetaChange}
            hideChartNav={hideChartNav} hideSegmentNav={false} hideProfiling={false}
            experimentalFeatures={{ computedField: true }}
            style={{ flex: 1, minHeight: 0, height: '100%' }} />
        </EditorLayoutContext.Provider></NotebookSourceContext.Provider>
        </PivotTableRendererContext.Provider></DataTableRendererContext.Provider>
    </KeyboardScopeContext.Provider></PendingInputContext.Provider>;
});
