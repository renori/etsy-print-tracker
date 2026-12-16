import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { Button } from "./ui";

interface Ask {
  message: string;
  /** Text on the confirm button (default "OK"). */
  confirmLabel?: string;
  /** Text on the dismiss button (default "Cancel"). */
  cancelLabel?: string;
  /** Red confirm button, for deletes. */
  danger?: boolean;
}
type Confirm = (ask: Ask | string) => Promise<boolean>;

const Ctx = createContext<Confirm>(async (ask) => window.confirm(typeof ask === "string" ? ask : ask.message));

/** `const confirm = useConfirm(); if (await confirm("Delete?")) …`. The app's own dialog, sized for phones too. */
export const useConfirm = () => useContext(Ctx);

export function ConfirmProvider({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState<(Ask & { resolve: (ok: boolean) => void }) | null>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);

  const confirm = useCallback<Confirm>(
    (ask) => new Promise<boolean>((resolve) => setOpen({ ...(typeof ask === "string" ? { message: ask } : ask), resolve })),
    [],
  );
  const close = (ok: boolean) => {
    open?.resolve(ok);
    setOpen(null);
  };

  useEffect(() => {
    if (!open) return;
    confirmRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") close(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  return (
    <Ctx.Provider value={confirm}>
      {children}
      {open && (
        <div className="fixed inset-0 z-[60] flex items-center justify-center p-4" role="alertdialog" aria-modal="true" aria-describedby="confirm-message">
          <div className="animate-fade-in absolute inset-0 bg-black/40" onClick={() => close(false)} aria-hidden="true" />
          <div className="relative w-full max-w-sm rounded-2xl bg-white p-5 shadow-2xl dark:bg-neutral-900">
            <p id="confirm-message" className="text-[15px] leading-relaxed whitespace-pre-line text-neutral-800 dark:text-neutral-200">
              {open.message}
            </p>
            <div className="mt-5 grid grid-cols-2 gap-2">
              <Button onClick={() => close(false)}>{open.cancelLabel ?? "Cancel"}</Button>
              <Button ref={confirmRef} variant={open.danger ? "danger" : "primary"} onClick={() => close(true)}>
                {open.confirmLabel ?? "OK"}
              </Button>
            </div>
          </div>
        </div>
      )}
    </Ctx.Provider>
  );
}
