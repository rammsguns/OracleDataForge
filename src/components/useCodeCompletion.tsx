import { useId, useRef, useState, type KeyboardEvent, type RefObject } from 'react';
import { getCompletions, type Completion } from '../utils/completions';
import type { UndoChangeMeta } from './useEditorUndo';

interface CompletionTarget {
  caret: () => number | undefined;
  place: (source: string, caret: number) => { top: number; left: number; height: number };
  replace: (from: number, to: number, text: string) => void;
}

export function completionPlacement(x: number, y: number, width: number, visibleHeight: number) {
  const height = Math.min(250, Math.max(60, visibleHeight - 16));
  return {
    top: Math.max(0, Math.min(y, visibleHeight - height)),
    left: Math.max(0, Math.min(x, width - 340)),
    height,
  };
}

export function useCompletion(value: string, target: CompletionTarget, readOnly = false) {
  const id = useId();
  const composing = useRef(false);
  const [state, setState] = useState<(NonNullable<ReturnType<typeof getCompletions>> & { source: string; caret: number; selected: number; top: number; left: number; height: number }) | null>(null);
  const ac = !readOnly && state?.source === value ? state : null;
  const close = () => setState(null);
  const suggest = (source: string, explicit = false) => {
    const caret = target.caret();
    if (caret === undefined || readOnly || composing.current) return close();
    const result = getCompletions(source, caret, explicit);
    if (!result) return close();
    setState({ ...result, source, caret, selected: 0, ...target.place(source, caret) });
  };
  const apply = (item: Completion) => {
    if (!ac || target.caret() !== ac.caret) return close();
    const indent = value.slice(0, ac.start).split('\n').at(-1)?.match(/^\s*/)?.[0] ?? '';
    const text = item.text.replace(/\n/g, '\n' + indent);
    target.replace(ac.start, ac.end, text);
    close();
  };
  const onKeyDown = (e: globalThis.KeyboardEvent | KeyboardEvent<HTMLTextAreaElement>) => {
    if (('nativeEvent' in e ? e.nativeEvent : e).isComposing || composing.current || readOnly) return false;
    if ((e.ctrlKey || e.metaKey) && e.code === 'Space') {
      e.preventDefault(); e.stopPropagation(); suggest(value, true); return true;
    }
    if (e.ctrlKey || e.metaKey || e.altKey) { close(); return false; }
    if (!ac) return false;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const selected = (ac.selected + (e.key === 'ArrowDown' ? 1 : -1) + ac.items.length) % ac.items.length;
      setState({ ...ac, selected });
      requestAnimationFrame(() => document.getElementById(`${id}-${selected}`)?.scrollIntoView({ block: 'nearest' }));
      return true;
    }
    if ((e.key === 'Tab' || e.key === 'Enter') && !e.shiftKey) { e.preventDefault(); apply(ac.items[ac.selected]); return true; }
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); return true; }
    if (['ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown', 'Tab'].includes(e.key)) close();
    return false;
  };
  return {
    onKeyDown, suggest, close,
    startComposition: () => { composing.current = true; close(); },
    endComposition: () => { composing.current = false; },
    attributes: {
      'aria-autocomplete': 'list' as const,
      'aria-controls': ac ? id : undefined,
      'aria-activedescendant': ac ? `${id}-${ac.selected}` : undefined,
    },
    popup: ac && <div id={id} role="listbox" aria-label="Code suggestions" className="absolute z-30 rounded-lg border border-bdr bg-panel shadow-2xl overflow-auto text-ink" style={{ top: ac.top, left: ac.left, width: 340, maxWidth: '100%', maxHeight: ac.height }}>
      <div className="px-3 py-1 text-[10px] text-mute border-b border-bdrsoft">↑ ↓ navigate · Tab / Enter accept · Esc dismiss</div>
      {ac.items.map((item, i) => <div id={`${id}-${i}`} key={item.label} role="option" aria-selected={i === ac.selected}
        className={`cursor-pointer px-3 py-1 text-[12px] ${i === ac.selected ? 'bg-accentdim' : ''}`}
        onMouseDown={e => { e.preventDefault(); apply(item); }} onMouseEnter={() => setState({ ...ac, selected: i })}>
        <div className="flex justify-between gap-3"><span>{item.label}</span><span className="text-mute text-[10px]">{item.detail}</span></div>
        {i === ac.selected && item.detail.startsWith('snippet') && <pre className="text-[11px] text-soft whitespace-pre-wrap mt-1">{item.text}</pre>}
      </div>)}
    </div>,
  };
}

export function useCodeCompletion(ref: RefObject<HTMLTextAreaElement | null>, value: string, onChange: (v: string, meta?: UndoChangeMeta) => void, readOnly = false) {
  const completion = useCompletion(value, {
    caret: () => {
      const ta = ref.current;
      return ta?.selectionStart === ta?.selectionEnd ? ta?.selectionStart : undefined;
    },
    place: (source, caret) => {
      const ta = ref.current!;
      const lines = source.slice(0, caret).split('\n');
      const metrics = getComputedStyle(ta);
      const x = (lines.at(-1)?.replace(/\t/g, '  ').length ?? 0) * parseFloat(metrics.fontSize) * 0.6 + parseFloat(metrics.paddingLeft) - ta.scrollLeft;
      const y = lines.length * parseFloat(metrics.lineHeight) + parseFloat(metrics.paddingTop) - ta.scrollTop;
      return completionPlacement(x, y, ta.clientWidth, ta.clientHeight);
    },
    replace: (from, to, text) => {
      const ta = ref.current!;
      const caret = from + text.length;
      onChange(value.slice(0, from) + text + value.slice(to), { discrete: true, selectionStart: caret, selectionEnd: caret });
      requestAnimationFrame(() => { ta.focus(); ta.setSelectionRange(caret, caret); });
    },
  }, readOnly);
  return {
    onKeyDown: completion.onKeyDown,
    close: completion.close,
    inputProps: {
      ...completion.attributes,
      onChange: (e: React.ChangeEvent<HTMLTextAreaElement>) => { onChange(e.target.value); completion.suggest(e.target.value); },
      onBlur: completion.close, onClick: completion.close,
      onCompositionStart: completion.startComposition, onCompositionEnd: completion.endComposition,
    },
    popup: completion.popup,
  };
}
