import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { Minus, Plus, RotateCcw } from "lucide-react";
import { MAX_UI_FONT_SIZE, MIN_UI_FONT_SIZE } from "../utils/useFontSizePreference";

type Props = {
  label: string;
  value: number;
  defaultSize: number;
  onChange: (size: number) => void;
  align?: "left" | "right";
};

export default function FontSizeControl({ label, value, defaultSize, onChange, align = "left" }: Props) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  const id = useId();
  useLayoutEffect(() => {
    popup.current?.showPopover?.();
  }, [open]);

  useLayoutEffect(() => {
    const menu = popup.current;
    const anchor = root.current;
    if (!menu || !anchor) return;
    const position = () => {
      const gap = 4;
      const trigger = anchor.getBoundingClientRect();
      const { width, height } = menu.getBoundingClientRect();
      const viewport = document.documentElement;
      const left = align === "right" ? trigger.right - width : trigger.left;
      const below = trigger.bottom + gap;
      const top = below + height + gap <= viewport.clientHeight ? below : trigger.top - height - gap;
      menu.style.left = `${Math.max(gap, Math.min(left, viewport.clientWidth - width - gap))}px`;
      menu.style.top = `${Math.max(gap, Math.min(top, viewport.clientHeight - height - gap))}px`;
    };
    position();
    window.addEventListener("resize", position);
    window.addEventListener("scroll", position, true);
    const observer = new ResizeObserver(position);
    observer.observe(anchor.parentElement ?? anchor);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", position);
      window.removeEventListener("scroll", position, true);
    };
  }, [align, open, value]);

  useEffect(() => {
    if (!open) return;
    const closeOutside = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setOpen(false);
      root.current?.querySelector<HTMLButtonElement>("button")?.focus();
    };
    document.addEventListener("pointerdown", closeOutside);
    document.addEventListener("keydown", closeOnEscape);
    return () => {
      document.removeEventListener("pointerdown", closeOutside);
      document.removeEventListener("keydown", closeOnEscape);
    };
  }, [open]);

  return (
    <div ref={root} className="font-size-control relative shrink-0" onBlur={event => {
      if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setOpen(false);
    }}>
      <button type="button" aria-label={`${label} font size`} title={`${label} font size (${value} px)`} aria-expanded={open} aria-controls={id} onClick={() => setOpen(current => !current)} className="rounded border border-bdr text-mute hover:text-soft">
        <svg className="font-size-control-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M2 20 7 5l5 15M4 14h6M15 7h7M18.5 3.5v7M15 17h7" />
        </svg>
      </button>
      {open && <div ref={popup} id={id} popover="manual" role="group" aria-label={`Adjust ${label.toLowerCase()} font size`} className="font-size-control-popup fixed inset-auto m-0 z-50 flex items-center gap-1 rounded border border-bdr bg-panel p-1 text-ink shadow-lg">
        <button type="button" aria-label={`Decrease ${label.toLowerCase()} font size`} title="Decrease font size" disabled={value <= MIN_UI_FONT_SIZE} onClick={() => onChange(value - 1)}><Minus aria-hidden="true" /></button>
        <output className="whitespace-nowrap tabular-nums" aria-live="polite" aria-label={`Current ${label.toLowerCase()} font size`}>{value} px</output>
        <button type="button" aria-label={`Increase ${label.toLowerCase()} font size`} title="Increase font size" disabled={value >= MAX_UI_FONT_SIZE} onClick={() => onChange(value + 1)}><Plus aria-hidden="true" /></button>
        <button type="button" aria-label={`Reset ${label.toLowerCase()} font size to ${defaultSize} pixels`} title={`Reset to default (${defaultSize} px)`} onClick={() => onChange(defaultSize)}><RotateCcw aria-hidden="true" /></button>
      </div>}
    </div>
  );
}
