import * as React from 'react';

function parentElement(element: Element): HTMLElement | null {
    if (element.parentElement) return element.parentElement;
    const root = element.getRootNode();
    return root instanceof ShadowRoot ? root.host as HTMLElement : null;
}

/** Fixed-position dialogs remain inside the existing shadow portal. Translate
 * viewport clipping bounds back into their actual CSS containing block. */
function visibleDialogBounds(node: HTMLElement): React.CSSProperties {
    const viewport = window.visualViewport;
    let left = viewport?.offsetLeft ?? 0, top = viewport?.offsetTop ?? 0;
    let right = left + (viewport?.width ?? window.innerWidth), bottom = top + (viewport?.height ?? window.innerHeight);
    let originLeft = 0, originTop = 0, foundContainingBlock = false;
    for (let element = parentElement(node); element; element = parentElement(element)) {
        const style = getComputedStyle(element), rect = element.getBoundingClientRect();
        const contain = style.contain.split(/\s+/);
        const containsFixed = contain.some(value => ['layout', 'paint', 'strict', 'content'].includes(value)) ||
            style.transform !== 'none' || style.perspective !== 'none' || style.filter !== 'none' ||
            /transform|perspective|filter/.test(style.willChange);
        if (!foundContainingBlock && containsFixed) {
            originLeft = rect.left + element.clientLeft; originTop = rect.top + element.clientTop;
            foundContainingBlock = true;
        }
        const paintsWithin = contain.some(value => ['paint', 'strict', 'content'].includes(value));
        if (paintsWithin || /hidden|clip|auto|scroll/.test(style.overflowX)) {
            left = Math.max(left, rect.left + element.clientLeft);
            right = Math.min(right, rect.left + element.clientLeft + element.clientWidth);
        }
        if (paintsWithin || /hidden|clip|auto|scroll/.test(style.overflowY)) {
            top = Math.max(top, rect.top + element.clientTop);
            bottom = Math.min(bottom, rect.top + element.clientTop + element.clientHeight);
        }
    }
    const width = Math.max(0, right - left), height = Math.max(0, bottom - top);
    return {
        left: left + width / 2 - originLeft,
        top: top + height / 2 - originTop,
        maxWidth: Math.max(1, width - Math.min(24, width / 10)),
        maxHeight: Math.max(1, height - Math.min(24, height / 10)),
    };
}

export function useBoundedDialog(node: HTMLElement | null, enabled: boolean) {
    const [bounds, setBounds] = React.useState<React.CSSProperties>();
    React.useLayoutEffect(() => {
        if (!enabled || !node) { setBounds(undefined); return; }
        let frame = 0;
        const measure = () => {
            const next = visibleDialogBounds(node);
            setBounds(previous => JSON.stringify(previous) === JSON.stringify(next) ? previous : next);
        };
        const schedule = () => { cancelAnimationFrame(frame); frame = requestAnimationFrame(measure); };
        const ancestors: HTMLElement[] = [];
        const observer = new ResizeObserver(schedule);
        for (let element = parentElement(node); element; element = parentElement(element)) {
            ancestors.push(element); observer.observe(element); element.addEventListener('scroll', schedule, { passive: true });
        }
        window.addEventListener('resize', schedule);
        window.visualViewport?.addEventListener('resize', schedule);
        window.visualViewport?.addEventListener('scroll', schedule);
        measure();
        return () => {
            observer.disconnect(); cancelAnimationFrame(frame);
            ancestors.forEach(element => element.removeEventListener('scroll', schedule));
            window.removeEventListener('resize', schedule);
            window.visualViewport?.removeEventListener('resize', schedule);
            window.visualViewport?.removeEventListener('scroll', schedule);
        };
    }, [enabled, node]);
    return bounds;
}
