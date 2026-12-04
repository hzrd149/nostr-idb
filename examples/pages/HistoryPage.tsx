import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  ArrowDownToLine,
  ArrowUpToLine,
  Check,
  Cpu,
  History,
  RefreshCw,
  Search,
  Trash2,
  X,
} from "lucide-react";
import type { Filter, StoredEvent } from "../../src/index.ts";
import { KindBadge, Pubkey } from "../components/ResultsView.tsx";
import { ConfirmButton, Section, Segmented, Stat } from "../components/ui.tsx";
import {
  VirtualList,
  type VirtualListHandle,
} from "../components/VirtualList.tsx";
import { track } from "../lib/activity.ts";
import { useApp } from "../lib/app.ts";
import { manager, useDB } from "../lib/db.ts";
import { randomHex } from "../lib/generate.ts";
import { fmtNum, kindName, reltime, shortHex } from "../lib/nostr.ts";

/** An address (kind:pubkey:d) with at least one archived version */
type Address = {
  uid: string;
  kind: number;
  pubkey: string;
  d: string;
  /** archived (non-latest) versions in the address index */
  archived: number;
};

/** One stored row of an address, read straight from IndexedDB */
type Version = {
  /** primary key the row is stored under */
  key: string;
  event: StoredEvent;
  /** stored under the address UID rather than an event id */
  latest: boolean;
  /** the row's `address` field, set on archived versions */
  address?: string;
  metadata: boolean;
};

type CheckResult = { label: string; ok: boolean; detail: string };

function parseAddress(uid: string, archived: number): Address {
  const [kind, pubkey, ...d] = uid.split(":");
  return { uid, kind: Number(kind), pubkey, d: d.join(":"), archived };
}

function isAddressable(kind: number) {
  return kind >= 30000 && kind < 40000;
}

/** Filter matching every version of an address */
function addressFilter(a: Address): Filter {
  const filter: Filter = { kinds: [a.kind], authors: [a.pubkey] };
  if (isAddressable(a.kind)) filter["#d"] = [a.d];
  return filter;
}

/** Scans the sparse `address` index: it has one key per archived version */
async function scanAddresses(): Promise<Address[]> {
  const counts = new Map<string, number>();
  let cursor = await manager.db
    .transaction("events")
    .store.index("address")
    .openKeyCursor();
  while (cursor) {
    counts.set(cursor.key, (counts.get(cursor.key) ?? 0) + 1);
    cursor = await cursor.continue();
  }
  return Array.from(counts, ([uid, n]) => parseAddress(uid, n));
}

/** Reads the latest row and every archived row of an address, newest first */
async function loadVersions(uid: string): Promise<Version[]> {
  const store = manager.db.transaction("events").store;
  const index = store.index("address");
  const [latest, keys, archived] = await Promise.all([
    store.get(uid),
    index.getAllKeys(uid),
    index.getAll(uid),
  ]);
  const versions: Version[] = archived.map((row, i) => ({
    key: keys[i],
    event: row.event,
    latest: false,
    address: row.address,
    metadata: row.metadata !== undefined,
  }));
  if (latest)
    versions.push({
      key: uid,
      event: latest.event,
      latest: true,
      address: latest.address,
      metadata: latest.metadata !== undefined,
    });
  return versions.sort(
    (a, b) =>
      b.event.created_at - a.event.created_at ||
      Number(b.latest) - Number(a.latest),
  );
}

const sameIds = (a: Set<string>, b: Set<string>) =>
  a.size === b.size && [...a].every((id) => b.has(id));

/**
 * Compares the raw IndexedDB rows with what the public API returns, and
 * checks the storage invariants of keepHistory.
 */
