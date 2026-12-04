import type { StoredEvent } from "../lib/nostr.js";
import { isAddressableKind, isReplaceableKind } from "../lib/nostr.js";

const LETTERS = "abcdefghijklmnopqrstuvwxyz";

/** An array of common indexable tags */
export const INDEXABLE_TAGS = (LETTERS + LETTERS.toUpperCase()).split("");

/** Cashing symbol for event UID */
export const EventUIDSymbol = Symbol.for("event-uid");

/** Returns an events tags as an array of string for indexing */
export function getEventTags(event: StoredEvent): string[] {
  return event.tags
    .filter(
      (t) =>
        t.length >= 2 && t[0].length === 1 && INDEXABLE_TAGS.includes(t[0]),
    )
    .map((t) => t[0] + t[1]);
}

/** Returns the events Unique ID */
export function getEventUID(event: StoredEvent): string {
  if (Reflect.has(event, EventUIDSymbol))
    return Reflect.get(event, EventUIDSymbol) as string;

  let uid: string;
  if (isReplaceableKind(event.kind) || isAddressableKind(event.kind)) {
    const d = event.tags.find((t) => t[0] === "d")?.[1];
    uid = "" + event.kind + ":" + event.pubkey + ":" + (d ?? "");
  } else {
    uid = event.id;
  }

  Reflect.set(event, EventUIDSymbol, uid);
  return uid;
}

/** Caching symbol for the primary key an event is stored under */
export const StorageKeySymbol = Symbol.for("event-storage-key");

/** Whether the event is a replaceable or addressable kind */
export function isAddressKind(kind: number): boolean {
  return isReplaceableKind(kind) || isAddressableKind(kind);
}

/** Records the primary key an event is stored under when it differs from its UID */
export function setStorageKey(event: StoredEvent, key: string) {
  if (key === getEventUID(event))
    Reflect.deleteProperty(event, StorageKeySymbol);
  else Reflect.set(event, StorageKeySymbol, key);
}

/**
 * Returns the primary key an event is stored under. Archived versions of
 * replaceable events are keyed by their ID; everything else by its UID.
 */
export function getStorageKey(event: StoredEvent): string {
  return (
    (Reflect.get(event, StorageKeySymbol) as string | undefined) ??
    getEventUID(event)
  );
}

/**
 * Orders versions of an address newest first: the later `created_at` wins,
 * and on equal timestamps the lowest event ID wins (NIP-01).
 */
export function compareVersions(
  a: Pick<StoredEvent, "created_at" | "id">,
  b: Pick<StoredEvent, "created_at" | "id">,
): number {
  return (
    b.created_at - a.created_at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  );
}

/** Whether `a` replaces `b` as the latest version of an address */
export function isNewerVersion(
  a: Pick<StoredEvent, "created_at" | "id">,
  b: Pick<StoredEvent, "created_at" | "id">,
): boolean {
  return compareVersions(a, b) < 0;
}
