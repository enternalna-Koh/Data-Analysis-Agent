import { createContext } from 'react';

/** Opt-in viewport behavior for bounded notebook editors; never persisted in a chart. */
export const EmbeddedViewportContext = createContext(false);
