import type { ButtonHTMLAttributes } from "react";
import {
  Braces,
  Cable,
  CalendarClock,
  ChevronDown,
  ChevronRight,
  Database,
  FileCode2,
  FolderOpen,
  FunctionSquare,
  GitBranch,
  Hash,
  Inbox,
  Link2,
  ListOrdered,
  Package,
  Share2,
  Sigma,
  Table2,
  Trash2,
  Users,
  Zap,
  Eye,
} from "lucide-react";
export const KIND_ICON: Record<string, React.ReactNode> = {
  object: <FileCode2 size={13} />,
  database: <Database size={13} />,
  table: <Table2 size={13} />,
  view: <Eye size={13} />,
  procedure: <FileCode2 size={13} />,
  function: <FunctionSquare size={13} />,
  package: <Package size={13} />,
  trigger: <Zap size={13} />,
  sequence: <Hash size={13} />,
  index: <ListOrdered size={13} />,
  synonym: <Link2 size={13} />,
  job: <CalendarClock size={13} />,
  user: <Users size={13} />,
  operator: <Sigma size={13} />,
  queue: <Inbox size={13} />,
  type: <Braces size={13} />,
  dblink: <Cable size={13} />,
  publicdblink: <Cable size={13} />,
  directory: <FolderOpen size={13} />,
  edition: <GitBranch size={13} />,
  xmlschema: <FileCode2 size={13} />,
  analyticview: <Eye size={13} />,
  graph: <Share2 size={13} />,
  recycle: <Trash2 size={13} />,
};


export function SchemaGroupHeader({ label, kind, count, open, ...props }: {
  label: string; kind: string; count?: number; open: boolean;
} & ButtonHTMLAttributes<HTMLButtonElement>) {
  return <button {...props} className="flex-1 min-w-0 flex items-center gap-1.5 pl-4 pr-1 py-1 text-[12px] font-semibold text-soft hover:text-ink" aria-expanded={open}>
    {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
    <span className={`desktop-object-icon object-${kind}`}>{KIND_ICON[kind]}</span>{label}
    {count != null && <span className="ml-auto flex items-center gap-1 text-[10px] font-normal"><span className="text-mute">{count}</span></span>}
  </button>;
}

export function SchemaObjectRow({ name, kind, disabledObject = false, invalid = false, tracked = false, rowCount, onOpenDdl, onClick, title, ...props }: {
  name: string; kind: string; disabledObject?: boolean; invalid?: boolean; tracked?: boolean; rowCount?: number;
  onOpenDdl?: () => void;
} & ButtonHTMLAttributes<HTMLButtonElement>) {
  return <button {...props}
    title={onOpenDdl ? [title, "Ctrl-click (⌘-click on Mac) to open DDL"].filter(Boolean).join("\n") : title}
    onClick={event => {
      if (onOpenDdl && (event.ctrlKey || event.metaKey)) {
        event.preventDefault();
        onOpenDdl();
      } else onClick?.(event);
    }}
    className="w-full flex items-center gap-2 pl-10 pr-2.5 py-[3px] text-[12px] text-soft hover:bg-panel2 hover:text-ink font-mono transition-colors">
    <span className={disabledObject ? "text-mute" : invalid ? "text-err" : tracked ? "text-ok" : "text-mute"}
      {...(disabledObject ? { role: "img", "aria-label": "disabled" } : invalid ? { role: "img", "aria-label": "invalid" } : {})}>{KIND_ICON[kind]}</span>
    <span className={`truncate${disabledObject ? " text-mute" : ""}`}>{name}</span>
    {rowCount != null && <span className="ml-auto text-[10px] text-mute font-sans">{Intl.NumberFormat("en", { notation: "compact" }).format(rowCount)}</span>}
  </button>;
}
