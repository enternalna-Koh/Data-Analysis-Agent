import * as React from 'react';
import * as DialogPrimitive from '@radix-ui/react-dialog';
import { Cross2Icon } from '@radix-ui/react-icons';

import { cn } from '@/utils';
import { portalContainerContext } from '@/store/theme';
import { ScrollArea } from './scroll-area';
import { TrackedDialog } from '../../integration/pending-input';
import { EmbeddedViewportContext } from '../../integration/embedded-viewport';
import { useBoundedDialog } from '../../integration/bounded-dialog';

function useNotebookDialog(ref: React.ForwardedRef<HTMLDivElement>, onOpenAutoFocus?: (event: Event) => void) {
    const embedded = React.useContext(EmbeddedViewportContext);
    const nodeRef = React.useRef<HTMLDivElement | null>(null);
    const [node, setNode] = React.useState<HTMLDivElement | null>(null);
    const bounds = useBoundedDialog(node, embedded);
    const assignRef = React.useCallback((element: HTMLDivElement | null) => {
        nodeRef.current = element;
        setNode(element);
        if (typeof ref === 'function') ref(element); else if (ref) ref.current = element;
    }, [ref]);
    const focus = React.useCallback((event: Event) => {
        onOpenAutoFocus?.(event);
        if (embedded && !event.defaultPrevented) {
            event.preventDefault();
            nodeRef.current?.focus({ preventScroll: true });
        }
    }, [embedded, onOpenAutoFocus]);
    return { ref: assignRef, bounds, focus };
}

const Dialog = TrackedDialog;

const DialogTrigger = DialogPrimitive.Trigger;

const DialogPortal = DialogPrimitive.Portal;

const DialogClose = DialogPrimitive.Close;

const DialogOverlay = React.forwardRef<React.ElementRef<typeof DialogPrimitive.Overlay>, React.ComponentPropsWithoutRef<typeof DialogPrimitive.Overlay>>(
    ({ className, ...props }, ref) => (
        <div
            ref={ref}
            data-gw-dialog-overlay="true"
            className={cn(
                'fixed inset-0 z-50 bg-slate-900/20 dark:bg-black/40 data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0',
                className
            )}
            {...props}
        />
    )
);
DialogOverlay.displayName = DialogPrimitive.Overlay.displayName;

const DialogContent = React.forwardRef<
    React.ElementRef<typeof DialogPrimitive.Content>,
    React.ComponentPropsWithoutRef<typeof DialogPrimitive.Content> & {
        containerClassName?: string;
        showCloseButton?: boolean;
    }
>(({ className, containerClassName, showCloseButton = true, children, style, onOpenAutoFocus, ...props }, ref) => {
    const dialog = useNotebookDialog(ref, onOpenAutoFocus);
    return (
    <DialogPortal container={React.useContext(portalContainerContext)}>
        <DialogOverlay />
        <DialogPrimitive.Content
            ref={dialog.ref}
            className={cn(
                // Keep the sole in-flow scrolling child in one bounded row; additional children need an explicit row.
                'fixed left-[50%] top-[50%] z-50 grid grid-rows-[minmax(0,1fr)] w-[98%] max-w-[98%] max-h-[98%] sm:w-[80%] lg:w-[880px] translate-x-[-50%] translate-y-[-50%] gap-4 border bg-background shadow-lg duration-200 data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95 data-[state=closed]:slide-out-to-left-1/2 data-[state=closed]:slide-out-to-top-[48%] data-[state=open]:slide-in-from-left-1/2 data-[state=open]:slide-in-from-top-[48%] sm:rounded-lg overflow-hidden',
                className
            )}
            {...props}
            style={{ ...style, ...dialog.bounds }}
            onOpenAutoFocus={dialog.focus}
        >
            <ScrollArea className={cn('overscroll-none min-h-0 max-h-[calc(min(800px,90vh))] w-full relative p-6', containerClassName)}>
                {children}
            </ScrollArea>
            {showCloseButton && (
                <DialogPrimitive.Close className="absolute right-4 top-4 rounded-sm opacity-70 ring-offset-background transition-opacity hover:opacity-100 focus:outline-none focus:ring-2 focus:ring-ring focus:ring-offset-2 disabled:pointer-events-none data-[state=open]:bg-accent data-[state=open]:text-muted-foreground">
                    <Cross2Icon className="h-4 w-4" />
                    <span className="sr-only">Close</span>
                </DialogPrimitive.Close>
            )}
        </DialogPrimitive.Content>
    </DialogPortal>
    );
});

