import React, { createContext, useContext, useEffect, useId, useState } from 'react';
import { Root } from '@radix-ui/react-dialog';
import { EmbeddedViewportContext } from './embedded-viewport';

/** Opt-in notification of forms whose local values have not entered chart history. */
export const PendingInputContext = createContext<((id: string, open: boolean) => void) | null>(null);
export function TrackedDialog(props: React.ComponentProps<typeof Root>) {
    const report = useContext(PendingInputContext);
    const embedded = useContext(EmbeddedViewportContext);
    const id = useId();
    const [internal, setInternal] = useState(props.defaultOpen ?? false);
    const open = props.open ?? internal;
    useEffect(() => { report?.(id, open); return () => report?.(id, false); }, [report, id, open]);
    // Radix's document-wide modal hiding cannot traverse the notebook's nested
    // shadow roots: it hides the portal's own host from assistive technology.
    // Embedded dialogs already have a bounded overlay and pending-form guard.
    return <Root {...props} modal={props.modal ?? !embedded} onOpenChange={value => { setInternal(value); props.onOpenChange?.(value); }} />;
}
