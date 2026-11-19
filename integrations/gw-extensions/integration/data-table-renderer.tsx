import React, { createContext } from 'react';
import type { IRow } from '../interfaces';

/** Optional rendering extension. Does not own computation, filtering, metadata or persistence. */
export interface DataTableSurfaceProps {
    columns: { key: string; label: string; path?: string[]; numeric: boolean }[];
    rows: IRow[];
    offset: number;
    loading: boolean;
    renderFieldControls(key: string): React.ReactNode;
    formatValue(key: string, row: IRow): string;
}
export const DataTableRendererContext = createContext<React.ComponentType<DataTableSurfaceProps> | null>(null);
