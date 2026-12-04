import type { StoredEvent } from "../lib/nostr.js";
import { isAddressableKind, isReplaceableKind } from "../lib/nostr.js";
import type { IDBPObjectStore } from "idb";
import { compareVersions, getEventUID, isAddressKind } from "./common.js";
import type { Filter } from "../lib/nostr.js";
import { IndexCache } from "../cache/index-cache.js";
import { getIdsForFilter, getIdsForFilters } from "./query-filter.js";
import type { NostrIDBDatabase, Schema } from "./schema.js";
import { startTimer } from "../debug.js";

type Row = Schema["events"]["value"];
type EventStore = IDBPObjectStore<Schema, ["events"], "events", "readwrite">;
type StoredRow = { key: string; row: Row };

/** Finds a row by primary key, falling back to an event ID lookup */
async function findRow(
  store: EventStore,
  eventId: string,
): Promise<StoredRow | undefined> {
  const row = await store.get(eventId);
  if (row) return { key: eventId, row };
  // The latest version of an address is stored under its UID, not its ID
  if (eventId.includes(":")) return;
  const key = await store.index("id").getKey(eventId);
  const found = key === undefined ? undefined : await store.get(key);
  return found && { key: key!, row: found };
}

/**
 * Deletes exactly the given rows. When a deleted row was the latest version
 * of an address, its newest remaining archived version becomes the latest.
 */
async function deleteRows(
  store: EventStore,
  rows: StoredRow[],
  indexCache?: IndexCache,
) {
  for (const { key } of rows) await store.delete(key);
  const promoted: { from: string; to: string; event: StoredEvent }[] = [];
  for (const { key, row } of rows) {
    if (
      row.address !== undefined ||
      !isAddressKind(row.event.kind) ||
      key !== getEventUID(row.event)
    )
      continue;
    const archived = await store.index("address").getAll(key);
    if (!archived.length) continue;
    const { address: _, ...next } = archived.sort((a, b) =>
      compareVersions(a.event, b.event),
    )[0];
    // Free the event ID in the unique index before re-adding it under the UID
    await store.delete(next.event.id);
    await store.put(next, key);
    promoted.push({ from: next.event.id, to: key, event: next.event });
  }
  if (indexCache) {
    for (const { key, row } of rows) indexCache.removeEvent(row.event, key);
    for (const { from, to, event } of promoted) {
      indexCache.removeEvent(event, from);
      indexCache.addEventToIndexes(event, to);
    }
  }
}

/**
 * Delete a single event by its event ID or UID.
 *
 * An event ID deletes exactly that event; if it was the latest version of an
 * address that kept history, the newest older version becomes the latest.
 * A replaceable event's UID (`kind:pubkey:d`) deletes the whole address,
 * including its older versions.
 * @param db - The database instance
 * @param eventId - The event ID or UID to delete
 * @param indexCache - Optional index cache to update
 * @returns Promise<boolean> - True if event was deleted, false if not found
 */
export async function deleteEvent(
  db: NostrIDBDatabase,
  eventId: string,
  indexCache?: IndexCache,
): Promise<boolean> {
  const end = startTimer("deleteEvent", db.name);
  try {
    const transaction = db.transaction("events", "readwrite");
    const objectStore = transaction.objectStore("events");

    const found = await findRow(objectStore, eventId);
    if (!found) {
      await transaction.commit();
      await transaction.done;
      return false;
    }

    // An address UID deletes the address with its archived versions
    const rows = [found];
    if (eventId.includes(":") && found.row.address === undefined) {
      const index = objectStore.index("address");
      const [keys, archived] = await Promise.all([
        index.getAllKeys(eventId),
        index.getAll(eventId),
      ]);
      archived.forEach((row, i) => rows.push({ key: keys[i], row }));
    }
    await deleteRows(objectStore, rows, indexCache);
    await transaction.commit();
    await transaction.done;
    return true;
  } finally {
    end();
  }
}

/**
 * Delete a replaceable event by pubkey and kind
 * @param db - The database instance
 * @param pubkey - The pubkey of the event author
 * @param kind - The kind of the replaceable event
 * @param identifier - Optional identifier for parameterized replaceable events
 * @param indexCache - Optional index cache to update
 * @returns Promise<boolean> - True if event was deleted, false if not found
 */
export async function deleteReplaceable(
  db: NostrIDBDatabase,
  pubkey: string,
  kind: number,
  identifier?: string,
  indexCache?: IndexCache,
): Promise<boolean> {
  if (!isReplaceableKind(kind) && !isAddressableKind(kind)) {
    throw new Error(`Kind ${kind} is not replaceable`);
  }

  const uid = `${kind}:${pubkey}:${identifier ?? ""}`;
  return await deleteEvent(db, uid, indexCache);
}

