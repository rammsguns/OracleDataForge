import { Fragment } from 'react';
import { Btn } from './ui';

function inline(text: string) {
  return text.split(/(`[^`]+`|\*\*[^*]+\*\*)/g).map((part, i) => part.startsWith('`') ? <code key={i} className="rounded bg-panel3 px-1 font-mono">{part.slice(1, -1)}</code> : part.startsWith('**') ? <strong key={i}>{part.slice(2, -2)}</strong> : part);
}
/** React text nodes keep generated HTML/scripts inert. Code is always an explicit proposal. */
export default function AiMarkdown({ text, onCode, disabled = false }: { text: string; onCode?: (code: string) => void; disabled?: boolean }) {
  return <div className="space-y-2 break-words leading-relaxed text-[13px]">
    {text.split(/(```[^\n]*\n[\s\S]*?(?:```|$))/g).map((block, index) => {
      if (block.startsWith('```')) {
        const newline = block.indexOf('\n'), language = block.slice(3, newline).trim().toLowerCase();
        const code = block.slice(newline + 1).replace(/```$/, '').trimEnd();
        return <div key={index} className="rounded-md border border-bdrsoft min-w-0 overflow-hidden">
          <div className="flex items-center justify-between bg-panel3 px-3 py-1 text-[11px] text-mute"><span>{language || 'code'} · proposed</span>
            {onCode && ['sql', 'plsql', 'pls', 'oracle'].includes(language) && <Btn disabled={disabled} onClick={() => onCode(code)}>Open in worksheet</Btn>}</div>
          <pre className="overflow-x-auto whitespace-pre p-3 text-[12px] font-mono bg-bg max-h-96"><code>{code}</code></pre>
        </div>;
      }
      const lines = block.split('\n'); const nodes = [];
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (line.includes('|') && /^\s*\|?[ :|-]+\|[ :|-]*$/.test(lines[i + 1] ?? '')) {
          const cells = (value: string) => value.trim().replace(/^\||\|$/g, '').split('|').map(cell => cell.trim());
          const header = cells(line), rows: string[][] = []; i += 2;
          while (i < lines.length && lines[i].includes('|') && lines[i].trim()) rows.push(cells(lines[i++]));
          i--;
          nodes.push(<div key={i} className="overflow-x-auto"><table className="w-full text-left text-[12px] border-collapse"><thead><tr>{header.map((cell, j) => <th key={j} className="p-2 border border-bdr font-semibold bg-panel3">{inline(cell)}</th>)}</tr></thead><tbody>{rows.map((row, j) => <tr key={j}>{row.map((cell, k) => <td key={k} className="p-2 border border-bdrsoft align-top">{inline(cell)}</td>)}</tr>)}</tbody></table></div>);
        } else if (/^#{1,6}\s/.test(line)) nodes.push(<div role="heading" aria-level={Math.min(6, line.match(/^#+/)![0].length)} key={i} className="font-semibold text-ink pt-2">{inline(line.replace(/^#+\s/, ''))}</div>);
        else if (/^\s*([-*]|\d+\.)\s/.test(line)) nodes.push(<div key={i} className="pl-4">{inline(line)}</div>);
        else if (line.trim()) nodes.push(<p key={i} className="whitespace-pre-wrap">{inline(line)}</p>);
      }
      return <Fragment key={index}>{nodes}</Fragment>;
    })}
  </div>;
}
