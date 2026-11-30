import { ownedObjectPayload } from "../utils/ownedObject";
import { useEffect, useState } from "react";
import { ChevronDown, ChevronRight, RefreshCcw } from "lucide-react";
import { useStudio } from "../state/store";
import { api } from "../utils/api";
import type { CompareObject } from "../utils/schemaCompare";
import { SchemaGroupHeader, SchemaObjectRow } from "./SchemaTree";
import { ContextMenu, Spinner } from "./ui";

const quote = (value: string) => `"${value.replace(/"/g, '""')}"`;
const literal = (value: string) => `'${value.replace(/'/g, "''")}'`;
const PAGE = 200;
const GROUPS = [
  ["TABLE", "Tables", "table"], ["VIEW", "Views", "view"], ["INDEX", "Indexes", "index"],
  ["PACKAGE", "Packages", "package"], ["PROCEDURE", "Procedures", "procedure"], ["FUNCTION", "Functions", "function"],
  ["OPERATOR", "Operators", "operator"], ["QUEUE", "Queues", "queue"], ["TRIGGER", "Triggers", "trigger"],
  ["TYPE", "Types", "type"], ["SEQUENCE", "Sequences", "sequence"], ["MATERIALIZED VIEW", "Materialized Views", "view"],
  ["SYNONYM", "Synonyms", "synonym"], ["DATABASE LINK", "Database Links", "dblink"], ["DIRECTORY", "Directories", "directory"],
  ["EDITION", "Editions", "edition"], ["XML SCHEMA", "XML Schemas", "xmlschema"], ["ANALYTIC VIEW", "Analytic Views", "analyticview"],
  ["JOB", "Scheduler", "job"], ["PROPERTY GRAPH", "Property Graph", "graph"],
];

function UserObjectGroup({ connId, owner, type, label, kind, search }: {
  connId: string; owner: string; type: string; label: string; kind: string; search: string;
}) {
  const s = useStudio();
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState<CompareObject | null>(null);
  const [menuPosition, setMenuPosition] = useState({ x: 0, y: 0 });
  const [objects, setObjects] = useState<CompareObject[]>();
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  const [shown, setShown] = useState(PAGE);
  useEffect(() => {
    if (!open) return;
    let current = true;
    setObjects(undefined); setError(""); setShown(PAGE);
    api.compareCatalog(connId, quote(owner), [type]).then(result => {
      if (current) setObjects(result.objects);
    }).catch((e: Error) => { if (current) setError(e.message); });
    return () => { current = false; };
  }, [connId, owner, type, open, revision]);
  useEffect(() => setShown(PAGE), [search]);
  const openObject = (object: CompareObject) => {
    const sql = ["TABLE", "VIEW", "MATERIALIZED VIEW"].includes(object.type)
      ? `SELECT * FROM ${quote(owner)}.${quote(object.name)};`
      : ["PROCEDURE", "FUNCTION", "PACKAGE", "PACKAGE BODY", "TRIGGER", "TYPE", "TYPE BODY", "JAVA SOURCE"].includes(object.type)
        ? `SELECT line, text FROM all_source\nWHERE owner = ${literal(owner)} AND name = ${literal(object.name)} AND type = ${literal(object.type)}\nORDER BY line;`
        : `SELECT * FROM all_objects\nWHERE owner = ${literal(owner)} AND object_name = ${literal(object.name)} AND object_type = ${literal(object.type)};`;
    s.openSqlWorksheet(sql, `${owner}.${object.name}`);
  };
  const query = search.trim().toLowerCase();
  const filtered = (objects ?? []).filter(object => owner.toLowerCase().includes(query) || object.name.toLowerCase().includes(query));
  return <div className="group/grp">
    {selected && <ContextMenu {...menuPosition} onClose={() => setSelected(null)} items={[
      { label: "Show DDL / Source…", action: () => s.openTab("object", `${owner}.${selected.name} (${selected.type})`, ownedObjectPayload({ connId, owner, name: selected.name, type: selected.type })) },
      { label: "Open query", action: () => openObject(selected) },
    ]} />}
    <div className="flex items-center pr-1.5">
      <SchemaGroupHeader label={label} kind={kind} count={objects?.length} open={open} onClick={() => setOpen(value => !value)} />
      <button aria-label={`Refresh ${owner} ${label}`} title={`Refresh ${label} — re-reads only this type`} className="ml-1 p-0.5 rounded text-mute hover:text-accenthi hover:bg-panel3" onClick={() => { setOpen(true); setRevision(value => value + 1); }}><RefreshCcw size={11} /></button>
    </div>
    {open && (error ? <p role="alert" className="pl-10 text-err break-words">{error}</p> : !objects ? <div className="pl-10"><Spinner /></div> : <>
      {filtered.length === 0 && <p role="status" className="pl-10 py-1 text-mute text-[12px]">No objects match.</p>}
      {filtered.slice(0, shown).map(object => <SchemaObjectRow key={object.name} name={object.name} kind={kind} title={`${owner}.${object.name} — double-click to show DDL / source`} onClick={() => openObject(object)} onDoubleClick={() => s.openTab("object", `${owner}.${object.name} (${object.type})`, ownedObjectPayload({ connId, owner, name: object.name, type: object.type }))} onContextMenu={event => { event.preventDefault(); event.stopPropagation(); setMenuPosition({ x: event.clientX, y: event.clientY }); setSelected(object); }} />)}
      {filtered.length > shown && <button className="pl-10 text-accenthi text-[11px] py-1" onClick={() => setShown(value => value + PAGE)}>Show {Math.min(PAGE, filtered.length - shown)} more</button>}
    </>)}
  </div>;
}

/** Uses the connection tree's category and object renderers for another visible owner. */
export default function OtherUserSchema({ connId, owner, search }: { connId: string; owner: string; search: string }) {
  const [open, setOpen] = useState(false);
  const [types, setTypes] = useState<string[]>();
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    if (!open) return;
    let current = true;
    setTypes(undefined); setError("");
    api.compareCatalogTypes(connId, quote(owner)).then(result => {
      if (current) setTypes(result.types);
    }).catch((e: Error) => { if (current) setError(e.message); });
    return () => { current = false; };
  }, [connId, owner, open, revision]);
  const groups = [...GROUPS, ...(types ?? []).filter(type => !GROUPS.some(group => group[0] === type)).map(type => [type, type.toLowerCase().replace(/\b\w/g, c => c.toUpperCase()), "object"])];
  return <div>
    <div className="flex items-center pr-2">
      <button className="flex flex-1 min-w-0 items-center gap-1 pl-8 py-1 text-[12px] text-soft hover:bg-panel2" aria-label={`Browse schema ${owner}`} aria-expanded={open} onClick={() => setOpen(value => !value)}>
        {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}<span className="truncate font-mono">{owner}</span>
      </button>
      {open && <button aria-label={`Refresh schema ${owner}`} className="p-1 text-mute hover:text-accenthi" onClick={() => setRevision(value => value + 1)}><RefreshCcw size={11} /></button>}
    </div>
    {open && <div className="ml-8" role="group" aria-label={`${owner} schema tree`}>
      {error ? <p role="alert" className="text-err break-words">{error}</p> : !types ? <Spinner /> : types.length === 0 ? <p className="text-mute text-[12px]">No visible objects.</p> : groups.filter(([type]) => types.includes(type)).map(([type, label, kind]) =>
        <UserObjectGroup key={`${revision}:${type}`} connId={connId} owner={owner} type={type} label={label} kind={kind} search={search} />)}
    </div>}
  </div>;
}