async function verify(
  a: Address,
  versions: Version[],
  maxVersions: number,
): Promise<CheckResult[]> {
  const store = manager.store;
  const filter = addressFilter(a);
  const stored = new Set(versions.map((v) => v.event.id));
  // queued writes are visible through the API before they reach IndexedDB
  const pending = manager.nostr.writeQueue?.matchPending([filter]) ?? [];
  const expected = new Set([...stored, ...pending.map((e) => e.id)]);
  const newest = [...versions.map((v) => v.event), ...pending].sort(
    (x, y) => y.created_at - x.created_at,
  )[0];
  const archived = versions.filter((v) => !v.latest);
  const latestRow = versions.find((v) => v.latest);

  const [latest, queried, count, pairs, found] = await Promise.all([
    store.replaceable(a.kind, a.pubkey, a.d),
    store.query(filter),
    store.count(filter),
    store.syncPairs(filter),
    Promise.all(versions.map((v) => store.event(v.event.id))),
  ]);
  const queriedIds = new Set(queried.map((e) => e.id));
  const pairIds = new Set(pairs.map((p) => p.id));
  const foundCount = found.filter(
    (e, i) => e?.id === versions[i].event.id,
  ).length;
  const note = pending.length ? ` (incl. ${pending.length} queued)` : "";

  const checks: CheckResult[] = [
    {
      label: "latest row is stored under the address UID",
      ok:
        !!latestRow &&
        archived.every((v) => v.event.created_at <= latestRow.event.created_at),
      detail: latestRow
        ? `newest stored version is ${latestRow === versions[0] ? "" : "not "}the row at the UID`
        : "no row at the UID: only archived versions remain",
    },
    {
      label: "older versions are keyed by event id",
      ok: archived.every((v) => v.key === v.event.id && v.address === a.uid),
      detail: `${archived.length} archived rows with address = UID`,
    },
    {
      label: "replaceable() returns the newest version",
      ok: !!newest && latest?.id === newest.id,
      detail: latest
        ? `${shortHex(latest.id, 10)}${latest.id === newest?.id ? "" : ` ≠ ${shortHex(newest?.id ?? "", 10)}`}`
        : "returned nothing",
    },
    {
      label: "query() returns every version",
      ok: sameIds(queriedIds, expected),
      detail: `${queriedIds.size} of ${expected.size} versions${note}`,
    },
    {
      label: "count() counts every stored version",
      ok: count === stored.size,
      detail: `${count} of ${stored.size} rows`,
    },
    {
      label: "syncPairs() lists every version",
      ok: sameIds(pairIds, expected),
      detail: `${pairIds.size} of ${expected.size} pairs${note}`,
    },
    {
      label: "event(id) finds each version",
      ok: foundCount === versions.length,
      detail: `${foundCount} of ${versions.length} found`,
    },
  ];
  if (maxVersions > 0)
    checks.push({
      label: "maxVersions is respected",
      ok: archived.length <= maxVersions,
      detail: `${archived.length} archived, limit ${maxVersions}`,
    });
  return checks;
}

/** A copy of an event with a new id and timestamp, and visibly edited content */
function makeVersion(base: StoredEvent, created_at: number): StoredEvent {
  const stamp = new Date(created_at * 1000).toISOString();
  let content = `${base.content.replace(/\s*\[edited [^\]]*\]$/, "")} [edited ${stamp}]`;
  try {
    const json = JSON.parse(base.content);
    if (json && typeof json === "object" && !Array.isArray(json))
      content = JSON.stringify({ ...json, edited: stamp });
  } catch {
    // not JSON, keep the text edit
  }
  return {
    id: randomHex(32),
    pubkey: base.pubkey,
    created_at,
    kind: base.kind,
    tags: base.tags.map((t) => [...t]),
    content,
    sig: randomHex(64),
  } as StoredEvent;
}

/** What changed between a version and the one before it */
function diffVersions(next: StoredEvent, prev: StoredEvent | undefined) {
  if (!prev) return null;
  const key = (t: string[]) => JSON.stringify(t);
  const prevTags = new Set(prev.tags.map(key));
  const nextTags = new Set(next.tags.map(key));
  const added = next.tags.filter((t) => !prevTags.has(key(t)));
  const removed = prev.tags.filter((t) => !nextTags.has(key(t)));
  let fields: { field: string; before: string; after: string }[] | null = null;
  try {
    const a = JSON.parse(prev.content);
    const b = JSON.parse(next.content);
    if (a && b && typeof a === "object" && typeof b === "object") {
      const show = (v: unknown) => (v === undefined ? "—" : JSON.stringify(v));
      fields = [...new Set([...Object.keys(a), ...Object.keys(b)])]
        .filter((k) => JSON.stringify(a[k]) !== JSON.stringify(b[k]))
        .map((k) => ({ field: k, before: show(a[k]), after: show(b[k]) }));
    }
  } catch {
    // compare as text below
  }
  return {
    added,
    removed,
    fields,
    contentChanged: prev.content !== next.content,
    before: prev.content,
    after: next.content,
  };
}

