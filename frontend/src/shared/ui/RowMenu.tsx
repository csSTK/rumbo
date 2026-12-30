import { Ellipsis } from "lucide-react";
import { type FocusEvent, type KeyboardEvent, type MouseEvent, type Ref, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import "./rowMenu.css";

export interface RowMenuItem {
  key: string;
  label: string;
  onSelect: () => void;
}

function scrollParent(el: HTMLElement | null): HTMLElement | null {
  for (let p = el?.parentElement ?? null; p; p = p.parentElement) {
    if (/(auto|scroll|hidden)/.test(getComputedStyle(p).overflowY)) return p;
  }
  return null;
}

const ITEMS = '[role="menuitem"]:not(:disabled)';

/** A small "more actions" button (...) that opens a menu of secondary row actions; closes on pick, Escape, an outside press or focus leaving it; flips upward when there is no room below. */
export function RowMenu({ label, items, triggerRef: outerRef }: { label: string; items: RowMenuItem[]; triggerRef?: Ref<HTMLButtonElement> }) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const panelId = useId();
  // null until the open menu has been measured.
  const [up, setUp] = useState<boolean | null>(null);
  const placed = up !== null;

  // Measure before paint: flip the list above the trigger when the scroll container or viewport has no room below.
  useLayoutEffect(() => {
    if (!open) {
      setUp(null);
      return;
    }
    const trigger = triggerRef.current;
    const list = listRef.current;
    if (!trigger || !list) return;
    const t = trigger.getBoundingClientRect();
    const h = list.getBoundingClientRect().height;
    const container = scrollParent(trigger)?.getBoundingClientRect();
    const bottom = Math.min(container?.bottom ?? Infinity, window.innerHeight || Infinity);
    const top = Math.max(container?.top ?? 0, 0);
    setUp(bottom - t.bottom < h && t.top - top > bottom - t.bottom);
  }, [open]);

  // Focus waits for the placement: focusing the menu before it flips would scroll the list to where it no longer is.
  useEffect(() => {
    if (open && placed) listRef.current?.querySelector<HTMLElement>(ITEMS)?.focus();
  }, [open, placed]);

  useEffect(() => {
    if (!open) return;
    const onPointer = (e: PointerEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", onPointer);
    return () => document.removeEventListener("pointerdown", onPointer);
  }, [open]);

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (!open) return;
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
      triggerRef.current?.focus();
      return;
    }
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    const els = Array.from(listRef.current?.querySelectorAll<HTMLElement>(ITEMS) ?? []);
    if (!els.length) return;
    const at = els.indexOf(document.activeElement as HTMLElement);
    const step = e.key === "ArrowDown" ? 1 : -1;
    els[(at + step + els.length) % els.length]?.focus();
    e.preventDefault();
  };

  // A press inside must not move focus (Safari/iOS and Firefox on macOS blur to nothing on press), so the menu stays open until click.
  const onMouseDown = (e: MouseEvent<HTMLDivElement>) => {
    if (open) e.preventDefault();
  };

  const onBlur = (e: FocusEvent<HTMLDivElement>) => {
    if (open && !rootRef.current?.contains(e.relatedTarget as Node | null)) setOpen(false);
  };

  return (
    <div className="row-menu" ref={rootRef} onKeyDown={onKeyDown} onBlur={onBlur} onMouseDown={onMouseDown}>
      <button
        ref={(el) => {
          triggerRef.current = el;
          if (typeof outerRef === "function") outerRef(el);
          else if (outerRef) outerRef.current = el;
        }}
        type="button"
        className="row-menu__trigger"
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        onClick={() => {
          if (open) triggerRef.current?.focus();
          setOpen((o) => !o);
        }}
      >
        <Ellipsis size={20} strokeWidth={2} aria-hidden="true" />
      </button>
      {open && (
        <div role="menu" aria-label={label} id={panelId} className={up ? "row-menu__list row-menu__list--up" : "row-menu__list"} ref={listRef}>
          {items.map((item) => (
            <button
              key={item.key}
              type="button"
              role="menuitem"
              className="row-menu__item"
              onClick={() => {
                setOpen(false);
                // Focus the trigger first so an action that moves focus on purpose (a sheet, an input) still wins.
                triggerRef.current?.focus();
                item.onSelect();
              }}
            >
              {item.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
