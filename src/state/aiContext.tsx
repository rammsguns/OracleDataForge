import { createContext, useContext, useLayoutEffect, useRef } from 'react';
import type { AiTask } from '../utils/ai';

export interface AiViewEvidence {
  data: unknown;
  source?: string;
  objectName?: string;
  connectionId?: string;
  database?: boolean;
}
export interface AiContextBridge {
  register: (id: symbol, label: string, read: () => AiViewEvidence, priority: number) => () => void;
  open: (task?: AiTask, question?: string) => void;
}
export const AiContext = createContext<AiContextBridge | null>(null);

/** Read on explicit interaction, not on every polling tick. Hidden tools cannot send context. */
export function useAiContext(label: string, read: () => AiViewEvidence, priority = 10) {
  const bridge = useContext(AiContext);
  const latest = useRef(read); latest.current = read;
  useLayoutEffect(() => bridge?.register(Symbol(label), label, () => latest.current(), priority), [bridge, label, priority]);
  return bridge?.open;
}
