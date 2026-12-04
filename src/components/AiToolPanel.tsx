import { useMemo, useRef, useState, type ReactNode } from 'react';
import { Bot, RefreshCw, X } from 'lucide-react';
import type { Tab } from '../types';
import { useStudio } from '../state/store';
import { AiContext, type AiContextBridge, type AiViewEvidence } from '../state/aiContext';
import { AI_IDE_FEATURES, aiSnapshot, type AiViewContext } from '../utils/aiWorkspace';
import type { AiTask } from '../utils/ai';
import { parseOwnedObject } from '../utils/ownedObject';
import AiAssistant from './AiAssistant';
import { Btn } from './ui';

interface Capture { view: AiViewContext; source: string; objectName: string; connectionId: string; database: boolean; task: AiTask; question: string }

/** A boundary per open tab keeps editors mounted and discussions isolated. */
export default function AiToolPanel({ tab, children }: { tab: Tab; children: ReactNode }) {
  const s = useStudio();
  const feature = AI_IDE_FEATURES.find(feature => feature.kind === tab.kind)!;
  const [capture, setCapture] = useState<Capture | null>(null);
  const [taskSelection, setTaskSelection] = useState(0);
  const [open, setOpen] = useState(false);
  const readers = useRef(new Map<symbol, { label: string; read: () => AiViewEvidence; priority: number }>());
  const live = useRef({ s, tab, feature }); live.current = { s, tab, feature };
  const takeSnapshot = (task?: AiTask, question = ''): Capture => {
    const { s, tab, feature } = live.current;
    const owned = tab.kind === 'object' && tab.payload ? parseOwnedObject(tab.payload) : null;
    const needsSelection = ['compare', 'migration', 'history', 'admin', 'repository'].includes(tab.kind);
    let connectionId = needsSelection ? '' : owned?.connId ?? tab.connectionId ?? s.activeConnId;
    let objectName = owned ? `"${owned.owner.replace(/"/g, '""')}"."${owned.name.replace(/"/g, '""')}"` : feature.object ? tab.payload ?? '' : '';
    let source = '', database = !needsSelection;
    const sections: Record<string, unknown> = {};
    for (const entry of [...readers.current.values()].sort((a, b) => a.priority - b.priority)) {
      const evidence = entry.read();
      sections[entry.label] = evidence.data;
      if (evidence.connectionId !== undefined) connectionId = evidence.connectionId;
      if (evidence.objectName !== undefined) objectName = evidence.objectName;
      if (evidence.source !== undefined) source = evidence.source;
      if (evidence.database !== undefined) database = evidence.database;
    }
    return { view: { feature: feature.kind, title: tab.title.slice(0, 200), capturedAt: new Date().toISOString(), snapshot: aiSnapshot(sections) },
      source, objectName, connectionId, database, task: task ?? feature.task, question };
  };
  const snapshotRef = useRef(takeSnapshot); snapshotRef.current = takeSnapshot;
  const bridge = useMemo<AiContextBridge>(() => ({
    register: (id, label, read, priority) => { readers.current.set(id, { label, read, priority }); return () => { readers.current.delete(id); }; },
    open: (task, question) => {
      setCapture(snapshotRef.current(task, question));
      setTaskSelection(selection => selection + 1);
      setOpen(true);
    },
  }), []);
  const ownedConnection = tab.kind === 'object' && tab.payload ? parseOwnedObject(tab.payload)?.connId : undefined;
  const target = s.connections.find(c => c.id === (capture?.connectionId || ownedConnection || tab.connectionId || s.activeConnId));
  // Do not retain another identity's/connection's discussion when a tool follows global selection.
  const identity = JSON.stringify([s.session, s.accessRole, ownedConnection || tab.connectionId || s.activeConnId, target?.id, target?.host, target?.port, target?.user, target?.database, target?.authMode, target?.walletId, target?.role, target?.readOnly]);
  const capturedIdentity = useRef(identity);
  const current = capturedIdentity.current === identity;
  if (!current) { capturedIdentity.current = identity; if (capture) setCapture(null); if (open) setOpen(false); }

  return <AiContext.Provider value={bridge}><div className="h-full min-h-0 flex flex-col min-w-0">
    <div className="shrink-0 flex flex-wrap items-center gap-2 px-3 py-1 border-b border-bdrsoft bg-panel2 text-[11px]">
      <span className="text-mute">{feature.title}</span>
      <Btn className="ml-auto" variant="outline" onClick={() => { if (open) setOpen(false); else if (capture) setOpen(true); else bridge.open(); }} aria-expanded={open && current}><Bot size={13} />Ask AI</Btn>
    </div>
    <div className="flex flex-1 min-h-0 min-w-0 flex-col xl:flex-row">
      <div className={`flex-1 min-w-0 min-h-0 overflow-hidden ${open && current ? 'hidden xl:block' : ''}`}>{children}</div>
      {capture && current && <aside hidden={!open} className={`${open ? 'flex' : 'hidden'} flex-col min-w-0 shrink-0 xl:border-l border-bdr w-full xl:w-[min(48%,48rem)] h-full`} aria-label={`AI for ${feature.title}`}>
        <div className="shrink-0 flex flex-wrap items-center gap-2 p-2 bg-accentdim text-[11px]">
          <span className="text-accenthi">{capture.view.title} · {new Date(capture.view.capturedAt).toLocaleTimeString()}</span>
          <Btn className="ml-auto" title="Capture the current selection and loaded results; keeps the conversation" onClick={() => setCapture(takeSnapshot(capture.task, capture.question))}><RefreshCw size={12} />Use latest view</Btn>
          <button type="button" className="p-1 text-mute hover:text-ink" onClick={() => setOpen(false)} aria-label="Close tool AI"><X size={15} /></button>
        </div>
        <div className="flex-1 min-h-0"><AiAssistant viewContext={capture.view} source={capture.source} objectName={capture.objectName} connectionId={capture.connectionId} initialDatabase={capture.database} initialAction={capture.task} initialQuestion={capture.question} taskSelection={taskSelection} /></div>
      </aside>}
    </div>
  </div></AiContext.Provider>;
}
