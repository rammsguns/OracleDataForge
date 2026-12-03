import type { ReactNode } from "react";
import type { ObjectProperties } from "../utils/api";
import { Badge } from "./ui";

export function formatObjectDate(date: string): string {
  // Keep Oracle's wall-clock time and any supplied offset, regardless of browser timezone.
  const match = /^(\d{4}-\d{2}-\d{2}) (\d{2})(:\d{2}:\d{2})( [+-]\d{2}:\d{2})?$/.exec(date);
  if (!match) return date;
  const [, day, hours, minutesAndSeconds, offset = ""] = match;
  const hour = Number(hours);
  return `${day} ${hour % 12 || 12}${minutesAndSeconds} ${hour < 12 ? "AM" : "PM"}${offset}`;
}

export function formatMaterializedViewRefreshDate(date?: string | null): string {
  return date === null ? "Not yet populated" : date === undefined ? unavailable : formatObjectDate(date);
}

const rowCountFormat = new Intl.NumberFormat();
const unavailable = "Unavailable";

function Detail({ label, children, title }: { label: string; children: ReactNode; title?: string }) {
  return (
    <div title={title} className="flex max-w-full min-w-0 items-center gap-1.5">
      <dt className="shrink-0 text-mute">{label}</dt>
      <dd className="truncate font-mono text-ink">{children ?? unavailable}</dd>
    </div>
  );
}

function TypeDetails({ details }: { details: ObjectProperties }) {
  switch (details.type) {
    case "TABLE": {
      const stats = details.tableStatistics;
      const estimatedRows = stats?.estimatedRows;
      return (
        <>
          <Detail label="Estimated row count" title="Oracle optimizer statistics, collected at the last analysis">
            {estimatedRows != null ? rowCountFormat.format(estimatedRows) : stats ? "No statistics" : unavailable}
          </Detail>
          <Detail label="Last analyzed" title="Database local time when Oracle last analyzed this table">
            {stats?.lastAnalyzed ? formatObjectDate(stats.lastAnalyzed) : stats ? "No statistics" : unavailable}
          </Detail>
        </>
      );
    }
    case "MATERIALIZED VIEW":
      return (
        <Detail label="Last refresh" title="Database local time of the most recent materialized view refresh">
          {formatMaterializedViewRefreshDate(details.lastRefreshDate)}
        </Detail>
      );
    case "PACKAGE":
    case "PACKAGE BODY":
    case "PROCEDURE":
    case "FUNCTION": {
      const diagnostics = details.compilerDiagnostics;
      if (!diagnostics) return <Detail label="Compiler diagnostics">Could not read diagnostics</Detail>;
      return (
        <>
          <Detail label="Compiler errors" title="Current Oracle compiler errors visible to this connection">
            <Badge tone={diagnostics.errors > 0 ? "err" : "ok"}>{diagnostics.errors}</Badge>
          </Detail>
          <Detail label="Compiler warnings" title="Current Oracle compiler warnings visible to this connection">
            <Badge tone={diagnostics.warnings > 0 ? "warn" : "ok"}>{diagnostics.warnings}</Badge>
          </Detail>
        </>
      );
    }
    case "TRIGGER": {
      const trigger = details.triggerDetails;
      return (
        <>
          <Detail label="Trigger state">
            {trigger?.state ? <Badge tone={trigger.state === "ENABLED" ? "ok" : "warn"}>{trigger.state}</Badge> : unavailable}
          </Detail>
          <Detail label="Firing event" title={trigger?.event ?? undefined}>{trigger?.event}</Detail>
          <Detail label="Trigger target" title={trigger?.target ?? undefined}>{trigger?.target}</Detail>
        </>
      );
    }
    case "VIEW": {
      const view = details.viewDetails;
      const references = view?.references?.join(", ");
      const summary = references ? references + (view?.hasMoreReferences ? ", …" : "") : "None listed";
      return (
        <>
          <Detail label="Read-only" title="Whether Oracle marks this view as read-only">{view?.readOnly == null ? unavailable : view.readOnly ? "Yes" : "No"}</Detail>
          <Detail label="Referenced objects" title={view?.references ? summary : undefined}>{view?.references ? summary : unavailable}</Detail>
        </>
      );
    }
    case "INDEX": {
      const index = details.indexDetails;
      const columns = index?.columns?.join(", ");
      return (
        <>
          <Detail label="Indexed table" title={index?.table ?? undefined}>{index?.table}</Detail>
          <Detail label="Index columns" title={columns}>{columns || unavailable}</Detail>
          <Detail label="Uniqueness">{index?.uniqueness}</Detail>
          <Detail label="Usability" title={index?.usability ?? undefined}>{index?.usability}</Detail>
        </>
      );
    }
    case "JOB": {
      const job = details.jobDetails;
      return (
        <>
          <Detail label="Last run result" title="Most recent recorded run of this Scheduler job">
            {job?.lastRunStatus === null ? "No logged runs" : job?.lastRunStatus}
          </Detail>
          <Detail label="Next scheduled run" title="Scheduler time with its UTC offset">
            {job?.nextRunDate ? formatObjectDate(job.nextRunDate) : job ? "None scheduled" : unavailable}
          </Detail>
        </>
      );
    }
    default:
      return null;
  }
}

export default function ObjectDetailsBar({ details }: { details: ObjectProperties }) {
  const tone = details.status === "VALID" ? "ok" : details.status === "INVALID" ? "err" : "warn";
  return (
    <dl aria-label="Object details" className="flex shrink-0 flex-wrap items-center gap-x-5 gap-y-1 border-b border-bdrsoft bg-panel px-4 py-1.5 text-[11.5px]">
      <div className="flex items-center gap-1.5">
        <dt className="text-mute">Status</dt>
        <dd><Badge tone={tone}>{details.status}</Badge></dd>
      </div>
      <div className="flex items-center gap-1.5">
        <dt className="text-mute">Owner</dt>
        <dd className="font-mono text-ink break-all">{details.owner}</dd>
      </div>
      <div title="Database local time" className="flex items-center gap-1.5">
        <dt className="text-mute">Created</dt>
        <dd className="font-mono text-ink">{details.created ? formatObjectDate(details.created) : unavailable}</dd>
      </div>
      <div title="Database local time of the last DDL change, including recompilation" className="flex items-center gap-1.5">
        <dt className="text-mute">Last modified (DDL)</dt>
        <dd className="font-mono text-ink">{details.lastDdlTime ? formatObjectDate(details.lastDdlTime) : unavailable}</dd>
      </div>
      <TypeDetails details={details} />
    </dl>
  );
}
