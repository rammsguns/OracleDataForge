import SearchInput from "./SearchInput";
import { useEffect, useState } from 'react';
import { Clock3, Search, Trash2 } from 'lucide-react';
import { AI_TASKS } from '../utils/ai';
import { AI_PROMPT_HISTORY_EVENT, AI_PROMPT_LIMIT, aiConversations, clearAiPrompts, loadAiPrompts, removeAiConversation, type AiConversation, type AiPromptEntry } from '../utils/aiPromptHistory';
import { Btn, inputCls, Modal } from './ui';
import AiMarkdown from './AiMarkdown';

export default function AiPromptHistory({ storageKey, busy, onReuse, onReopen }: { storageKey: string; busy: boolean; onReuse: (entry: AiPromptEntry) => void; onReopen: (conversation: AiConversation) => void }) {
  const [archive, setArchive] = useState(() => loadAiPrompts(storageKey));
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [clearing, setClearing] = useState(false);
  useEffect(() => {
    const refresh = () => setArchive(loadAiPrompts(storageKey));
    const changed = (event: StorageEvent) => { if (event.key === storageKey || event.key?.startsWith(`${storageKey}:entry:`) || event.key?.startsWith(`${storageKey}:reply:`) || event.key === null) refresh(); };
    refresh();
    window.addEventListener(AI_PROMPT_HISTORY_EVENT, refresh);
    window.addEventListener('storage', changed);
    return () => { window.removeEventListener(AI_PROMPT_HISTORY_EVENT, refresh); window.removeEventListener('storage', changed); };
  }, [storageKey]);
  const filter = query.trim().toLowerCase();
  const conversations = aiConversations(archive.entries);
  const entries = conversations.filter(conversation => conversation.entries.some(entry => [entry.question, entry.response?.content ?? '', entry.objectName, entry.viewTitle, AI_TASKS.find(task => task.id === entry.action)!.label].some(value => value.toLowerCase().includes(filter))));
  const close = () => { setOpen(false); setClearing(false); };
  return <>
    <Btn onClick={() => setOpen(true)} title="Conversation history"><Clock3 size={12} />History{conversations.length ? ` (${conversations.length})` : ''}</Btn>
    {open && <Modal title="AI conversation history" onClose={close} width={860}>
      <div className="space-y-3">
        <p className="text-[12px] text-mute">Questions and AI replies are saved in this browser for this workspace account. History keeps up to {AI_PROMPT_LIMIT} exchanges within a 1,600,000-character text budget; older exchanges expire first. Replies may include sensitive database information. Attached source and raw view snapshots or evidence are excluded.</p>
        {!archive.persisted && <p role="status" className="text-[12px] text-warn">Browser storage is unavailable or full. Recent changes are kept for this page only.</p>}
        <div className="flex flex-wrap items-center gap-2">
          <label className="flex items-center gap-2 flex-1 min-w-40"><Search size={14} /><SearchInput historyKey="ai-prompt-history" autoFocus aria-label="Search AI history" className={`${inputCls} w-full`} placeholder="Search questions, answers, tasks, objects…" value={query} onChange={event => setQuery(event.target.value)} /></label>
          <Btn disabled={!archive.entries.length} onClick={() => setClearing(true)}><Trash2 size={12} />Clear history</Btn>
        </div>
        {clearing && <div className="rounded border border-bdr p-3 space-y-2 text-[12px]">
          <p>Delete all saved conversations and prompts for this account in this browser?</p>
          <div className="flex flex-wrap gap-2"><Btn variant="danger" onClick={() => { clearAiPrompts(storageKey); setClearing(false); }}>Delete all history</Btn><Btn onClick={() => setClearing(false)}>Keep history</Btn></div>
        </div>}
        <p className="text-[11px] text-mute">Reopen restores saved messages for a follow-up using your current connection, with source and snapshot attachments turned off. Earlier evidence may be stale. Reuse prompt starts a fresh conversation with the latest question. Neither option sends a request until you click Ask.</p>
        <div className="space-y-2" aria-label="Saved AI conversations">
          {!entries.length && <p className="text-[12px] py-6 text-center text-mute">{archive.entries.length ? 'No matching conversations.' : 'No saved history yet. Questions and answers appear here when you send them.'}</p>}
          {entries.map(conversation => {
            const first = conversation.entries[0], latest = conversation.entries[conversation.entries.length - 1];
            return <article key={conversation.id} className="rounded border border-bdrsoft bg-panel2 p-3 min-w-0">
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-mute"><time dateTime={latest.createdAt}>{new Date(latest.createdAt).toLocaleString()}</time><span className="text-accenthi">{AI_TASKS.find(task => task.id === latest.action)!.label}</span>{latest.viewTitle && <span className="break-all">{latest.viewTitle}</span>}<span>{conversation.entries.length} exchange{conversation.entries.length === 1 ? '' : 's'}</span></div>
              {latest.objectName && <p className="font-mono text-[11px] mt-1 break-all">{latest.objectName}</p>}
              <p className="whitespace-pre-wrap break-words text-[12px] my-2 max-h-32 overflow-auto">{first.question}</p>
              {conversation.turns.length ? <details className="my-3 text-[12px]">
                <summary className="cursor-pointer text-accenthi">View saved conversation · {conversation.turns.length} messages</summary>
                <div className="max-h-80 overflow-auto space-y-3 mt-2" aria-label="Saved conversation transcript">{conversation.turns.map(turn => <div key={turn.id} className="border-l-2 border-bdr pl-3 min-w-0"><p className="text-[11px] text-mute mb-1">{turn.role === 'user' ? 'You' : 'Strata Local'}{turn.state && turn.state !== 'complete' ? ` · ${turn.state}` : ''}</p><AiMarkdown text={turn.content || '(No answer text saved)'} /></div>)}</div>
              </details> : <p className="text-[11px] text-mute mb-2">Prompt only · replies from before conversation history was added are unavailable.</p>}
              <div className="flex flex-wrap gap-2">{!!conversation.turns.length && <Btn disabled={busy} variant="outline" onClick={() => { onReopen(conversation); close(); }}>Reopen conversation</Btn>}<Btn disabled={busy} onClick={() => { onReuse(latest); close(); }}>Reuse prompt</Btn><Btn onClick={() => removeAiConversation(storageKey, conversation.id)} aria-label={`Delete saved conversation: ${first.question.slice(0, 120)}${latest.objectName ? ` · ${latest.objectName}` : ''} · ${new Date(latest.createdAt).toLocaleString()}`}><Trash2 size={12} />Delete</Btn></div>
            </article>;
          })}
        </div>
      </div>
    </Modal>}
  </>;
}
