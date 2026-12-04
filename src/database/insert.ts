import { unwrap } from "idb";
import { startTimer } from "../debug.js";
import { type StoredEvent, validateEvent } from "../lib/nostr.js";
import {
  compareVersions,
  getEventTags,
  getEventUID,
  isAddressKind,
  isNewerVersion,
} from "./common.js";
import type { NostrIDBDatabase, Schema } from "./schema.js";

type Row = Schema["events"]["value"];

/** Options for retaining replaced versions of replaceable and addressable events */
export type HistoryOptions = {
  /** Keep older versions under their event ID instead of discarding them. Defaults to false */
  keepHistory?: boolean;
  /** Maximum archived (non-latest) versions kept per address. Defaults to Infinity */
  maxVersions?: number;
};

/** A row written by {@link addEvents} and the primary key it was stored under */
export type WrittenEvent<TEvent extends StoredEvent = StoredEvent> = {
  key: string;
  event: TEvent;
};

/**
 * Add events, optionally replacing sidecars by exact event ID (undefined clears).
 *
 * With `history.keepHistory`, the newest version of an address stays under its
 * UID and older versions are archived under their event ID, so filter queries
 * return every stored version. Resolves with the rows written.
 */
export async function addEvents<TEvent extends StoredEvent>(
  db: NostrIDBDatabase,
  events: TEvent[],
  metadata: ReadonlyMap<string, unknown> = new Map(),
  history: HistoryOptions = {},
): Promise<WrittenEvent<TEvent>[]> {
  const end = startTimer("addEvents", db.name);
  try {
    // filter out invalid events
    events = events.filter((event) => validateEvent(event));

    const snapshots = new Map(
      Array.from(metadata, ([id, value]) => [id, structuredClone(value)]),
    );
    const groups = new Map<string, TEvent[]>();
    for (const event of events) {
      const uid = getEventUID(event);
      const group = groups.get(uid);
      if (group) group.push(event);
      else groups.set(uid, [event]);
    }
    const maxVersions = history.maxVersions ?? Infinity;
    const written: WrittenEvent<TEvent>[] = [];
    const writeTransaction = db.transaction("events", "readwrite");
    // Native requests avoid allocating an unused Promise for every write.
    // Request errors abort the transaction and reject its done Promise.
    const store = unwrap(writeTransaction.objectStore("events"));
    const createRow = (event: TEvent, sidecar: unknown): Row => {
      const row: Row = { event, tags: getEventTags(event) };
      if (sidecar !== undefined) row.metadata = sidecar;
      return row;
    };

    /** Write a group of versions of one address, archiving every non-latest version. */
    const writeVersions = async (uid: string, group: TEvent[]) => {
      let row = await writeTransaction.store.get(uid);
      let changed = false;
      const archive = new Map<string, Row>();
      for (const event of group) {
        const sameEvent = row?.event.id === event.id;
        if (row && !sameEvent && !isNewerVersion(event, row.event)) {
          // An older version: archive it unless it is already stored
          const existing =
            archive.get(event.id) ??
            (await writeTransaction.store.get(event.id));
          if (existing && !snapshots.has(event.id)) continue;
          const sidecar = snapshots.has(event.id)
            ? snapshots.get(event.id)
            : existing?.metadata;
          archive.set(event.id, { ...createRow(event, sidecar), address: uid });
          continue;
        }
        // A newer version displaces the current one into the archive
        if (row && !sameEvent)
          archive.set(row.event.id, { ...row, address: uid });
        const sidecar = snapshots.has(event.id)
          ? snapshots.get(event.id)
          : sameEvent
            ? row?.metadata
            : undefined;
        row = createRow(event, sidecar);
        changed = true;
      }
      // Write the latest first: it releases the displaced event's ID in the
      // unique "id" index before that event is re-added under its own key.
      if (changed) {
        // The new latest may already be archived (e.g. after its successor was deleted)
        store.delete(row!.event.id);
        store.put(row!, uid);
        written.push({ key: uid, event: row!.event as TEvent });
      }
      for (const [id, archived] of archive) {
        store.put(archived, id);
        written.push({ key: id, event: archived.event as TEvent });
      }

      if (archive.size > 0 && Number.isFinite(maxVersions)) {
        const archived = await writeTransaction.store
          .index("address")
          .getAll(uid);
        if (archived.length > maxVersions) {
          archived.sort((a, b) => compareVersions(a.event, b.event));
          for (const old of archived.slice(Math.max(0, maxVersions)))
            store.delete(old.event.id);
        }
      }
    };

    const writes = Array.from(groups, async ([uid, group]) => {
      if (history.keepHistory && isAddressKind(group[0].kind))
        return writeVersions(uid, group);

      let row = await writeTransaction.store.get(uid);
      let changed = false;
      for (const event of group) {
        const sameEvent = row?.event.id === event.id;
        if (
          row &&
          !sameEvent &&
          isAddressKind(event.kind) &&
          !isNewerVersion(event, row.event)
        )
          continue;
        const sidecar = snapshots.has(event.id)
          ? snapshots.get(event.id)
          : sameEvent
            ? row?.metadata
            : undefined;
        row = createRow(event, sidecar);
        changed = true;
      }
      if (changed) {
        store.put(row!, uid);
        written.push({ key: uid, event: row!.event as TEvent });
      }
    });
    const queued = Promise.all(writes).then(() => writeTransaction.commit());
    await Promise.all([queued, writeTransaction.done]);
    return written;
  } finally {
    end();
  }
}

/** Update the last used timestamp of the given uids */
export async function updateUsed(db: NostrIDBDatabase, uids: Iterable<string>) {
  const end = startTimer("updateUsed", db.name);
  try {
    const trans = db.transaction("used", "readwrite");
    const store = unwrap(trans.objectStore("used"));
    const nowUnix = Math.floor(new Date().valueOf() / 1000);

    for (const uid of uids) {
      store.put({
        uid,
        date: nowUnix,
      });
    }

    trans.commit();
    await trans.done;
  } finally {
    end();
  }
}