type Sort = "versions" | "kind";

export function HistoryPage({
  active,
  request,
}: {
  active: boolean;
  /** an address to select, e.g. from an event's detail panel */
  request?: { uid: string; nonce: number } | null;
}) {
  const { ready, generation, name, worker, options } = useDB();
  const { goto, openQuery } = useApp();
  const [addresses, setAddresses] = useState<Address[] | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [sort, setSort] = useState<Sort>("versions");
  const [kind, setKind] = useState<number | "all">("all");
  const [search, setSearch] = useState("");
  const sideRef = useRef<HTMLDivElement>(null);

  const scan = useCallback(async () => {
    if (!manager.snapshot.ready || manager.snapshot.worker) return;
    const found = await track(
      "history",
      'scan index("address")',
      scanAddresses,
      (r) => `${fmtNum(r.length)} addresses`,
    );
    setAddresses(found);
  }, []);

  useEffect(() => {
    setAddresses(null);
    setSelected(null);
  }, [generation]);
  useEffect(() => {
    if (ready && active && !worker) scan();
  }, [ready, active, worker, generation, scan]);
  useEffect(() => {
    if (request) setSelected(request.uid);
  }, [request]);

  const kinds = useMemo(
    () => [...new Set(addresses?.map((a) => a.kind))].sort((a, b) => a - b),
    [addresses],
  );
  const shown = useMemo(() => {
    const s = search.trim().toLowerCase();
    const list = (addresses ?? []).filter(
      (a) =>
        (kind === "all" || a.kind === kind) &&
        (!s || a.pubkey.startsWith(s) || a.d.toLowerCase().includes(s)),
    );
    return list.sort((a, b) =>
      sort === "versions"
        ? b.archived - a.archived || a.kind - b.kind
        : a.kind - b.kind || b.archived - a.archived,
    );
  }, [addresses, kind, search, sort]);
  const archivedTotal = useMemo(
    () => (addresses ?? []).reduce((n, a) => n + a.archived, 0),
    [addresses],
  );
  // an address opened from elsewhere may have no archived versions yet
  const current =
    addresses?.find((a) => a.uid === selected) ??
    (selected ? parseAddress(selected, 0) : null);

  // everything here reads the raw IndexedDB address index
  if (worker)
    return (
      <div className="no-database">
        <div className="no-database-card">
          <h2>
            <Cpu size={22} /> {name} runs in a worker
          </h2>
          <p className="muted">
            The history view scans IndexedDB's address index and compares the
            raw rows with the API. A worker only exposes the public API through
            NostrIDBClient, so this view needs the database on the main thread.
          </p>
          <div className="btn-row">
            <button
              className="btn primary"
              onClick={() => manager.reopen(name, options, "main")}
            >
              move to main thread
            </button>
          </div>
        </div>
      </div>
    );

  return (
    <div className="page versions-page">
      <div className="side" ref={sideRef}>
        <div className="stats col">
          <Stat
            label="addresses with history"
            value={addresses ? fmtNum(addresses.length) : "…"}
            tone="accent"
          />
          <Stat
            label="older versions stored"
            value={addresses ? fmtNum(archivedTotal) : "…"}
          />
          <Stat
            label="maxVersions per address"
            value={options.maxVersions > 0 ? fmtNum(options.maxVersions) : "∞"}
          />
          <Stat
            label="most versions"
            value={
              addresses?.length
                ? fmtNum(Math.max(...addresses.map((a) => a.archived)) + 1)
                : "—"
            }
          />
        </div>

        <div className="group-title versions-list-title">
          <span>addresses</span>
          <button
            className="btn"
            onClick={scan}
            title="rescan the address index"
          >
            <RefreshCw size={16} /> rescan
          </button>
        </div>
        <div className="versions-search">
          <Search size={16} className="muted" />
          <input
            className="grow"
            placeholder="pubkey prefix or d tag"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </div>
        {kinds.length > 1 && (
          <Segmented
            value={kind}
            onChange={setKind}
            options={[
              { value: "all" as const, label: "all kinds" },
              ...kinds.map((k) => ({
                value: k,
                label: String(k),
                title: kindName(k),
              })),
            ]}
          />
        )}
        <Segmented
          value={sort}
          onChange={setSort}
          options={[
            { value: "versions", label: "most versions" },
            { value: "kind", label: "by kind" },
          ]}
        />

        {addresses === null ? (
          <span className="spinner" />
        ) : shown.length === 0 ? (
          <p className="muted">
            {addresses.length
              ? "No address matches the filter."
              : "No address has an older version yet."}
          </p>
        ) : (
          <VirtualList
            scrollParent={sideRef}
            items={shown}
            estimateSize={52}
            fixedSize
            gap={4}
            getKey={(a) => a.uid}
            renderItem={(a) => (
              <button
                className={`versions-address ${a.uid === selected ? "on" : ""}`}
                onClick={() => setSelected(a.uid)}
              >
                <KindBadge kind={a.kind} />
                <span className="versions-address-id">
                  <Pubkey pubkey={a.pubkey} n={8} />
                  {isAddressable(a.kind) && (
                    <span className="versions-d" title={a.d}>
                      d: {a.d || <i>empty</i>}
                    </span>
                  )}
                </span>
                <span className="versions-count" title="stored versions">
                  {fmtNum(a.archived + 1)}
                </span>
              </button>
            )}
          />
        )}
      </div>

      <div className="main scroll">
        {current ? (
          <AddressView
            key={current.uid}
            address={current}
            maxVersions={options.maxVersions}
            onChanged={scan}
            onRemoved={() => {
              setSelected(null);
              scan();
            }}
            openQuery={openQuery}
          />
        ) : (
          <div className="versions-empty">
            <History size={32} className="muted" />
            {addresses?.length ? (
              <p>Pick an address to inspect and manage its versions.</p>
            ) : (
              <>
                <p>
                  Nothing to inspect yet. A version is archived when a newer
                  event replaces it, or when an older one arrives late.
                </p>
                <p className="muted">
                  On the Store page, generate events with one author and kind 0
                  enabled: every profile after the first becomes a new version.
                </p>
                <div className="btn-row">
                  <button className="btn primary" onClick={() => goto("store")}>
                    open Store
                  </button>
                </div>
              </>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

function AddressView({
  address: a,
  maxVersions,
  onChanged,
  onRemoved,
  openQuery,
}: {
  address: Address;
  maxVersions: number;
  onChanged: () => void;
  onRemoved: () => void;
  openQuery: (filters: Filter[]) => void;
}) {
  const [versions, setVersions] = useState<Version[] | null>(null);
  const [checks, setChecks] = useState<CheckResult[] | null>(null);
  const [checking, setChecking] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const listRef = useRef<VirtualListHandle>(null);

  // keep a version picked elsewhere (e.g. one just added) in view
  useEffect(() => {
    const i = versions?.findIndex((v) => v.event.id === selectedId) ?? -1;
    if (i >= 0) listRef.current?.scrollToIndex(i);
  }, [versions, selectedId]);

  const reload = useCallback(async () => {
    const loaded = await track(
      "history",
      `load versions ${shortHex(a.uid, 14)}`,
      () => loadVersions(a.uid),
      (v) => `${v.length} rows`,
    );
    setVersions(loaded);
    setChecking(true);
    try {
      setChecks(
        await track(
          "history",
          `verify ${shortHex(a.uid, 14)}`,
          () => verify(a, loaded, maxVersions),
          (c) => `${c.filter((x) => x.ok).length}/${c.length} passed`,
        ),
      );
    } finally {
      setChecking(false);
    }
    return loaded;
  }, [a, maxVersions]);

  useEffect(() => {
    reload();
  }, [reload]);

  /** Write through NostrIDB.add(), flush the queue, then reread */
  async function addVersion(position: "newer" | "older") {
    if (!versions?.length) return;
    const newest = versions[0].event;
    const oldest = versions[versions.length - 1].event;
    const created_at =
      position === "newer"
        ? Math.max(Math.floor(Date.now() / 1000), newest.created_at + 1)
        : oldest.created_at - 3600;
    const event = makeVersion(
      position === "newer" ? newest : oldest,
      created_at,
    );
    setBusy(true);
    try {
      await track(
        "history",
        `add ${position} version`,
        async () => {
          await manager.store.add(event);
          await manager.nostr.writeQueue?.flush(Infinity);
        },
        () => shortHex(event.id, 10),
      );
      setSelectedId(event.id);
      await reload();
      onChanged();
    } finally {
      setBusy(false);
    }
  }

  async function deleteVersion(v: Version) {
    setBusy(true);
    try {
      await track(
        "delete",
        `deleteByFilters({ ids: [${shortHex(v.event.id, 12)}] })`,
        () => manager.store.deleteByFilters({ ids: [v.event.id] }),
        (n) => (n ? "deleted" : "not found"),
      );
      setSelectedId(null);
      const left = await reload();
      if (!left.some((x) => !x.latest)) onRemoved();
      else onChanged();
    } finally {
      setBusy(false);
    }
  }

  async function deleteAddress() {
    setBusy(true);
    try {
      await track(
        "delete",
        `deleteReplaceable(${shortHex(a.pubkey, 8)}, ${a.kind}${isAddressable(a.kind) ? `, "${a.d}"` : ""})`,
        () =>
          manager.store.deleteReplaceable(
            a.pubkey,
            a.kind,
            isAddressable(a.kind) ? a.d : undefined,
          ),
        (ok) => (ok ? "deleted" : "not found"),
      );
      onRemoved();
    } finally {
      setBusy(false);
    }
  }

  const index = versions?.findIndex((v) => v.event.id === selectedId) ?? -1;
  const selected = index >= 0 ? versions![index] : null;
  const diff = selected
    ? diffVersions(selected.event, versions![index + 1]?.event)
    : null;
  const passed = checks?.filter((c) => c.ok).length ?? 0;

  return (
    <>
      <Section
        title={
          <span className="versions-title">
            <KindBadge kind={a.kind} /> <Pubkey pubkey={a.pubkey} n={16} />
            {isAddressable(a.kind) && (
              <span className="muted">d: {a.d || <i>empty</i>}</span>
            )}
          </span>
        }
        right={
          <span className="btn-row">
            <button
              className="btn"
              onClick={() => openQuery([{ ...addressFilter(a), limit: 500 }])}
            >
              <Search size={16} /> open in Query
            </button>
            <ConfirmButton onConfirm={deleteAddress}>
              <Trash2 size={16} /> delete all versions
            </ConfirmButton>
          </span>
        }
      >
        <div className="mono muted versions-uid">{a.uid}</div>
        <div className="btn-row">
          <button
            className="btn"
            disabled={busy || !versions?.length}
            onClick={() => addVersion("newer")}
            title="store an edited copy of the latest version with a newer created_at"
          >
            <ArrowUpToLine size={16} /> add newer version
          </button>
          <button
            className="btn"
            disabled={busy || !versions?.length}
            onClick={() => addVersion("older")}
            title="store an edited copy of the oldest version an hour before it, like a late-arriving event"
          >
            <ArrowDownToLine size={16} /> add older version
          </button>
          <button className="btn" disabled={busy} onClick={reload}>
            <RefreshCw size={16} /> reload
          </button>
        </div>
      </Section>

      <Section
        title="retrieval checks"
        right={
          checking ? (
            <span className="spinner" />
          ) : checks ? (
            <span className={passed === checks.length ? "good" : "bad"}>
              {passed} / {checks.length} passed
            </span>
          ) : null
        }
      >
        {checks && (
          <div className="versions-checks">
            {checks.map((c) => (
              <div
                key={c.label}
                className={`versions-check ${c.ok ? "ok" : "fail"}`}
              >
                {c.ok ? <Check size={16} /> : <X size={16} />}
                <span>{c.label}</span>
                <span className="mono muted">{c.detail}</span>
              </div>
            ))}
          </div>
        )}
      </Section>

      <Section
        title={`versions${versions ? ` (${versions.length})` : ""}`}
        right={<span className="muted">newest first</span>}
      >
        {versions === null ? (
          <span className="spinner" />
        ) : (
          <VirtualList
            className="versions-versions"
            handle={listRef}
            items={versions}
            estimateSize={40}
            fixedSize
            gap={4}
            getKey={(v) => v.key}
            renderItem={(v, i) => (
              <button
                className={`versions-version ${v.event.id === selectedId ? "on" : ""}`}
                onClick={() =>
                  setSelectedId((s) => (s === v.event.id ? null : v.event.id))
                }
              >
                <span className="versions-version-n mono">
                  v{versions.length - i}
                </span>
                <span className="versions-version-time">
                  {new Date(v.event.created_at * 1000).toLocaleString()}
                  <span className="muted">
                    {" "}
                    · {reltime(v.event.created_at)}
                  </span>
                </span>
                <span className="mono">{shortHex(v.event.id, 10)}</span>
                <span className="versions-version-badges">
                  {v.latest ? (
                    <span className="badge">latest · key uid</span>
                  ) : (
                    <span className="badge muted-badge">key event id</span>
                  )}
                  {v.metadata && (
                    <span className="badge muted-badge">metadata</span>
                  )}
                </span>
              </button>
            )}
          />
        )}
      </Section>

      {selected && (
        <Section
          title={`v${versions!.length - index} · ${shortHex(selected.event.id, 12)}`}
          right={
            <span className="btn-row">
              <button
                className="btn"
                onClick={() => openQuery([{ ids: [selected.event.id] }])}
              >
                open in Query
              </button>
              {!selected.latest && (
                <ConfirmButton onConfirm={() => deleteVersion(selected)}>
                  <Trash2 size={16} /> delete this version
                </ConfirmButton>
              )}
            </span>
          }
        >
          {selected.latest && (
            <p className="muted">
              The latest version cannot be deleted on its own: deleting the
              address UID also deletes its history.
            </p>
          )}
          {diff === null ? (
            <p className="muted">
              The first stored version: nothing to compare.
            </p>
          ) : (
            <div className="versions-diff">
              <div className="versions-diff-title">
                changes from v{versions!.length - index - 1}
              </div>
              {diff.fields ? (
                diff.fields.length ? (
                  <table className="versions-fields">
                    <thead>
                      <tr>
                        <th>field</th>
                        <th>v{versions!.length - index - 1}</th>
                        <th>v{versions!.length - index}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {diff.fields.map((f) => (
                        <tr key={f.field}>
                          <td className="mono">{f.field}</td>
                          <td className="versions-before">{f.before}</td>
                          <td className="versions-after">{f.after}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                ) : (
                  <p className="muted">content unchanged</p>
                )
              ) : diff.contentChanged ? (
                <div className="versions-text-diff">
                  <pre className="content versions-before">{diff.before}</pre>
                  <pre className="content versions-after">{diff.after}</pre>
                </div>
              ) : (
                <p className="muted">content unchanged</p>
              )}
              {diff.added.length + diff.removed.length > 0 ? (
                <div className="versions-tags">
                  {diff.removed.map((t, i) => (
                    <code key={"r" + i} className="versions-before">
                      − {t.join(" · ")}
                    </code>
                  ))}
                  {diff.added.map((t, i) => (
                    <code key={"a" + i} className="versions-after">
                      + {t.join(" · ")}
                    </code>
                  ))}
                </div>
              ) : (
                <p className="muted">tags unchanged</p>
              )}
            </div>
          )}
          <pre className="detail-json">
            {JSON.stringify(selected.event, null, 2)}
          </pre>
        </Section>
      )}
    </>
  );
}
