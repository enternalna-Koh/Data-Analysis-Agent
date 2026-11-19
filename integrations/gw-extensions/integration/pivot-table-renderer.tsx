import React from 'react';
import type { PivotTableViewProps } from '../components/pivotTable/view';

/** Optional display extension. Core retains queries, aggregate model and collapse state. */
export interface PivotTableSurfaceProps extends PivotTableViewProps { loading?: boolean }
export const PivotTableRendererContext = React.createContext<React.ComponentType<PivotTableSurfaceProps> | null>(null);
