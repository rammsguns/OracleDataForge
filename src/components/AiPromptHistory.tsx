import { useEffect, useState } from 'react';
import { Clock3, Search, Trash2 } from 'lucide-react';
import { AI_TASKS } from '../utils/ai';
import { AI_PROMPT_HISTORY_EVENT, AI_PROMPT_LIMIT, clearAiPrompts, loadAiPrompts, removeAiPrompt, type AiPromptEntry } from '../utils/aiPromptHistory';
import { Btn, inputCls, Modal } from './ui';

export default function AiPromptHistory({ storageKey, busy, onReuse }: { storageKey: string; busy: boolean; onReuse: (entry: AiPromptEntry) => void }) {
  const [archive, setArchive] = useState(() => loadAiPrompts(storageKey));
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [clearing, setClearing] = useState(false);
  useEffect(() => {
    const refresh = () => setArchive(loadAiPrompts(storageKey));
    const changed = (event: StorageEvent) => { if (event.key === storageKey || event.key?.startsWith(`${storageKey}:entry:`) || event.key === null) refresh(); };
    refresh();
    window.addEventListener(AI_PROMPT_HISTORY_EVENT, refresh);
    window.addEventListener('storage', changed);
    return () => { window.removeEventListener(AI_PROMPT_HISTORY_EVENT, refresh); window.removeEventListener('storage', changed); };
  }, [storageKey]);
  const filter = query.trim().toLowerCase();
  const entries = archive.entries.filter(entry => [entry.question, entry.objectName, entry.viewTitle, AI_TASKS.find(task => task.id === entry.action)!.label].some(value => value.toLowerCase().includes(filter)));
  const close = () => { setOpen(false); setClearing(false); };
  return <>
    <Btn onClick={() => setOpen(true)} title="Prompt history"><Clock3 size={12} />History{archive.entries.length ? ` (${archive.entries.length})` : ''}</Btn>
    {open && <Modal title="AI prompt history" onClose={close} width={760}>
      <div className="space-y-3">
        <p className="text-[12px] text-mute">Up to {AI_PROMPT_LIMIT} recent prompts are saved in this browser for this workspace account, within a text storage limit. Attached source, view snapshots, and answers are not saved here.</p>
        {!archive.persisted && <p role="status" className="text-[12px] text-warn">Browser storage is unavailable or full. Recent changes are kept for this page only.</p>}
        <div className="flex flex-wrap items-center gap-2">
          <label className="flex items-center gap-2 flex-1 min-w-40"><Search size={14} /><input autoFocus aria-label="Search AI prompt history" className={`${inputCls} w-full`} placeholder="Search prompts, tasks, objects…" value={query} onChange={event => setQuery(event.target.value)} /></label>
          <Btn disabled={!archive.entries.length} onClick={() => setClearing(true)}><Trash2 size={12} />Clear history</Btn>
        </div>
        {clearing && <div className="rounded border border-bdr p-3 space-y-2 text-[12px]">
          <p>Delete all saved prompts for this account in this browser?</p>
          <div className="flex flex-wrap gap-2"><Btn variant="danger" onClick={() => { clearAiPrompts(storageKey); setClearing(false); }}>Delete all prompts</Btn><Btn onClick={() => setClearing(false)}>Keep history</Btn></div>
        </div>}
        <p className="text-[11px] text-mute">Reuse loads the question, task, and object for review. Your current connection and attachments apply. Click Ask to send.</p>
        <div className="space-y-2" aria-label="Saved AI prompts">
          {!entries.length && <p className="text-[12px] py-6 text-center text-mute">{archive.entries.length ? 'No matching prompts.' : 'No saved prompts yet. Questions appear here when you send them.'}</p>}
          {entries.map(entry => <article key={entry.id} className="rounded border border-bdrsoft bg-panel2 p-3 min-w-0">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-mute"><time dateTime={entry.createdAt}>{new Date(entry.createdAt).toLocaleString()}</time><span className="text-accenthi">{AI_TASKS.find(task => task.id === entry.action)!.label}</span>{entry.viewTitle && <span className="break-all">{entry.viewTitle}</span>}</div>
            {entry.objectName && <p className="font-mono text-[11px] mt-1 break-all">{entry.objectName}</p>}
            <p className="whitespace-pre-wrap break-words text-[12px] my-2 max-h-48 overflow-auto">{entry.question}</p>
            <div className="flex flex-wrap gap-2"><Btn disabled={busy} variant="outline" onClick={() => { onReuse(entry); close(); }}>Reuse prompt</Btn><Btn onClick={() => removeAiPrompt(storageKey, entry.id)} aria-label={`Delete saved prompt: ${entry.question.slice(0, 120)}${entry.objectName ? ` · ${entry.objectName}` : ''} · ${new Date(entry.createdAt).toLocaleString()}`}><Trash2 size={12} />Delete</Btn></div>
          </article>)}
        </div>
      </div>
    </Modal>}
  </>;
}
