import type { StoredEvent } from "../lib/nostr.js";
import { isAddressableKind, isReplaceableKind } from "../lib/nostr.js";
import { getEventUID, isAddressKind } from "./common.js";
import type { Filter } from "../lib/nostr.js";
import { IndexCache } from "../cache/index-cache.js";
import { getIdsForFilter, getIdsForFilters } from "./query-filter.js";
import type { NostrIDBDatabase } from "./schema.js";
import { startTimer } from "../debug.js";

/**
 * Delete a single event by its ID or UID. Deleting the latest version of a
 * replaceable event by its UID also deletes its archived versions.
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

    // First check if the event exists
    const existingEvent = await objectStore.get(eventId);
    if (!existingEvent) {
      await transaction.commit();
      await transaction.done;
      return false;
    }

    // Delete the event and, for an address, its archived versions
    const removed = [{ key: eventId, event: existingEvent.event }];
    if (
      existingEvent.address === undefined &&
      isAddressKind(existingEvent.event.kind) &&
      eventId === getEventUID(existingEvent.event)
    ) {
      for (const row of await objectStore.index("address").getAll(eventId))
        removed.push({ key: row.event.id, event: row.event });
    }
    await Promise.all(removed.map(({ key }) => objectStore.delete(key)));
    await transaction.commit();
    await transaction.done;

    // Update index cache if provided
    if (indexCache) {
      for (const { key, event } of removed) indexCache.removeEvent(event, key);
    }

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
 * Delete events by their IDs
 * @param db - The database instance
 * @param eventIds - Array of event IDs to delete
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

    let deletedCount = 0;
    const eventsToDelete: { event: StoredEvent; key: string }[] = [];

    // Collect events to delete and their data for cache update
    for (const eventId of eventIds) {
      const eventData = await objectStore.get(eventId);
      if (eventData) {
        eventsToDelete.push({ event: eventData.event, key: eventId });
        await objectStore.delete(eventId);
        deletedCount++;
      }
    }

    await transaction.commit();
    await transaction.done;

    // Update index cache if provided
    if (indexCache && eventsToDelete.length > 0) {
      for (const { event, key } of eventsToDelete) {
        indexCache.removeEvent(event, key);
      }
    }

    return deletedCount;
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
