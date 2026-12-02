import { useEffect, useRef, useState } from 'react';
import { Bot, Copy, Download, FileText, RefreshCw, Send, Settings, Square, Trash2 } from 'lucide-react';
import { useStudio } from '../state/store';
import { AI_TASKS, aiHistory, conversationMarkdown, type AiTask, type AiTurn } from '../utils/ai';
import { sseParser } from '../utils/assist';
import { copyText } from '../utils/clipboard';
import { download } from '../utils/sql';
import { Btn, inputCls } from './ui';
import AiMarkdown from './AiMarkdown';
import AiSettings from './AiSettings';
import AiTelemetry from './AiTelemetry';
import AiPromptHistory from './AiPromptHistory';
import { aiPromptHistoryKey, saveAiResponse, startAiExchange, type AiConversation } from '../utils/aiPromptHistory';
import type { AiRunMetrics } from '../utils/aiMetrics';
import { validAiIdeAction, type AiIdeAction, type AiViewContext } from '../utils/aiWorkspace';

interface Capabilities { enabled: boolean; ready: boolean; model?: string; detail: string; databaseTools: boolean; contextWindowTokens?: number; limits?: { contextBudgetChars: number; maxOutputTokens: number; timeoutMs: number } }
interface Props { compact?: boolean; source?: string; objectName?: string; connectionId?: string; initialAction?: AiTask; initialDatabase?: boolean; initialQuestion?: string; viewContext?: AiViewContext; taskSelection?: number }
let turnSequence = 0;
export default function AiAssistant({ compact = false, source = '', objectName = '', connectionId, initialAction = 'chat', initialDatabase = true, initialQuestion = '', viewContext, taskSelection }: Props) {
  const s = useStudio();
  const promptHistoryKey = aiPromptHistoryKey(s.session);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [caps, setCaps] = useState<Capabilities | null>(null);
  const [action, setAction] = useState<AiTask>(initialAction);
  const [question, setQuestion] = useState(initialQuestion);
  const [object, setObject] = useState(objectName);
  const [attachSource, setAttachSource] = useState(!!source && source.length <= 64000);
  const [useDatabase, setUseDatabase] = useState(initialDatabase && s.accessRole !== 'Analyst');
  const [chosenConnectionId, setChosenConnectionId] = useState('');
  const [attachView, setAttachView] = useState(true);
  const [turns, setTurns] = useState<AiTurn[]>([]);
  const [reopened, setReopened] = useState(false);
  const [busy, setBusy] = useState(false), [status, setStatus] = useState(''), [error, setError] = useState('');
  const [checking, setChecking] = useState(false);
  const controller = useRef<AbortController | null>(null);
  const statusController = useRef<AbortController | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const mounted = useRef(false);
  const conversation = useRef<{ key: string; id: string } | null>(null);
  const reply = useRef<AiTurn | null>(null);
  const saving = useRef<{ key: string; id: string; timer: ReturnType<typeof setTimeout> | null; warned: boolean } | null>(null);
  const proposalConnectionId = connectionId === '' ? chosenConnectionId : connectionId ?? s.activeConnId;
  const targetId = s.accessRole === 'Analyst' || !useDatabase ? '' : proposalConnectionId;
  const target = s.connections.find(item => item.id === proposalConnectionId);
  const scope = JSON.stringify([proposalConnectionId, target?.host, target?.port, target?.user, target?.database, target?.authMode, target?.walletId, target?.role, target?.readOnly, s.accessRole, s.session]);
  const scopeRef = useRef(scope); scopeRef.current = scope;
  const persistReply = (notify = true) => {
    const record = saving.current, answer = reply.current;
    if (!record || !answer) return;
    if (record.timer) clearTimeout(record.timer);
    record.timer = null;
    const result = saveAiResponse(record.key, record.id, { content: answer.content, state: answer.state ?? 'error' });
    if (!result.persisted && !record.warned && notify && mounted.current) {
      record.warned = true;
      s.toast('info', 'AI history could not be saved to browser storage; kept for this page only.');
    }
  };
  const interrupt = () => {
    controller.current?.abort(); controller.current = null;
    if (reply.current?.state === 'streaming') reply.current = { ...reply.current, state: 'cancelled' };
    persistReply(false);
    saving.current = null; reply.current = null;
  };
  const refresh = async () => {
    statusController.current?.abort(); const abort = new AbortController(); statusController.current = abort;
    setChecking(true);
    try {
      const response = await fetch('/api/ai/capabilities', { signal: abort.signal });
      if (!response.ok) throw new Error(`AI status HTTP ${response.status}`);
      const result = await response.json(); if (!abort.signal.aborted) setCaps(result);
    } catch (cause) { if (!abort.signal.aborted) setError((cause as Error).message); }
    finally { if (!abort.signal.aborted) setChecking(false); }
  };
  useEffect(() => { mounted.current = true; void refresh(); return () => { mounted.current = false; interrupt(); statusController.current?.abort(); }; }, []);
  useEffect(() => {
    interrupt(); conversation.current = null;
    setTurns([]); setBusy(false); setStatus(''); setError(''); setReopened(false);
  }, [scope]);
  useEffect(() => { setObject(objectName); }, [objectName, taskSelection]);
  useEffect(() => { setAction(initialAction); }, [initialAction, taskSelection]);
  useEffect(() => { setQuestion(initialQuestion); }, [initialQuestion]);
  useEffect(() => {
    const area = scrollRef.current;
    if (area && area.scrollHeight - area.scrollTop - area.clientHeight < 200) area.scrollTop = area.scrollHeight;
  }, [turns, status]);
  const updateTurn = (id: string, update: (turn: AiTurn) => AiTurn) => {
    if (reply.current?.id !== id) return;
    const next = update(reply.current); reply.current = next;
    setTurns(previous => previous.map(turn => turn.id === id ? next : turn));
    const record = saving.current;
    if (!record) return;
    if (next.state !== 'streaming') persistReply();
    else if (!record.timer) record.timer = setTimeout(() => persistReply(), 500);
  };
  const ask = async () => {
    if (busy || !caps?.ready) return;
    const includeSource = attachSource && source.length <= 64000;
    const hint = AI_TASKS.find(task => task.id === action)!.hint;
    const prompt = question.trim() || (attachView && viewContext ? `${hint} Focus on the attached ${viewContext.title} snapshot and selected item.` : action === 'document' ? `Document ${object || 'the supplied source'} in detail.` : hint);
    if (!question.trim() && !object.trim() && !(includeSource && source) && !(attachView && viewContext)) { setError('Enter a question, object name, or attach source.'); return; }
    if (useDatabase && s.accessRole !== 'Analyst' && !targetId) { setError('Select a connection or turn off database evidence for a general question.'); return; }
    if (targetId && target?.status !== 'connected') { setError('Reconnect the selected connection before requesting database evidence, or turn off Database evidence for general help.'); return; }
    const abort = new AbortController(); controller.current = abort; const requestScope = scope;
    const id = `ai-${++turnSequence}`;
    const answer: AiTurn = { id, role: 'assistant', content: '', state: 'streaming', evidence: [] };
    reply.current = answer; saving.current = null;
    if (promptHistoryKey) {
      const saved = startAiExchange(promptHistoryKey, { question: prompt, action, objectName: object, viewTitle: viewContext?.title ?? '' }, conversation.current?.key === promptHistoryKey ? conversation.current.id : undefined);
      if (saved.entry) {
        conversation.current = { key: promptHistoryKey, id: saved.entry.conversationId! };
        saving.current = { key: promptHistoryKey, id: saved.entry.id, timer: null, warned: !saved.archive.persisted };
      }
      if (!saved.archive.persisted) s.toast('info', 'AI history could not be saved to browser storage; kept for this page only.');
    }
    const history = aiHistory(turns);
    setTurns(previous => [...previous, { id: `${id}-user`, role: 'user', content: `[${AI_TASKS.find(task => task.id === action)!.label}] ${prompt}${object ? `\nObject: ${object}` : ''}${includeSource && source ? '\n(Selected source attached)' : ''}${attachView && viewContext ? `\n(View snapshot: ${viewContext.title}, ${viewContext.capturedAt})` : ''}` }, answer]);
    setBusy(true); setError(''); setStatus('Waiting for local Strata…'); setQuestion('');
    let terminal = false;
    try {
      const response = await fetch('/api/ai/chat', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: abort.signal,
        body: JSON.stringify({ action, question: prompt, connectionId: targetId, objectName: object, source: includeSource ? source : '', history, ...(attachView && viewContext ? { viewContext } : {}) }),
      });
      if (!response.ok) { const payload = await response.json().catch(() => ({})); throw new Error(payload.error ?? `AI HTTP ${response.status}`); }
      if (!response.body) throw new Error('AI returned no response stream.');
      const feed = sseParser(({ event, data }) => {
        if (abort.signal.aborted || scopeRef.current !== requestScope || !mounted.current) return;
        if (event === 'start') setStatus(`Answering with ${String(data.model)}…`);
        if (event === 'status') setStatus(String(data.text));
        if (event === 'delta') updateTurn(id, turn => ({ ...turn, content: turn.content + String(data.text ?? '') }));
        if (event === 'tool') setStatus(`${data.status === 'proposing' ? 'Suggesting' : 'Reading'} ${String(data.name).replace(/_/g, ' ')}…`);
        if (event === 'evidence') updateTurn(id, turn => ({ ...turn, evidence: [...turn.evidence ?? [], { name: String(data.name), content: String(data.content) }] }));
        if (event === 'metrics') updateTurn(id, turn => ({ ...turn, metrics: data as unknown as AiRunMetrics }));
        if (event === 'ide-action' && validAiIdeAction(data, s.accessRole)) updateTurn(id, turn => ({ ...turn, ideActions: [...turn.ideActions ?? [], data] }));
        if (event === 'error') { terminal = true; setError(String(data.message)); updateTurn(id, turn => ({ ...turn, state: 'error' })); }
        if (event === 'done') { terminal = true; updateTurn(id, turn => ({ ...turn, state: data.outcome === 'complete' ? 'complete' : 'incomplete' })); if (data.detail) setError(String(data.detail)); }
      });
      const reader = response.body.getReader(), decoder = new TextDecoder();
      try { while (true) { const part = await reader.read(); if (part.done) break; feed(decoder.decode(part.value, { stream: true })); } feed(decoder.decode()); }
      finally { reader.releaseLock(); }
      if (!abort.signal.aborted && !terminal) throw new Error('The response ended early. This answer is incomplete.');
    } catch (cause) {
      if (!abort.signal.aborted && mounted.current && scopeRef.current === requestScope) { setError((cause as Error).message); updateTurn(id, turn => ({ ...turn, state: 'error' })); }
    } finally {
      if (controller.current === abort && mounted.current) { persistReply(); saving.current = null; reply.current = null; controller.current = null; setBusy(false); setStatus(''); }
    }
  };
  const cancel = () => {
    interrupt(); setBusy(false); setStatus('Cancelled');
    setTurns(previous => previous.map(turn => turn.state === 'streaming' ? { ...turn, state: 'cancelled' } : turn));
  };
  useEffect(() => {
    // React cleanup is not guaranteed when the browser reloads or closes the page.
    const leaving = () => {
      interrupt(); setBusy(false); setStatus('');
      setTurns(previous => previous.map(turn => turn.state === 'streaming' ? { ...turn, state: 'cancelled' } : turn));
    };
    window.addEventListener('pagehide', leaving);
    return () => window.removeEventListener('pagehide', leaving);
  }, []);
  const freshConversation = () => { conversation.current = null; setTurns([]); setError(''); setStatus(''); setReopened(false); };
  const reopenConversation = (saved: AiConversation) => {
    if (busy || !promptHistoryKey) return;
    const latest = saved.entries[saved.entries.length - 1];
    conversation.current = { key: promptHistoryKey, id: saved.id };
    setTurns(saved.turns); setAction(latest.action); setObject(latest.objectName); setQuestion('');
    setAttachSource(false); setAttachView(false); setError(''); setStatus(''); setReopened(true);
  };
  const openCode = s.accessRole === 'Analyst' ? undefined : (code: string) => {
    if (connectionId === '' && !proposalConnectionId) { s.toast('error', 'Choose an AI connection before opening a SQL proposal.'); return; }
    // Generated code enters a fresh worksheet and keeps its ordinary execution guards.
    s.openSqlWorksheet(code, 'AI proposal', proposalConnectionId || undefined);
    s.toast('info', 'AI proposal opened in a new worksheet. Review before running.');
  };
  const openFeature = (action: AiIdeAction) => {
    if (!validAiIdeAction(action, s.accessRole)) return;
    if (!['history', 'compare', 'migration', 'repository', 'admin'].includes(action.kind) && !proposalConnectionId) { s.toast('error', 'Choose an AI connection before opening this database tool.'); return; }
    if (proposalConnectionId && !s.connections.some(c => c.id === proposalConnectionId)) { s.toast('error', 'The original connection no longer exists.'); return; }
    if (action.kind === 'worksheet') { s.openSqlWorksheet('', action.title, proposalConnectionId || undefined); return; }
    if (proposalConnectionId) s.setActiveConnId(proposalConnectionId);
    s.openTab(action.kind, action.title, action.payload);
  };
  const exportDocument = (turn: AiTurn) => download(`${(object || 'oracle-documentation').replace(/[^\w.-]/g, '_')}.md`, turn.content);
  return <section aria-label="AI assistant" className={`flex flex-col min-w-0 bg-panel text-soft ${compact ? 'border-b border-bdrsoft max-h-[62vh] min-h-64 shrink-0' : 'h-full'}`}>
    {settingsOpen && <AiSettings onClose={() => setSettingsOpen(false)} onSaved={() => { setCaps(null); void refresh(); s.toast("success", "AI settings saved"); }} />}
    <header className="flex flex-wrap items-center gap-2 border-b border-bdrsoft p-3 shrink-0">
      <Bot size={18} className="text-accenthi" /><strong className="text-ink">AI Assistant</strong><span className="rounded-full bg-accentdim text-accenthi px-2 py-0.5 text-[10px]">Strata Local</span>
      <span className={`h-2 w-2 rounded-full ${caps?.ready ? 'bg-ok' : 'bg-warn'}`} title={caps?.ready ? 'Ready' : 'Unavailable'} />
      <span className="text-[11px] text-mute break-all">{caps?.model}</span>
      {caps?.ready && <span className="text-[10px] text-mute">Context: {caps.contextWindowTokens?.toLocaleString() ?? 'not reported'} tokens{caps.limits ? ` · Output cap: ${caps.limits.maxOutputTokens.toLocaleString()}` : ''}</span>}
      <div className="ml-auto flex flex-wrap gap-1">{s.accessRole === 'Administrator' && <Btn disabled={busy} onClick={() => setSettingsOpen(true)} title="AI Settings"><Settings size={12} />Settings</Btn>}<Btn disabled={busy || checking} onClick={() => void refresh()} title="Refresh AI status"><RefreshCw size={12} />{checking ? 'Checking…' : 'Status'}</Btn>
        {promptHistoryKey && <AiPromptHistory key={promptHistoryKey} storageKey={promptHistoryKey} busy={busy} onReopen={reopenConversation} onReuse={entry => { freshConversation(); setQuestion(entry.question); setAction(entry.action); setObject(entry.objectName); }} />}
        <Btn disabled={!turns.length || busy} onClick={() => download('oracle-ai-conversation.md', conversationMarkdown(turns, target?.name ?? ''))} title="Export conversation"><Download size={12} />Export</Btn>
        <Btn disabled={busy || !turns.length} onClick={freshConversation} title="New conversation"><Trash2 size={12} />New</Btn></div>
    </header>
    {!caps?.ready && <div className="p-3 bg-panel2 text-[12px] border-b border-bdrsoft" role="status">{caps?.detail ?? 'Checking local Strata…'}<p className="text-mute mt-1">{s.accessRole === 'Administrator' ? 'Open Settings to configure the Strata API URL, API key and model.' : 'Ask a workspace administrator to check AI Settings.'}</p></div>}
    <div className="flex flex-wrap items-center gap-2 px-3 py-2 border-b border-bdrsoft text-[11px] shrink-0">
      <label className="flex gap-1.5 items-center"><input type="checkbox" checked={useDatabase && s.accessRole !== 'Analyst'} disabled={busy || s.accessRole === 'Analyst'} onChange={e => setUseDatabase(e.target.checked)} />Database evidence</label>
      {(useDatabase || connectionId === '') && s.accessRole !== 'Analyst' && <select aria-label="AI connection" className="bg-panel2 rounded border border-bdr px-2 py-1 max-w-60" value={proposalConnectionId} disabled={busy || !!connectionId} onChange={e => connectionId === '' ? setChosenConnectionId(e.target.value) : s.setActiveConnId(e.target.value)}><option value="">Select connection</option>{s.connections.map(connection => <option key={connection.id} value={connection.id}>{connection.name}</option>)}</select>}
      <span className="text-mute">{s.accessRole === 'Analyst' ? 'General questions and supplied text · no database tools' : connectionId === '' ? 'Choose a connection for IDE proposals · Database evidence controls fresh reads' : 'Metadata and source reads · scripts open for review'}</span>
    </div>
    {reopened && <p role="status" className="border-b border-bdrsoft bg-panel2 px-3 py-2 text-[11px] text-warn">Reopened saved conversation · Follow-ups use {targetId ? target?.name || 'the current connection' : 'general assistance without database evidence'}. Earlier answers may be stale. Source and snapshot attachments start off; reattach current context if needed. Only recent completed or output-limited exchanges are sent as model context.</p>}
    {viewContext && <details className="shrink-0 border-b border-bdrsoft px-3 py-2 text-[11px]">
      <summary className="cursor-pointer text-accenthi">View context · {viewContext.title}</summary>
      <label className="flex items-center gap-2 py-2"><input type="checkbox" disabled={busy} checked={attachView} onChange={event => setAttachView(event.target.checked)} />Attach this snapshot to the next question</label>
      <p className="text-mute">Captured {new Date(viewContext.capturedAt).toLocaleString()} · {viewContext.snapshot.length.toLocaleString()} chars · Results may have changed.</p>
      <pre className="mt-2 max-h-40 overflow-auto whitespace-pre-wrap break-all bg-bg p-2">{viewContext.snapshot}</pre>
    </details>}
    <div ref={scrollRef} className="overflow-y-auto overflow-x-hidden min-h-16 flex-1 p-3 space-y-4" aria-label="AI conversation" aria-busy={busy}>
      {!turns.length && <div className="max-w-3xl mx-auto py-3 space-y-3"><p className="font-semibold text-ink">What would you like to work on?</p><p className="text-[12px] text-mute">Ask about your database, build PL/SQL, investigate a slow query, or create a package document with API details and dependencies.</p><div className="flex flex-wrap gap-2">{AI_TASKS.filter(task => task.id !== 'chat' && !task.id.startsWith('package-')).map(task => <Btn key={task.id} variant="outline" onClick={() => setAction(task.id)}>{task.label}</Btn>)}</div></div>}
      {turns.map(turn => <article key={turn.id} className={`max-w-5xl mx-auto rounded-lg p-3 min-w-0 ${turn.role === 'user' ? 'bg-panel3 border border-bdrsoft' : 'bg-panel2'}`} aria-label={turn.role === 'user' ? 'Your question' : 'AI response'}>
        <div className="flex flex-wrap gap-2 items-center mb-2 text-[11px] text-mute"><strong className="text-accenthi">{turn.role === 'user' ? 'You' : 'Strata Local'}</strong>{turn.state && turn.state !== 'complete' && <span>{turn.state}</span>}
          {turn.role === 'assistant' && turn.content && turn.state !== 'streaming' && <div className="ml-auto flex gap-1"><Btn onClick={() => void copyText(turn.content).then(() => s.toast('success', 'Answer copied')).catch(() => s.toast('error', 'Could not copy answer'))}><Copy size={11} />Copy</Btn><Btn onClick={() => exportDocument(turn)}><FileText size={11} />Save .md</Btn></div>}</div>
        <AiMarkdown text={turn.content} onCode={openCode} disabled={busy || turn.state !== 'complete'} />
        {!!turn.ideActions?.length && <div className="mt-3 flex flex-wrap gap-2" aria-label="Suggested IDE tools">{turn.ideActions.map((action, i) => <Btn key={i} disabled={busy || turn.state !== 'complete'} onClick={() => openFeature(action)}>Open {action.title}</Btn>)}</div>}
        {turn.metrics && <AiTelemetry metrics={turn.metrics} active={turn.state === 'streaming'} />}
        {!!turn.evidence?.length && <details className="mt-3 text-[11px]"><summary className="cursor-pointer text-mute">Database evidence · {turn.evidence.length} reads</summary>{turn.evidence.map((item, i) => <details key={i} className="mt-2"><summary className="cursor-pointer">{item.name}</summary><pre className="whitespace-pre-wrap break-all max-h-56 overflow-auto bg-bg p-2">{item.content}</pre></details>)}</details>}
      </article>)}
    </div>
    <div className="border-t border-bdrsoft p-3 space-y-2 shrink-0 bg-panel2">
      <div className="flex flex-wrap gap-2"><select aria-label="AI task" className="rounded border border-bdr bg-panel px-2 py-1 text-[12px] max-w-full" value={action} disabled={busy} onChange={e => setAction(e.target.value as AiTask)}>{AI_TASKS.map(task => <option key={task.id} value={task.id}>{task.label}</option>)}</select>
        <input aria-label="AI object name" className={`${inputCls} flex-1 min-w-32`} value={object} maxLength={300} disabled={busy} onChange={e => setObject(e.target.value)} placeholder="Optional object: SCHEMA.PACKAGE_NAME" />
        {!!source && <label className="text-[11px] flex items-center gap-1"><input type="checkbox" disabled={busy || source.length > 64000} checked={attachSource && source.length <= 64000} onChange={e => setAttachSource(e.target.checked)} />{source.length > 64000 ? 'Source too large; use stored-source tools' : `Attach source (${source.length.toLocaleString()} chars)`}</label>}
      </div>
      <div className="flex gap-2 items-end"><textarea aria-label="AI question" value={question} maxLength={12000} disabled={busy} onChange={e => setQuestion(e.target.value)} onKeyDown={e => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); void ask(); } }} placeholder={AI_TASKS.find(task => task.id === action)!.hint} rows={compact ? 2 : 3} className={`${inputCls} flex-1 resize-y min-h-14 max-h-48`} />
        {busy ? <Btn variant="outline" onClick={cancel}><Square size={12} />Stop</Btn> : <Btn variant="primary" disabled={!caps?.ready} onClick={() => void ask()}><Send size={12} />Ask</Btn>}</div>
      <div role="status" className="text-[11px] text-mute">{status || (promptHistoryKey ? 'Ctrl+Enter to send · Questions and replies saved in History.' : 'Ctrl+Enter to send · Conversations stay in memory until your session loads.')}</div>
      {error && <p role="alert" className="text-[12px] text-err break-words">{error}</p>}
    </div>
  </section>;
}
