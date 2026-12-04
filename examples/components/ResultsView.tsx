import React, {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { Inbox, X } from "lucide-react";
import {
  getEventUID,
  isAddressKind,
  type Filter,
  type StoredEvent,
} from "../../src/index.ts";
import { track } from "../lib/activity.ts";
import { useApp } from "../lib/app.ts";
import { manager, useDB } from "../lib/db.ts";
import {
  kindColor,
  kindName,
  pubkeyColor,
  reltime,
  shortHex,
} from "../lib/nostr.ts";
import { ConfirmButton, Segmented } from "./ui.tsx";
import { VirtualList, type VirtualListHandle } from "./VirtualList.tsx";

const ROW_HEIGHT = 36;

export function KindBadge({ kind }: { kind: number }) {
  return (
    <span className="kind-badge" style={{ color: kindColor(kind) }}>
      {kind}
      <span className="kind-name">{kindName(kind)}</span>
    </span>
  );
}

export function Pubkey({ pubkey, n = 8 }: { pubkey: string; n?: number }) {
  return (
    <span className="pubkey">
      <i style={{ background: pubkeyColor(pubkey) }} />
      {shortHex(pubkey, n)}
    </span>
  );
}

type Sort = "newest" | "oldest" | "kind";

export function ResultsView({
  events,
  header,
  onDeleted,
  empty,
}: {
  events: StoredEvent[];
  header?: ReactNode;
  /**
   * Called with the deleted key: the event's UID when every version of an
   * address was deleted, or the event id when only that version was
   */
  onDeleted?: (key: string) => void;
  empty?: ReactNode;
}) {
  const [selected, setSelected] = useState<StoredEvent | null>(null);
  const [sort, setSort] = useState<Sort>("newest");
  const [search, setSearch] = useState("");
  const listRef = useRef<VirtualListHandle>(null);
  const toggle = useCallback(
    (e: StoredEvent) => setSelected((s) => (s === e ? null : e)),
    [],
  );

  const rows = useMemo(() => {
    let list = events;
    if (search) {
      const s = search.toLowerCase();
      list = list.filter(
        (e) =>
          e.content.toLowerCase().includes(s) ||
          e.pubkey.startsWith(s) ||
          e.id.startsWith(s),
      );
    }
    const sorted = [...list];
    if (sort === "newest") sorted.sort((a, b) => b.created_at - a.created_at);
    else if (sort === "oldest")
      sorted.sort((a, b) => a.created_at - b.created_at);
    else sorted.sort((a, b) => a.kind - b.kind || b.created_at - a.created_at);
    return sorted;
  }, [events, sort, search]);

  // keyboard navigation
  function onKeyDown(e: React.KeyboardEvent) {
    if (!rows.length) return;
    const idx = selected ? rows.indexOf(selected) : -1;
    let next = idx;
    if (e.key === "ArrowDown" || e.key === "j") next = idx + 1;
    else if (e.key === "ArrowUp" || e.key === "k") next = idx - 1;
    else if (e.key === "Escape") return setSelected(null);
    else return;
    e.preventDefault();
    next = Math.max(0, Math.min(rows.length - 1, next));
    setSelected(rows[next]);
    listRef.current?.scrollToIndex(next);
  }

  return (
    <div className="results">
      <div className="results-main">
        <div className="results-head">
          <div className="results-title">{header}</div>
          <input
            className="results-search"
            placeholder="filter shown…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          <select
            value={sort}
            onChange={(e) => setSort(e.target.value as Sort)}
          >
            <option value="newest">newest</option>
            <option value="oldest">oldest</option>
            <option value="kind">kind</option>
          </select>
        </div>
        {rows.length === 0 ? (
          <div className="results-scroll">
            <div className="results-empty">{empty ?? <Inbox size={32} />}</div>
          </div>
        ) : (
          <VirtualList
            className="results-scroll"
            handle={listRef}
            tabIndex={0}
            onKeyDown={onKeyDown}
            items={rows}
            estimateSize={ROW_HEIGHT}
            fixedSize
            overscan={10}
            getKey={(e) => e.id}
            renderItem={(e) => (
              <ResultRow
                event={e}
                selected={selected === e}
                onToggle={toggle}
              />
            )}
          />
        )}
      </div>
      {selected && (
        <EventDetail
          event={selected}
          onClose={() => setSelected(null)}
          onDeleted={(key) => {
            setSelected(null);
            onDeleted?.(key);
          }}
        />
      )}
    </div>
  );
}

const ResultRow = memo(function ResultRow({
  event: e,
  selected,
  onToggle,
}: {
  event: StoredEvent;
  selected: boolean;
  onToggle: (e: StoredEvent) => void;
}) {
  return (
    <div
      className={`row ${selected ? "selected" : ""}`}
      style={{ height: ROW_HEIGHT }}
      onClick={() => onToggle(e)}
    >
      <KindBadge kind={e.kind} />
      <Pubkey pubkey={e.pubkey} n={6} />
      <span className="row-content">
        {e.content.slice(0, 200).replace(/\s+/g, " ") || (
          <span className="muted">
            {e.tags
              .slice(0, 4)
              .map((t) => `${t[0]} ${shortHex(t[1] ?? "", 8)}`)
              .join(" ")}
          </span>
        )}
      </span>
      <span
        className="row-time"
        title={new Date(e.created_at * 1000).toISOString()}
      >
        {reltime(e.created_at)}
      </span>
    </div>
  );
});

/** Filter matching every stored version of a replaceable event's address */
function addressFilter(event: StoredEvent): Filter | null {
  if (!isAddressKind(event.kind)) return null;
  const filter: Filter = { kinds: [event.kind], authors: [event.pubkey] };
  if (event.kind >= 30000 && event.kind < 40000)
    filter["#d"] = [event.tags.find((t) => t[0] === "d")?.[1] ?? ""];
  return filter;
}

function EventDetail({
  event,
  onClose,
  onDeleted,
}: {
  event: StoredEvent;
  onClose: () => void;
  onDeleted: (key: string) => void;
}) {
  const { openQuery, openHistory } = useApp();
  const { db, nostr, worker, backend, store, options } = useDB();
  const uid = getEventUID(event);
  const address = useMemo(() => addressFilter(event), [event]);
  const [stored, setStored] = useState<{
    /** primary key the row is stored under */
    key?: string;
    tags?: string[];
    used?: number;
    inMemory: boolean;
    missing?: boolean;
  } | null>(null);
  /** stored versions of a replaceable event's address */
  const [versions, setVersions] = useState<{
    count: number;
    latest: boolean;
  } | null>(null);
  const [view, setView] = useState<"fields" | "json">("fields");
  const bodyRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!db || !nostr) return;
    let cancel = false;
    // Older versions kept with keepHistory are stored under their event id,
    // so look the row up by id rather than by UID
    db.getKeyFromIndex("events", "id", event.id).then(async (key) => {
      const [row, used] = await Promise.all([
        key ? db.get("events", key) : undefined,
        db.get("used", uid),
      ]);
      if (cancel) return;
      setStored({
        key,
        tags: row?.tags,
        used: used?.date,
        inMemory: !!key && nostr.eventMap.has(key),
        missing: !row,
      });
    });
    return () => {
      cancel = true;
    };
  }, [db, nostr, uid, event.id]);

  useEffect(() => {
    setVersions(null);
    if (!store || !address) return;
    let cancel = false;
    const d = address["#d"]?.[0];
    Promise.all([
      store.count(address),
      store.replaceable(event.kind, event.pubkey, d),
    ])
      .then(([count, latest]) => {
        if (!cancel) setVersions({ count, latest: latest?.id === event.id });
      })
      .catch(() => {});
    return () => {
      cancel = true;
    };
  }, [store, address, event]);

  /** an older version kept by keepHistory, rather than the address's latest */
  const olderVersion = !!versions && !versions.latest;

  const q = (filter: object) => openQuery([{ ...filter, limit: 200 }]);

  return (
    <aside className="detail">
      <div className="detail-head">
        <KindBadge kind={event.kind} />
        <span style={{ flex: 1 }} />
        <Segmented
          value={view}
          onChange={setView}
          options={[
            { value: "fields", label: "fields" },
            { value: "json", label: "JSON" },
          ]}
        />
        <button
          className="btn"
          onClick={() => navigator.clipboard.writeText(JSON.stringify(event))}
        >
          copy
        </button>
        <button className="icon" title="close" onClick={onClose}>
          <X size={18} />
        </button>
      </div>

      {view === "json" ? (
        <pre className="detail-json">{JSON.stringify(event, null, 2)}</pre>
      ) : (
        <div className="detail-body" ref={bodyRef}>
          <dl className="fields">
            <dt>id</dt>
            <dd
              className="mono clickable"
              onClick={() => q({ ids: [event.id] })}
            >
              {event.id}
            </dd>
            {uid !== event.id && (
              <>
                <dt>uid</dt>
                <dd className="mono">{uid}</dd>
              </>
            )}
            {address && (
              <>
                <dt>version</dt>
                <dd
                  className="clickable"
                  title="query every stored version of this address"
                  onClick={() => q(address)}
                >
                  {versions === null ? (
                    <span className="spinner" />
                  ) : (
                    <>
                      {versions.latest ? (
                        <span className="good">latest</span>
                      ) : (
                        <span className="warn">older version</span>
                      )}
                      {" · "}
                      {versions.count} stored
                      {backend !== "snort" && !options.keepHistory && (
                        <span className="muted"> · keepHistory off</span>
                      )}
                    </>
                  )}
                </dd>
              </>
            )}
            <dt>pubkey</dt>
            <dd
              className="mono clickable"
              onClick={() => q({ authors: [event.pubkey] })}
            >
              <Pubkey pubkey={event.pubkey} n={64} />
            </dd>
            <dt>kind</dt>
            <dd
              className="clickable"
              onClick={() => q({ kinds: [event.kind] })}
            >
              <KindBadge kind={event.kind} />
            </dd>
            <dt>created</dt>
            <dd
              className="mono clickable"
              onClick={() =>
                q({ until: event.created_at, since: event.created_at - 3600 })
              }
            >
              {new Date(event.created_at * 1000).toLocaleString()}{" "}
              <span className="muted">{event.created_at}</span>
            </dd>
          </dl>

          {event.tags.length > 0 && (
            <VirtualList
              className="tags-list"
              scrollParent={bodyRef}
              items={event.tags}
              estimateSize={28}
              getKey={(_, i) => i}
              renderItem={(t) => {
                const indexable = t[0]?.length === 1 && t[1] !== undefined;
                return (
                  <div
                    className={`tag-row ${indexable ? "clickable" : ""}`}
                    onClick={() => indexable && q({ [`#${t[0]}`]: [t[1]] })}
                  >
                    <span className="tag-name">{t[0]}</span>
                    <span className="mono">{t.slice(1).join(" · ")}</span>
                  </div>
                );
              }}
            />
          )}

          {event.content && <pre className="content">{event.content}</pre>}

          <div className="stored">
            <div className="stored-title">IndexedDB record</div>
            {backend === "snort" ? (
              <span className="muted">
                stored by the snort worker-relay in SQLite, not IndexedDB
              </span>
            ) : worker ? (
              <span className="muted">
                inside the worker; switch this database to the main thread to
                inspect raw records
              </span>
            ) : stored === null ? (
              <span className="spinner" />
            ) : stored.missing ? (
              <span className="bad">not stored</span>
            ) : (
              <>
                <div className="stored-flags">
                  <span className="on" title="primary key of the IndexedDB row">
                    key{" "}
                    {stored.key === uid
                      ? "uid"
                      : stored.key === event.id
                        ? "event id"
                        : shortHex(stored.key ?? "", 12)}
                  </span>
                  <span className={stored.inMemory ? "on" : ""}>eventMap</span>
                  <span className={stored.used ? "on" : ""}>
                    used {stored.used ? reltime(stored.used) + " ago" : "never"}
                  </span>
                </div>
                <div className="stored-tags">
                  {stored.tags?.map((t, i) => (
                    // an event can repeat a tag, e.g. the same p tag twice
                    <code key={`${i}:${t}`}>
                      {t.length > 24 ? t.slice(0, 24) + "…" : t}
                    </code>
                  ))}
                </div>
              </>
            )}
          </div>
        </div>
      )}

      <div className="detail-actions">
        <button className="btn" onClick={() => q({ authors: [event.pubkey] })}>
          author
        </button>
        <button className="btn" onClick={() => q({ "#e": [event.id] })}>
          #e refs
        </button>
        <button
          className="btn"
          onClick={() => q({ kinds: [event.kind], authors: [event.pubkey] })}
        >
          kind+author
        </button>
        {address && (
          <button className="btn" onClick={() => q(address)}>
            versions
          </button>
        )}
        {address && options.keepHistory && !worker && backend !== "snort" && (
          <button
            className="btn"
            title="inspect and manage every version in the History view"
            onClick={() => openHistory(uid)}
          >
            history
          </button>
        )}
        <ConfirmButton
          onConfirm={async () => {
            if (olderVersion) {
              // deleteEvent(uid) would delete the whole address, so delete
              // just this version by its id
              await track(
                "delete",
                `deleteByFilters({ ids: [${shortHex(event.id, 12)}] })`,
                () => manager.store.deleteByFilters({ ids: [event.id] }),
                (n) => (n ? "deleted" : "not found"),
              );
              onDeleted(event.id);
              return;
            }
            await track(
              "delete",
              `deleteEvent(${shortHex(uid, 12)})`,
              () => manager.store.deleteEvent(uid),
              (ok) => (ok ? "deleted" : "not found"),
            );
            onDeleted(uid);
          }}
        >
          {olderVersion
            ? "delete version"
            : versions && versions.count > 1
              ? `delete all ${versions.count} versions`
              : "delete"}
        </ConfirmButton>
      </div>
    </aside>
  );
}
