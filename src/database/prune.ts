import type { StoredEvent } from "../lib/nostr.js";
import { logger, startTimer } from "../debug.js";
import { countEvents } from "./query-misc.js";
import { NostrIDBDatabase } from "./schema.js";

const log = logger.extend("prune");

/**
 * Remove a number of events from the database based on when they were last used.
 * Pruning an address also removes its archived versions.
 * @param db the database
 * @param maxEvents the max number of events to leave in the db
 * @returns the storage keys that were removed
 */
export async function pruneLastUsed(
  db: NostrIDBDatabase,
  maxEvents: number,
  skip?: (event: StoredEvent) => boolean,
) {
  const end = startTimer("pruneLastUsed", db.name);
  try {
    const count = await countEvents(db);
    if (count <= maxEvents) return [];
    const diff = count - maxEvents;

    if (diff <= 0) return [];

    log(`Pruning database to ${maxEvents}`);

    const used = (await db.getAll("used")).sort((a, b) => a.date - b.date);

    // Resolve which UIDs to delete before opening write transactions.
    // Opening write transactions and then awaiting unrelated reads inside the
    // loop causes IDB to auto-commit the write transactions prematurely.
    const uidsToDelete: string[] = [];
    let i = diff;
    for (const entry of used) {
      if (i <= 0) break;
      const uid = entry.uid;
      if (skip) {
        const row = await db.get("events", uid);
        if (row && skip(row.event)) continue;
      }
      uidsToDelete.push(uid);
      // Archived versions are deleted with their address and count toward the total
      const archived = uid.includes(":")
        ? await db.countFromIndex("events", "address", uid)
        : 0;
      i -= 1 + archived;
    }

    if (uidsToDelete.length === 0) return [];

    const eventsTransaction = db.transaction("events", "readwrite");
    const usedTransaction = db.transaction("used", "readwrite");

    const promises: Promise<void>[] = [];
    const archivedKeys: string[] = [];
    const addressIndex = eventsTransaction.store.index("address");
    for (const uid of uidsToDelete) {
      promises.push(eventsTransaction.store.delete(uid));
      promises.push(usedTransaction.store.delete(uid));
      // Archived versions follow their address
      if (uid.includes(":"))
        promises.push(
          addressIndex.getAllKeys(uid).then(async (keys) => {
            archivedKeys.push(...keys);
            await Promise.all(
              keys.map((key) => eventsTransaction.store.delete(key)),
            );
          }),
        );
    }

    // The events transaction auto-commits once the archived-version lookups
    // have queued their deletes; an explicit commit would cut them off.
    usedTransaction.commit();
    await Promise.all([
      ...promises,
      eventsTransaction.done,
      usedTransaction.done,
    ]);
    log(`Removed ${uidsToDelete.length + archivedKeys.length} old events`);
    return [...uidsToDelete, ...archivedKeys];
  } finally {
    end();
  }
}
