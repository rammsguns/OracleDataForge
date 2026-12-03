import { ArrowDown, ArrowUp } from "lucide-react";
import { useMemo, useRef, useState } from "react";
import { diffLineArrays } from "../utils/lineDiff";

type DiffSource = { label: string; source: string };
type SourceLine = { number: number; text: string };
type ComparisonRow = {
  before?: SourceLine;
  after?: SourceLine;
  change?: number;
};

const CONTEXT_LINES = 3;
const navButton = "rounded border border-bdr px-2 py-1 text-soft hover:border-accent/60 hover:bg-panel3 disabled:opacity-40 disabled:hover:bg-transparent";

function compareSources(before: string, after: string, ignoreIndentation: boolean) {
  const beforeLines = before ? before.split("\n") : [];
  const afterLines = after ? after.split("\n") : [];
  const { lines, groupedChanges } = ignoreIndentation
    ? diffLineArrays(beforeLines.map(line => line.trimStart()), afterLines.map(line => line.trimStart()))
    : diffLineArrays(beforeLines, afterLines);

  const rows: ComparisonRow[] = [];
  const changeStarts: number[] = [];
  let oldLine = 0;
  let newLine = 0;
  let additions = 0;
  let deletions = 0;
  let index = 0;
  while (index < lines.length) {
    if (lines[index].kind === "same") {
      rows.push({
        before: { number: oldLine + 1, text: beforeLines[oldLine++] },
        after: { number: newLine + 1, text: afterLines[newLine++] },
      });
      index++;
      continue;
    }

    const change = changeStarts.length;
    changeStarts.push(rows.length);
    const removed: SourceLine[] = [];
    const added: SourceLine[] = [];
    while (index < lines.length && lines[index].kind !== "same") {
      if (lines[index++].kind === "del") removed.push({ number: oldLine + 1, text: beforeLines[oldLine++] });
      else added.push({ number: newLine + 1, text: afterLines[newLine++] });
    }
    additions += added.length;
    deletions += removed.length;
    for (let i = 0; i < Math.max(removed.length, added.length); i++) {
      rows.push({ before: removed[i], after: added[i], change });
    }
  }
  return { rows, changeStarts, additions, deletions, groupedChanges };
}

function changedRange(text: string, other: string) {
  let start = 0;
  let end = text.length;
  let otherEnd = other.length;
  while (start < end && start < otherEnd && text[start] === other[start]) start++;
  while (start < end && start < otherEnd && text[end - 1] === other[otherEnd - 1]) {
    end--;
    otherEnd--;
  }
  return [start, end];
}

function DiffCell({ line, other, side, changed }: { line?: SourceLine; other?: SourceLine; side: "before" | "after"; changed: boolean }) {
  const deleted = side === "before";
  const tone = changed && line ? (deleted ? "bg-err/10 text-err" : "bg-ok/10 text-ok") : "text-soft";
  const [start, end] = changed && line && other ? changedRange(line.text, other.text) : [0, 0];
  return (
    <div className={`flex min-w-0 ${tone} ${deleted ? "border-r border-bdrsoft" : ""}`}>
      <span className="flex w-14 shrink-0 select-none justify-end gap-1 border-r border-bdrsoft pr-2 tabular-nums" aria-label={line ? `${changed ? (deleted ? "Removed line" : "Added line") : "Line"} ${line.number}` : undefined}>
        {changed && line && <span aria-hidden="true">{deleted ? "−" : "+"}</span>}
        <span className="text-mute">{line?.number}</span>
      </span>
      {line && <code className="min-w-0 px-2 whitespace-pre-wrap [overflow-wrap:anywhere]">
        {end > start ? <>{line.text.slice(0, start)}<mark className={`rounded-[2px] text-inherit ${deleted ? "bg-err/25" : "bg-ok/25"}`}>{line.text.slice(start, end)}</mark>{line.text.slice(end)}</> : line.text || " "}
      </code>}
    </div>
  );
}

