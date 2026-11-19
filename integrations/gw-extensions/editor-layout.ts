import { createContext, type ComponentType, type ReactNode } from 'react';

/** Presentation slot only. The host shares the existing store and query context. */
export const EditorLayoutContext = createContext<ComponentType<{ chart: ReactNode; dialogs: ReactNode }> | null>(null);
