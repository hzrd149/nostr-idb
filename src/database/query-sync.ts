import type { IDBPObjectStore } from "idb";
import { startTimer } from "../debug.js";
import { matchFilter, type Filter, type StoredEvent } from "../lib/nostr.js";
import { getEventUID, INDEXABLE_TAGS, isAddressKind } from "./common.js";
import type { NostrIDBDatabase, Schema } from "./schema.js";

/** A NIP-77 inventory item, identified by its event ID rather than its storage UID. */
export type SyncPair = Pick<StoredEvent, "id" | "created_at">;

type EventStore = IDBPObjectStore<Schema, ["events"], "events", "readonly">;

/** Intersect selector buckets by primary key without requesting stored values. */
async function candidates(store: EventStore, filter: Filter) {
  const buckets: Promise<string[]>[] = [];
  function bucket(
    name: "id" | "tags" | "pubkey" | "kind",
    values: (string | number)[],
  ) {
    const index = store.index(name);
    buckets.push(
      Promise.all(values.map((v) => index.getAllKeys(v))).then((sets) =>
        sets.flat(),
      ),
    );
  }
  if (filter.ids) bucket("id", filter.ids);
  for (const key of Object.keys(filter)) {
    if (
      (key.startsWith("#") || key.startsWith("&")) &&
      !INDEXABLE_TAGS.includes(key.slice(1))
    )
      throw new Error(`Unindexed sync tag: ${key.slice(1)}`);
  }
  for (const tag of INDEXABLE_TAGS) {
    const required = filter[`&${tag}`] ?? [];
    for (const value of required) bucket("tags", [tag + value]);
    const alternatives = filter[`#${tag}`]?.filter(
      (value) => !required.includes(value),
    );
    if (alternatives?.length)
      bucket(
        "tags",
        alternatives.map((value) => tag + value),
      );
  }
  if (filter.authors) bucket("pubkey", filter.authors);
  if (filter.kinds) bucket("kind", filter.kinds);
  const [first, ...rest] = await Promise.all(buckets);
  if (!first) return undefined;
  const matched = new Set(first);
  for (const keys of rest) {
    const allowed = new Set(keys);
    for (const uid of matched) if (!allowed.has(uid)) matched.delete(uid);
  }
  return matched;
}

/** Read matching pairs for one committed filter without loading event bodies. */
export function getSyncPairsForFilter(db: NostrIDBDatabase, filter: Filter) {
  return getSyncPairsForFilters(db, [filter]);
}

/**
 * Read a union of inventories from one snapshot. Pending writes shadow stored
 * UIDs; with `keepHistory`, pending replaceable versions are added alongside
 * the stored ones instead, matching how they will be written.
 */
export async function getSyncPairsForFilters(
  db: NostrIDBDatabase,
  filters: Filter[],
  pending: readonly StoredEvent[] = [],
  keepHistory = false,
): Promise<SyncPair[]> {
  if (!filters.length) throw new Error("No Filters");
  const end = startTimer("getSyncPairsForFilters", db.name);
  try {
    return await readInventory(db, filters, pending, keepHistory);
  } finally {
    end();
  }
}

async function readInventory(
  db: NostrIDBDatabase,
  filters: Filter[],
  pending: readonly StoredEvent[],
  keepHistory: boolean,
) {
  const tx = db.transaction("events", "readonly");
  const pendingByUid = new Map(
    pending.map((e) => [
      keepHistory && isAddressKind(e.kind) ? e.id : getEventUID(e),
      e,
    ]),
  );
  const selected = new Map<string, number>();
  for (const filter of filters) {
    const { since, until, limit } = filter;
    if (
      filter.search ||
      (limit !== undefined && limit <= 0) ||
      (since !== undefined && until !== undefined && since > until)
    )
      continue;
    const keys = await candidates(tx.store, filter);
    const matches = new Map<string, number>();
    if (!keys || keys.size) {
      const range =
        since !== undefined && until !== undefined
          ? IDBKeyRange.bound(since, until)
          : since !== undefined
            ? IDBKeyRange.lowerBound(since)
            : until !== undefined
              ? IDBKeyRange.upperBound(until)
              : undefined;
      let cursor = await tx.store
        .index("created_at")
        .openKeyCursor(range, "prev");
      while (cursor) {
        const uid = cursor.primaryKey;
        if ((!keys || keys.has(uid)) && !pendingByUid.has(uid)) {
          matches.set(uid, cursor.key);
          if (matches.size === keys?.size) break;
          if (!keys && matches.size === limit) break;
        }
        cursor = await cursor.continue();
      }
    }
    // For limited queries, preserve the candidate order at timestamp ties.
    // Pending matches come after committed matches, as in query().
    const ordered =
      limit === undefined
        ? undefined
        : Array.from(
            keys && since === undefined && until === undefined
              ? keys
              : matches.keys(),
          ).filter((uid) => matches.has(uid));
    for (const [uid, event] of pendingByUid) {
      if (matchFilter(filter, event)) {
        matches.set(uid, event.created_at);
        ordered?.push(uid);
      }
    }
    if (!ordered) {
      for (const [uid, time] of matches) selected.set(uid, time);
      continue;
    }
    ordered.sort((a, b) => matches.get(b)! - matches.get(a)!);
    for (const uid of ordered.slice(0, limit))
      selected.set(uid, matches.get(uid)!);
  }

  const pairs: SyncPair[] = [];
  const unresolved = new Set<string>();
  for (const [uid, created_at] of selected) {
    const pendingEvent = pendingByUid.get(uid);
    if (!pendingEvent && uid.includes(":")) unresolved.add(uid);
    else pairs.push({ id: pendingEvent?.id ?? uid, created_at });
  }
  // Replaceable/addressable primary keys contain an address. The unique id
  // index exposes the actual ID and primary key together on a key cursor.
  if (unresolved.size) {
    let cursor = await tx.store.index("id").openKeyCursor();
    while (cursor) {
      if (unresolved.delete(cursor.primaryKey))
        pairs.push({
          id: cursor.key,
          created_at: selected.get(cursor.primaryKey)!,
        });
      if (!unresolved.size) break;
      cursor = await cursor.continue();
    }
  }
  await tx.done;
  // With history a pending re-add of the stored latest version is listed twice
  const unique = keepHistory
    ? Array.from(new Map(pairs.map((pair) => [pair.id, pair])).values())
    : pairs;
  return unique.sort(
    (a, b) => a.created_at - b.created_at || indexedDB.cmp(a.id, b.id),
  );
}
