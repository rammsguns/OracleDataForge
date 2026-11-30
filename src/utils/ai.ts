import type { AiRunMetrics } from './aiMetrics.ts';
import type { AiIdeAction } from './aiWorkspace.ts';

export const AI_TASKS = [
  { id: 'chat', label: 'Ask anything', hint: 'Help with SQL, database design, administration, migrations, or any Oracle task.' },
  { id: 'explain', label: 'Explain code', hint: 'Explain this SQL or PL/SQL, including side effects and edge cases.' },
  { id: 'plsql', label: 'Write / review PL/SQL', hint: 'Write a routine, review a package, or fix a PL/SQL problem.' },
  { id: 'tune', label: 'Tune performance', hint: 'Analyze a SQL_ID, query, package, or current database performance.' },
  { id: 'document', label: 'Document an object', hint: 'Create technical documentation for a package, routine, table, or view.' },
  { id: 'troubleshoot', label: 'Troubleshoot', hint: 'Investigate an Oracle error, invalid object, or failed Scheduler job.' },
  { id: 'tests', label: 'Create tests', hint: 'Generate a test plan and test scripts for SQL or PL/SQL.' },
] as const;
export type AiTask = typeof AI_TASKS[number]['id'];
export interface AiTurn {
  id: string; role: 'user' | 'assistant'; content: string;
  state?: 'streaming' | 'complete' | 'incomplete' | 'cancelled' | 'error';
  evidence?: { name: string; content: string }[];
  metrics?: AiRunMetrics;
  ideActions?: AiIdeAction[];
}
export function aiHistory(turns: AiTurn[]): { role: 'user' | 'assistant'; content: string }[] {
  // Token-limited answers remain explicitly partial so users can continue them; failed/cancelled turns are omitted.
  const complete: { role: 'user' | 'assistant'; content: string }[] = [];
  for (let i = 0; i < turns.length - 1; i++) {
    if (turns[i].role === 'user' && turns[i + 1].role === 'assistant' && ['complete', 'incomplete'].includes(turns[i + 1].state ?? '')) {
      complete.push({ role: 'user', content: turns[i].content.slice(0, 12000) }, { role: 'assistant', content: (turns[i + 1].state === 'incomplete' ? '[INCOMPLETE: previous output limit reached; continue from this partial answer when requested]\n' : '') + (turns[i + 1].content.length > 16000 ? '[Earlier answer excerpt; full answer omitted for context budget]\n' + turns[i + 1].content.slice(-16000) : turns[i + 1].content) });
      i++;
    }
  }
  const recent = complete.slice(-6);
  while (JSON.stringify(recent).length > 60000) recent.splice(0, 2);
  return recent;
}
export function conversationMarkdown(turns: AiTurn[], target: string): string {
  return `# Oracle DataForge AI conversation\n\nTarget: ${target || 'General Oracle assistance'}\nProvider: Strata Local\n\n` + turns.map(turn => `## ${turn.role === 'user' ? 'You' : 'Strata Local'}${turn.state && turn.state !== 'complete' ? ` (${turn.state})` : ''}\n\n${turn.content}`).join('\n\n---\n\n');
}
