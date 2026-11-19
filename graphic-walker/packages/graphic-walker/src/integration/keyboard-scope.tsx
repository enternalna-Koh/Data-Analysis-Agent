import React, { createContext, useContext } from 'react';
/** Optional integration boundary; standalone behavior is unchanged when absent. */
export const KeyboardScopeContext = createContext<HTMLElement | null>(null);
export function useKeyboardScope() { return useContext(KeyboardScopeContext); }
export function keyboardEventBelongsTo(event: KeyboardEvent, scope: HTMLElement | null) {
    if (!scope) return true;
    const path = event.composedPath();
    if (!path.includes(scope)) return false;
    return !path.some(node => node instanceof HTMLElement && (node.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(node.tagName)));
}