DialogContent.displayName = DialogPrimitive.Content.displayName;

const DialogNormalContent = React.forwardRef<
    React.ElementRef<typeof DialogPrimitive.Content>,
    React.ComponentPropsWithoutRef<typeof DialogPrimitive.Content> & {
        containerClassName?: string;
    }
>(({ className, containerClassName, children, style, onOpenAutoFocus, ...props }, ref) => {
    const dialog = useNotebookDialog(ref, onOpenAutoFocus);
    return (
    <DialogPortal container={React.useContext(portalContainerContext)}>
        <DialogOverlay />
        <DialogPrimitive.Content
            ref={dialog.ref}
            className={cn(
                // Keep the sole in-flow scrolling child in one bounded row; additional children need an explicit row.
                'fixed left-[50%] top-[50%] z-50 grid grid-rows-[minmax(0,1fr)] w-[98%] max-w-[98%] max-h-[98%] sm:w-[80%] lg:w-[880px] translate-x-[-50%] translate-y-[-50%] gap-4 border bg-background shadow-lg duration-200 data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95 data-[state=closed]:slide-out-to-left-1/2 data-[state=closed]:slide-out-to-top-[48%] data-[state=open]:slide-in-from-left-1/2 data-[state=open]:slide-in-from-top-[48%] sm:rounded-lg overflow-hidden',
                className
            )}
            {...props}
            style={{ ...style, ...dialog.bounds }}
            onOpenAutoFocus={dialog.focus}
        >
            <ScrollArea className="min-h-0 w-full">{children}</ScrollArea>
            <DialogPrimitive.Close className="absolute right-4 top-4 rounded-sm opacity-70 ring-offset-background transition-opacity hover:opacity-100 focus:outline-none focus:ring-2 focus:ring-ring focus:ring-offset-2 disabled:pointer-events-none data-[state=open]:bg-accent data-[state=open]:text-muted-foreground">
                <Cross2Icon className="h-4 w-4" />
                <span className="sr-only">Close</span>
            </DialogPrimitive.Close>
        </DialogPrimitive.Content>
    </DialogPortal>
    );
});

DialogNormalContent.displayName = DialogPrimitive.Content.displayName;

const DialogHeader = ({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) => (
    <div className={cn('flex flex-col space-y-1.5 text-center sm:text-left', className)} {...props} />
);
DialogHeader.displayName = 'DialogHeader';

const DialogFooter = ({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) => (
    <div className={cn('flex flex-col-reverse sm:flex-row sm:justify-end sm:space-x-2', className)} {...props} />
);
DialogFooter.displayName = 'DialogFooter';

const DialogTitle = React.forwardRef<React.ElementRef<typeof DialogPrimitive.Title>, React.ComponentPropsWithoutRef<typeof DialogPrimitive.Title>>(
    ({ className, ...props }, ref) => (
        <DialogPrimitive.Title ref={ref} className={cn('text-lg font-semibold leading-none tracking-tight', className)} {...props} />
    )
);
DialogTitle.displayName = DialogPrimitive.Title.displayName;

const DialogDescription = React.forwardRef<
    React.ElementRef<typeof DialogPrimitive.Description>,
    React.ComponentPropsWithoutRef<typeof DialogPrimitive.Description>
>(({ className, ...props }, ref) => <DialogPrimitive.Description ref={ref} className={cn('text-sm text-muted-foreground', className)} {...props} />);
DialogDescription.displayName = DialogPrimitive.Description.displayName;

export {
    Dialog,
    DialogPortal,
    DialogOverlay,
    DialogTrigger,
    DialogClose,
    DialogContent,
    DialogNormalContent,
    DialogHeader,
    DialogFooter,
    DialogTitle,
    DialogDescription,
};