/**
 * Delete all replaceable events for a given pubkey and kind
 * @param db - The database instance
 * @param pubkey - The pubkey of the event author
 * @param kind - The kind of the replaceable events
 * @param indexCache - Optional index cache to update
 * @returns Promise<number> - Number of events deleted
 */
export async function deleteAllReplaceable(
  db: NostrIDBDatabase,
  pubkey: string,
  kind: number,
  indexCache?: IndexCache,
): Promise<number> {
  const end = startTimer("deleteAllReplaceable", db.name);
  try {
    if (!isReplaceableKind(kind) && !isAddressableKind(kind)) {
      throw new Error(`Kind ${kind} is not replaceable`);
    }

    const transaction = db.transaction("events", "readwrite");
    const objectStore = transaction.objectStore("events");

    // Get all events for this pubkey and kind
    const pubkeyIndex = objectStore.index("pubkey");
    const kindIndex = objectStore.index("kind");

    const pubkeyEvents = await pubkeyIndex.getAllKeys(pubkey);
    const kindEvents = await kindIndex.getAllKeys(kind);

    // Find intersection of pubkey and kind events
    const matchingEvents = pubkeyEvents.filter((id) => kindEvents.includes(id));

    let deletedCount = 0;
    const eventsToDelete: { event: StoredEvent; uid: string }[] = [];

    // Collect events to delete and their data for cache update
    for (const uid of matchingEvents) {
      const eventData = await objectStore.get(uid);
      if (eventData) {
        eventsToDelete.push({ event: eventData.event, uid });
        await objectStore.delete(uid);
        deletedCount++;
      }
    }

    await transaction.commit();
    await transaction.done;

    // Update index cache if provided
    if (indexCache && eventsToDelete.length > 0) {
      for (const { event, uid } of eventsToDelete) {
        indexCache.removeEvent(event, uid);
      }
    }

    return deletedCount;
  } finally {
    end();
  }
}

/**
 * Delete events matching the given filter
 * @param db - The database instance
 * @param filter - The filter to match events for deletion
 * @param indexCache - Optional index cache to update
 * @returns Promise<number> - Number of events deleted
 */
export async function deleteByFilter(
  db: NostrIDBDatabase,
  filter: Filter,
  indexCache?: IndexCache,
): Promise<number> {
  const eventIds = await getIdsForFilter(db, filter, indexCache);
  return await deleteEventsByIds(db, Array.from(eventIds), indexCache);
}

/**
 * Delete events matching the given filters
 * @param db - The database instance
 * @param filters - Array of filters to match events for deletion
 * @param indexCache - Optional index cache to update
 * @returns Promise<number> - Number of events deleted
 */
export async function deleteByFilters(
  db: NostrIDBDatabase,
  filters: Filter[],
  indexCache?: IndexCache,
): Promise<number> {
  const eventIds = await getIdsForFilters(db, filters, indexCache);
  return await deleteEventsByIds(db, Array.from(eventIds), indexCache);
}

/**
 * Delete events by their event IDs or storage keys. Each deletes exactly one
 * event; deleting the latest version of an address that kept history makes
 * its newest older version the latest.
 * @param db - The database instance
 * @param eventIds - Array of event IDs or storage keys to delete
 * @param indexCache - Optional index cache to update
 * @returns Promise<number> - Number of events deleted
 */
export async function deleteEventsByIds(
  db: NostrIDBDatabase,
  eventIds: string[],
  indexCache?: IndexCache,
): Promise<number> {
  const end = startTimer("deleteEventsByIds", db.name);
  try {
    if (eventIds.length === 0) return 0;

    const transaction = db.transaction("events", "readwrite");
    const objectStore = transaction.objectStore("events");

    const rows = new Map<string, StoredRow>();
    for (const eventId of eventIds) {
      const found = await findRow(objectStore, eventId);
      if (found) rows.set(found.key, found);
    }
    await deleteRows(objectStore, [...rows.values()], indexCache);

    await transaction.commit();
    await transaction.done;
    return rows.size;
  } finally {
    end();
  }
}

/**
 * Delete all events from the database
 * @param db - The database instance
 * @param indexCache - Optional index cache to clear
 * @returns Promise<void>
 */
export async function deleteAllEvents(
  db: NostrIDBDatabase,
  indexCache?: IndexCache,
): Promise<void> {
  const end = startTimer("deleteAllEvents", db.name);
  try {
    const transaction = db.transaction("events", "readwrite");
    await transaction.objectStore("events").clear();
    await transaction.commit();
    await transaction.done;

    // Clear index cache if provided
    if (indexCache) {
      indexCache.clear();
    }
  } finally {
    end();
  }
}
