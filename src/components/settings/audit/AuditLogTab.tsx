import { useCallback, useEffect, useRef, useState } from "react";
import type { AuditActor, AuditEntry, ServerWithRole } from "@/types/shared.js";
import * as api from "@/lib/api/index.js";
import { Avatar, Button, Select, Spinner, Tooltip } from "@/components/ui/index.js";
import { daysAgo, formatClock, formatFullDate, formatShortDate } from "@/components/chat/time.js";
import { SettingsError, SettingsSection } from "../SettingsSection.js";
import { ACTION_FILTERS, describe } from "./describe.js";
import "./audit-log.css";

const ANYONE = "anyone";

interface Log {
  entries: AuditEntry[];
  cursor: number | null;
  hasMore: boolean;
}

/** Today's time, otherwise the date. */
function when(iso: string, now: Date) {
  const at = new Date(iso);
  return daysAgo(at, now) === 0 ? formatClock(at) : formatShortDate(at, now);
}

function Row({ entry, now }: { entry: AuditEntry; now: Date }) {
  return (
    <div className="audit-row">
      <Avatar name={entry.actor.username} src={entry.actor.image} size={24} decorative />
      <p className="audit-sentence">
        {describe(entry).map((part, i) => (typeof part === "string" ? part : <span key={i} className="audit-name">{part.name}</span>))}
      </p>
      <Tooltip content={formatFullDate(entry.createdAt)} describe={false}>
        <time className="audit-time" dateTime={entry.createdAt}>{when(entry.createdAt, now)}</time>
      </Tooltip>
    </div>
  );
}

/**
 * Settings, Audit log (admins only): who did what to what, and when, newest first, as one plain
 * sentence a row. Filters narrow it to a kind of action and to who acted.
 */
export function AuditLogTab({ server }: { server: ServerWithRole }) {
  const [filter, setFilter] = useState("all");
  const [actorId, setActorId] = useState(ANYONE);
  const [log, setLog] = useState<Log | null>(null);
  const [actors, setActors] = useState<AuditActor[]>([]);
  const [retentionDays, setRetentionDays] = useState<number | null>(null);
  const [failed, setFailed] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  // Only the latest request's answer is shown: filters can change before one comes back.
  const latest = useRef(0);

  const load = useCallback(async (from?: Log) => {
    const request = ++latest.current;
    setFailed(false);
    try {
      const page = await api.getAuditLog(server.id, {
        actions: ACTION_FILTERS.find((f) => f.value === filter)?.actions,
        actorId: actorId === ANYONE ? undefined : actorId,
        cursor: from?.cursor ?? undefined,
      });
      if (request !== latest.current) return;
      setLog({ entries: [...(from?.entries ?? []), ...page.items], cursor: page.cursor, hasMore: page.hasMore });
      setActors(page.actors);
      setRetentionDays(page.retentionDays);
    } catch {
      if (request === latest.current) setFailed(true);
    }
  }, [server.id, filter, actorId]);

  useEffect(() => {
    setLog(null);
    void load();
  }, [load]);

  async function loadMore() {
    if (!log) return;
    setLoadingMore(true);
    await load(log);
    setLoadingMore(false);
  }

  const now = new Date();
  const filtered = filter !== "all" || actorId !== ANYONE;
  const retry = (
    <div className="audit-more">
      <SettingsError>Couldn&rsquo;t load the audit log.</SettingsError>
      <Button size="sm" variant="secondary" onClick={() => void load(log ?? undefined)}>Retry</Button>
    </div>
  );
  const who = [
    { value: ANYONE, label: "Anyone" },
    ...actors.map((a) => ({ value: a.id, label: a.username, icon: <Avatar name={a.username} src={a.image} size={16} decorative /> })),
  ];

  return (
    <>
      <div className="audit-filters">
        <Select aria-label="Action" size="sm" width={200} value={filter} onChange={setFilter} options={ACTION_FILTERS} />
        <Select aria-label="Who" size="sm" width={200} value={actorId} onChange={setActorId} options={who} />
      </div>

      {!log && (failed ? retry : <div className="settings-loading"><Spinner label="Loading the audit log" /></div>)}

      {log && (
        <SettingsSection>
          {log.entries.length === 0 && (
            <p className="audit-empty">{filtered ? "Nothing matches these filters." : "Nothing has been recorded yet."}</p>
          )}
          {log.entries.map((entry) => <Row key={entry.id} entry={entry} now={now} />)}
          {failed ? retry : log.hasMore && (
            <div className="audit-more">
              <Button size="sm" variant="secondary" loading={loadingMore} onClick={loadMore}>Load more</Button>
            </div>
          )}
          {retentionDays !== null && <p className="settings-footnote">Entries are kept for {retentionDays} days.</p>}
        </SettingsSection>
      )}
    </>
  );
}
