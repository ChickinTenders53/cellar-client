"use client";

import { useEffect, useId, useRef, useState } from "react";
import { Menu } from "lucide-react";
import { Button } from "@/components/ui/button";

// The pane's footer: the Pane mark and a menu. There is no "Manage subscription" item: there is no billing yet, and a
// menu item we cannot support is not shown (PRI-1594). The mark is a self-hosted file (Frontend rule 4).
export function PaneFooter({ onLogout, disabled, status }: { onLogout: () => void; disabled: boolean; status?: string | null }) {
  const [open, setOpen] = useState(false);
  const menuId = useId();
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    root.current?.querySelector<HTMLElement>("[role=menuitem]")?.focus();
    const away = (e: MouseEvent) => {
      if (root.current && !root.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", away);
    return () => document.removeEventListener("mousedown", away);
  }, [open]);

  function onKeyDown(e: React.KeyboardEvent) {
    if (e.key === "Escape") {
      setOpen(false);
      trigger.current?.focus();
      return;
    }
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    const items = [...(root.current?.querySelectorAll<HTMLElement>("[role=menuitem]") ?? [])];
    if (items.length === 0) return;
    e.preventDefault();
    const at = items.indexOf(document.activeElement as HTMLElement);
    items[(at + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length]!.focus();
  }

  const item = "block w-full rounded-sm px-3 py-2 text-left text-sm hover:bg-muted focus-visible:bg-muted focus-visible:outline-none disabled:opacity-60";
  return (
    <footer className="flex items-center justify-between gap-2 border-t border-border pt-3">
      <span className="flex items-center gap-2 text-sm font-semibold tracking-tight">
        {/* Decorative: the word beside it names it. */}
        <img src="/addin/excel/icon-32.png" alt="" width={20} height={20} />
        Cellar
      </span>
      {/* The last successful fill or check (PRI-1724). It lives in the pane only: nothing is written into the workbook. */}
      {status && (
        <span role="status" data-testid="update-status" className="flex-1 text-right text-xs text-muted-foreground">
          {status}
        </span>
      )}
      <div ref={root} className="relative" onKeyDown={onKeyDown}>
        <Button ref={trigger} variant="ghost" size="sm" aria-label="Menu" aria-haspopup="menu" aria-expanded={open} aria-controls={open ? menuId : undefined} onClick={() => setOpen((o) => !o)}>
          <Menu aria-hidden />
        </Button>
        {open && (
          <div id={menuId} role="menu" aria-label="Cellar menu" className="absolute bottom-full right-0 z-10 mb-1 w-56 rounded-md border border-border bg-background p-1 shadow-md">
            {/* A plain anchor to a new tab: /connections is a page of the web app, not a screen of this pane. */}
            <a role="menuitem" href="/connections" target="_blank" rel="noopener noreferrer" className={item} onClick={() => setOpen(false)}>
              Manage accounts
            </a>
            <button
              type="button"
              role="menuitem"
              className={item}
              disabled={disabled}
              onClick={() => {
                setOpen(false);
                onLogout();
              }}
            >
              Log out / disconnect sheet
            </button>
          </div>
        )}
      </div>
    </footer>
  );
}
