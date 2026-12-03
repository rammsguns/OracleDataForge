import { FolderOpen, GitCompareArrows } from "lucide-react";
import { useId, useRef, useState } from "react";
import SideBySideDiff from "./SideBySideDiff";
import { Btn } from "./ui";

function TextInput({ label, value, onChange }: { label: string; value: string; onChange: (value: string) => void }) {
  const id = useId();
  const fileInput = useRef<HTMLInputElement>(null);
  const [reading, setReading] = useState(false);
  const [error, setError] = useState("");

  return (
    <div className="flex min-h-0 min-w-0 flex-col gap-1.5">
      <div className="flex flex-wrap items-center justify-between gap-x-2">
        <label htmlFor={id} className="text-xs font-semibold text-soft">{label}</label>
        <Btn variant="ghost" aria-label={`Open file for ${label.toLowerCase()}`} disabled={reading} onClick={() => fileInput.current?.click()}>
          <FolderOpen size={14} /> {reading ? "Opening…" : "Open file…"}
        </Btn>
        <input ref={fileInput} type="file" hidden onChange={async event => {
          const input = event.currentTarget;
          const file = input.files?.[0];
          input.value = "";
          if (!file) return;
          setError("");
          setReading(true);
          try {
            onChange((await file.text()).replace(/\r\n?/g, "\n"));
          } catch {
            setError(`Could not open ${file.name}.`);
          } finally {
            setReading(false);
          }
        }} />
      </div>
      <textarea
        id={id}
        className="min-h-0 w-full flex-1 resize-none rounded border border-bdr bg-panel px-2 py-1.5 font-mono text-xs text-ink focus-visible:outline-2 focus-visible:outline-accent"
        placeholder="Paste or type text"
        spellCheck={false}
        readOnly={reading}
        value={value}
        onChange={event => { setError(""); onChange(event.target.value); }}
      />
      {error && <p className="text-xs text-err" role="alert">{error}</p>}
    </div>
  );
}

export default function TextCompare() {
  const [sources, setSources] = useState({ left: "", right: "" });
  const [compared, setCompared] = useState<typeof sources | null>(null);

  return (
    <div className="flex h-full min-h-0 flex-col overflow-auto">
      <div className="grid h-[38%] min-h-32 max-h-64 shrink-0 grid-cols-2 gap-3 border-b border-bdrsoft bg-panel2 px-3 py-2">
        <TextInput label="Left text" value={sources.left} onChange={left => setSources(previous => ({ ...previous, left }))} />
        <TextInput label="Right text" value={sources.right} onChange={right => setSources(previous => ({ ...previous, right }))} />
      </div>
      <div className="flex shrink-0 items-center gap-3 border-b border-bdrsoft px-3 py-2">
        <Btn variant="primary" disabled={!sources.left && !sources.right} onClick={() => setCompared(sources)}>
          <GitCompareArrows size={14} /> Compare
        </Btn>
        {compared && compared !== sources && <span role="status" className="text-xs text-mute">Text changed. Compare again to update the results.</span>}
      </div>
      {compared === sources && (
        <SideBySideDiff
          before={{ label: "Left", source: compared.left }}
          after={{ label: "Right", source: compared.right }}
          label="Text comparison"
        />
      )}
    </div>
  );
}