export default function SideBySideDiff({ before, after, label }: { before: DiffSource; after: DiffSource; label: string }) {
  const [filter, setFilter] = useState<"all" | "context" | "changes">("context");
  const [ignoreIndentation, setIgnoreIndentation] = useState(false);
  const [activeChange, setActiveChange] = useState(-1);
  const viewport = useRef<HTMLDivElement>(null);
  const comparison = useMemo(() => compareSources(before.source, after.source, ignoreIndentation), [before.source, after.source, ignoreIndentation]);
  const { rows, changeStarts, additions, deletions, groupedChanges } = comparison;

  const visibleRows = useMemo(() => {
    if (filter === "all") return rows.map((row, index) => ({ row, index, skipped: 0 }));
    const context = filter === "context" ? CONTEXT_LINES : 0;
    const visible = [];
    let nextVisible = 0;
    for (let i = 0; i < rows.length; i++) {
      if (rows[i].change === undefined) continue;
      const first = Math.max(0, i - context, nextVisible);
      const last = Math.min(rows.length, i + context + 1);
      for (let j = first; j < last; j++) visible.push({ row: rows[j], index: j, skipped: j === first ? first - nextVisible : 0 });
      nextVisible = Math.max(nextVisible, last);
    }
    return visible;
  }, [rows, filter]);

  function jumpTo(index: number) {
    const row = viewport.current?.querySelector(`[data-diff-row="${changeStarts[index]}"]`);
    row?.scrollIntoView({ block: "center" });
    setActiveChange(index);
  }

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-2 border-b border-bdrsoft bg-panel2 px-3 py-2 text-[11px]">
        <label className="flex items-center gap-1.5 text-mute">
          Show
          <select className="rounded border border-bdr bg-panel px-1 py-0.5 text-soft" value={filter} onChange={e => setFilter(e.target.value as typeof filter)}>
            <option value="context">Changes with context</option>
            <option value="changes">Changes only</option>
            <option value="all">All lines</option>
          </select>
        </label>
        <label className="flex items-center gap-1.5 text-soft" title="Ignore changes to leading whitespace when matching lines">
          <input type="checkbox" checked={ignoreIndentation} onChange={e => { setIgnoreIndentation(e.target.checked); setActiveChange(-1); }} />
          Ignore indentation
        </label>
        <div className="ml-auto flex items-center gap-1.5">
          <button type="button" className={navButton} aria-label="Previous change" title="Previous change" disabled={activeChange < 1} onClick={() => jumpTo(activeChange - 1)}><ArrowUp size={13} /></button>
          <button type="button" className={navButton} aria-label="Next change" title="Next change" disabled={activeChange + 1 >= changeStarts.length} onClick={() => jumpTo(activeChange + 1)}><ArrowDown size={13} /></button>
          <span className="min-w-16 text-right tabular-nums text-mute" aria-live="polite">
            {activeChange >= 0 ? `${activeChange + 1} of ${changeStarts.length}` : `${changeStarts.length} ${changeStarts.length === 1 ? "change" : "changes"}`}
          </span>
        </div>
      </div>
      <div className="grid shrink-0 grid-cols-2 border-b border-bdrsoft bg-panel2 text-[11px] font-semibold text-soft">
        <div className="border-r border-bdrsoft px-3 py-1.5">{before.label} <span className="ml-1 font-normal text-err">−{deletions}</span></div>
        <div className="px-3 py-1.5">{after.label} <span className="ml-1 font-normal text-ok">+{additions}</span></div>
      </div>
      {groupedChanges && <div className="shrink-0 border-b border-bdrsoft px-3 py-1 text-[11px] text-mute">Large sections without reliable line matches are shown as whole replacements.</div>}
      <div ref={viewport} className="min-h-0 flex-1 overflow-auto font-mono text-[11.5px] leading-relaxed" tabIndex={0} role="region" aria-label={label}>
        {changeStarts.length === 0 && <p className="p-3 font-sans text-mute" role="status">{ignoreIndentation ? "No line changes with indentation ignored" : "No line changes"}</p>}
        {visibleRows.map(({ row, index, skipped }) => (
          <div key={index}>
            {skipped > 0 && <div className="border-y border-bdrsoft bg-panel2 px-3 font-sans text-[10.5px] text-mute">{skipped} matching {skipped === 1 ? "line" : "lines"} hidden</div>}
            <div data-diff-row={index} className={`grid grid-cols-2 ${row.change !== undefined && row.change === activeChange ? "bg-accentdim" : ""}`}>
              <DiffCell line={row.before} other={row.after} side="before" changed={row.change !== undefined} />
              <DiffCell line={row.after} other={row.before} side="after" changed={row.change !== undefined} />
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
