import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { openDB, NOSTR_IDB_VERSION } from "../database.js";
import { addEvents, updateUsed } from "../insert.js";
import { getEventUID } from "../common.js";
import {
  deleteByFilter,
  deleteEvent,
  deleteEventsByIds,
  deleteReplaceable,
} from "../delete.js";
import { pruneLastUsed } from "../prune.js";
import { countEventsForFilters, getEventsForFilters } from "../query-filter.js";
import { getSyncPairsForFilters } from "../query-sync.js";
import { getEventsPage } from "../pagination.js";
import { getReplaceableEvents } from "../query-misc.js";
import { IndexCache } from "../../cache/index-cache.js";
import type { NostrIDBDatabase } from "../schema.js";
import { createTestEvent, getTestPublicKey } from "../../__tests__/helpers.js";

const history = { keepHistory: true };
const profile = (created_at: number) =>
  createTestEvent({
    kind: 0,
    created_at,
    // unique content: identical fields would hash to the same event id
    content: `v${created_at} ${Math.random()}`,
  });
const article = (created_at: number, d = "a") =>
  createTestEvent({ kind: 30023, created_at, tags: [["d", d]] });

describe("replaceable history", () => {
  let db: NostrIDBDatabase;
  const pubkey = getTestPublicKey();

  beforeEach(async () => {
    db = await openDB("test-history-" + Date.now() + Math.random());
  });

  afterEach(() => db.close());

  const keys = async () => (await db.getAllKeys("events")).sort();

  it("archives the displaced version under its event id", async () => {
    const v1 = profile(1000);
    const v2 = profile(2000);
    await addEvents(db, [v1], undefined, history);
    await addEvents(db, [v2], undefined, history);

    const uid = getEventUID(v2);
    expect(await keys()).toEqual([uid, v1.id].sort());
    expect((await db.get("events", uid))?.event.id).toBe(v2.id);
    expect((await db.get("events", v1.id))?.address).toBe(uid);
    expect((await db.get("events", uid))?.address).toBeUndefined();
  });

  it("archives versions that arrive late, and in one batch", async () => {
    const [v1, v2, v3] = [profile(1000), profile(2000), profile(3000)];
    await addEvents(db, [v2], undefined, history);
    await addEvents(db, [v3, v1], undefined, history);
    // re-adding an archived version is a no-op
    await addEvents(db, [v1, v2], undefined, history);

    expect(await keys()).toEqual([getEventUID(v1), v1.id, v2.id].sort());
    expect((await db.get("events", getEventUID(v1)))?.event.id).toBe(v3.id);
  });

  it("discards older versions without keepHistory", async () => {
    await addEvents(db, [profile(2000)]);
    await addEvents(db, [profile(1000), profile(3000)]);
    expect(await db.count("events")).toBe(1);
  });

  it("keeps metadata with archived versions", async () => {
    const v1 = profile(1000);
    await addEvents(db, [v1], new Map([[v1.id, { seen: 1 }]]), history);
    await addEvents(db, [profile(2000)], undefined, history);
    expect((await db.get("events", v1.id))?.metadata).toEqual({ seen: 1 });
  });

  it("trims archived versions beyond maxVersions, oldest first", async () => {
    const versions = [1000, 2000, 3000, 4000].map(profile);
    for (const v of versions)
      await addEvents(db, [v], undefined, { ...history, maxVersions: 2 });
    expect(await keys()).toEqual(
      [getEventUID(versions[0]), versions[1].id, versions[2].id].sort(),
    );
  });

  it("restores an archived version as latest without a constraint error", async () => {
    const [v1, v2] = [profile(1000), profile(2000)];
    await addEvents(db, [v1, v2], undefined, history);
    await db.delete("events", getEventUID(v2)); // latest gone, archive remains
    await addEvents(db, [v1], undefined, history);
    expect(await keys()).toEqual([getEventUID(v1)]);
  });

  it("returns every version from filter queries, sync pairs and pages", async () => {
    const versions = [profile(1000), profile(2000), profile(3000)];
    const ids = versions.map((v) => v.id).sort();
    await addEvents(db, versions, undefined, history);
    const filter = { kinds: [0], authors: [pubkey] };

    const events = await getEventsForFilters(db, [filter], new IndexCache());
    expect(events.map((e) => e.id).sort()).toEqual(ids);
    expect(await countEventsForFilters(db, [filter])).toBe(3);
    expect(
      (await getSyncPairsForFilters(db, [filter])).map((p) => p.id).sort(),
    ).toEqual(ids);
    const page = await getEventsPage(db, filter);
    expect(page.events.map((e) => e.id)).toEqual(
      [...versions].reverse().map((v) => v.id),
    );
    // limits apply across versions
    const limited = await getEventsForFilters(db, [{ ...filter, limit: 1 }]);
    expect(limited.map((e) => e.id)).toEqual([versions[2].id]);
    // lookups by id find archived versions
    const byId = await getEventsForFilters(db, [{ ids: [versions[0].id] }]);
    expect(byId.map((e) => e.id)).toEqual([versions[0].id]);
    // getReplaceableEvents still returns only the latest
    const latest = await getReplaceableEvents(db, [{ kind: 0, pubkey }]);
    expect(latest.map((e) => e.id)).toEqual([versions[2].id]);
  });

  it("separates addressable histories by d tag", async () => {
    await addEvents(
      db,
      [article(1000, "a"), article(2000, "a"), article(1500, "b")],
      undefined,
      history,
    );
    const events = await getEventsForFilters(db, [
      { kinds: [30023], "#d": ["a"] },
    ]);
    expect(events).toHaveLength(2);
    expect((await db.getAllKeys("events", undefined)).length).toBe(3);
  });

  it("deleting an address deletes its history", async () => {
    const [v1, v2, v3] = [profile(1000), profile(2000), profile(3000)];
    const other = article(1000);
    await addEvents(db, [v1, v2, v3, other], undefined, history);

    expect(await deleteEvent(db, v1.id)).toBe(true);
    expect(await keys()).toEqual(
      [getEventUID(v3), v2.id, getEventUID(other)].sort(),
    );

    expect(await deleteReplaceable(db, pubkey, 0)).toBe(true);
    expect(await keys()).toEqual([getEventUID(other)]);
  });

  it("pruning an address prunes its history", async () => {
    const [v1, v2] = [profile(1000), profile(2000)];
    const note = createTestEvent({ kind: 1, created_at: 5000 });
    await addEvents(db, [v1, v2, note], undefined, history);
    await updateUsed(db, [getEventUID(v2)]);
    await new Promise((r) => setTimeout(r, 1100));
    await updateUsed(db, [note.id]);

    const removed = await pruneLastUsed(db, 1);
    expect(removed.sort()).toEqual([getEventUID(v2), v1.id].sort());
    expect(await keys()).toEqual([note.id]);
  });
});

/** Two profile versions with the same timestamp, ordered by ascending id */
function tiedProfiles(created_at = 1000) {
  return [profile(created_at), profile(created_at)].sort((a, b) =>
    a.id < b.id ? -1 : 1,
  );
}

describe.each([
  ["without history", {}],
  ["with history", { keepHistory: true }],
])("equal timestamps %s", (_, options) => {
  let db: NostrIDBDatabase;
  beforeEach(async () => {
    db = await openDB("test-history-tie-" + Date.now() + Math.random());
  });
  afterEach(() => db.close());

  const latestId = async (uid: string) =>
    (await db.get("events", uid))?.event.id;

  it("keeps the lowest id as latest when the higher id arrives first", async () => {
    const [low, high] = tiedProfiles();
    await addEvents(db, [high], undefined, options);
    await addEvents(db, [low], undefined, options);
    expect(await latestId(getEventUID(low))).toBe(low.id);
  });

  it("keeps the lowest id as latest when the lower id arrives first", async () => {
    const [low, high] = tiedProfiles();
    await addEvents(db, [low], undefined, options);
    await addEvents(db, [high], undefined, options);
    expect(await latestId(getEventUID(low))).toBe(low.id);
  });

  it("keeps the lowest id as latest within one batch", async () => {
    const [low, high] = tiedProfiles();
    await addEvents(db, [high, low], undefined, options);
    expect(await latestId(getEventUID(low))).toBe(low.id);
  });
});

describe("exact event deletion", () => {
  let db: NostrIDBDatabase;
  const pubkey = getTestPublicKey();
  beforeEach(async () => {
    db = await openDB("test-history-delete-" + Date.now() + Math.random());
  });
  afterEach(() => db.close());

  const keys = async () => (await db.getAllKeys("events")).sort();

  it("deletes the latest version by its event id without history", async () => {
    const v1 = profile(1000);
    await addEvents(db, [v1]);
    expect(await deleteEvent(db, v1.id)).toBe(true);
    expect(await db.count("events")).toBe(0);
    expect(await deleteEvent(db, v1.id)).toBe(false);
  });

  it("deletes only the latest version and promotes the newest older one", async () => {
    const [v1, v2, v3] = [profile(1000), profile(2000), profile(3000)];
    await addEvents(db, [v1, v2, v3], undefined, history);
    const cache = new IndexCache();
    cache.setPubkeyIndex(pubkey, await keys());

    expect(await deleteEvent(db, v3.id, cache)).toBe(true);
    const uid = getEventUID(v3);
    expect(await keys()).toEqual([uid, v1.id].sort());
    const latest = await db.get("events", uid);
    expect(latest?.event.id).toBe(v2.id);
    expect(latest?.address).toBeUndefined();
    const [replaceable] = await getReplaceableEvents(db, [{ kind: 0, pubkey }]);
    expect(replaceable.id).toBe(v2.id);
    // the cached index follows the promoted version to the address key
    expect([...cache.getPubkeyIndex(pubkey)!].sort()).toEqual(
      [uid, v1.id].sort(),
    );
  });

  it("promotes the lowest id among equal-timestamp older versions", async () => {
    const [low, high] = tiedProfiles(1000);
    const v2 = profile(2000);
    await addEvents(db, [high, low, v2], undefined, history);
    await deleteEvent(db, v2.id);
    expect((await db.get("events", getEventUID(v2)))?.event.id).toBe(low.id);
  });

  it("deletes an older version without touching the latest", async () => {
    const [v1, v2] = [profile(1000), profile(2000)];
    await addEvents(db, [v1, v2], undefined, history);
    expect(await deleteEvent(db, v1.id)).toBe(true);
    expect(await keys()).toEqual([getEventUID(v2)]);
    expect((await db.get("events", getEventUID(v2)))?.event.id).toBe(v2.id);
  });

  it("still deletes a whole address by its UID", async () => {
    const [v1, v2] = [profile(1000), profile(2000)];
    await addEvents(db, [v1, v2], undefined, history);
    expect(await deleteEvent(db, getEventUID(v2))).toBe(true);
    expect(await db.count("events")).toBe(0);
  });

  it("deleteByFilters by id removes exactly the latest version", async () => {
    const [v1, v2] = [profile(1000), profile(2000)];
    await addEvents(db, [v1, v2], undefined, history);
    expect(await deleteByFilter(db, { ids: [v2.id] })).toBe(1);
    expect(await keys()).toEqual([getEventUID(v1)]);
    expect((await db.get("events", getEventUID(v1)))?.event.id).toBe(v1.id);
  });

  it("deleteEventsByIds accepts event ids of latest versions", async () => {
    const [v1, v2] = [profile(1000), profile(2000)];
    const note = createTestEvent({ kind: 1 });
    await addEvents(db, [v1, v2, note], undefined, history);
    expect(await deleteEventsByIds(db, [v2.id, note.id, "missing"])).toBe(2);
    expect(await keys()).toEqual([getEventUID(v1)]);
  });
});

describe("v4 upgrade", () => {
  it("adds the address index to an existing v3 database", async () => {
    const name = "test-history-upgrade-" + Date.now();
    await new Promise<void>((resolve, reject) => {
      const request = indexedDB.open(name, 3);
      request.onupgradeneeded = () => {
        const events = request.result.createObjectStore("events");
        events.createIndex("id", "event.id", { unique: true });
        events.createIndex("pubkey", "event.pubkey");
        events.createIndex("kind", "event.kind");
        events.createIndex("created_at", "event.created_at");
        events.createIndex("tags", "tags", { multiEntry: true });
        const used = request.result.createObjectStore("used", {
          keyPath: "uid",
        });
        used.createIndex("date", "date");
        const v1 = profile(1000);
        events.put({ event: v1, tags: [] }, getEventUID(v1));
      };
      request.onsuccess = () => {
        request.result.close();
        resolve();
      };
      request.onerror = () => reject(request.error);
    });

    const db = await openDB(name);
    expect(db.version).toBe(NOSTR_IDB_VERSION);
    expect(db.transaction("events").store.indexNames.contains("address")).toBe(
      true,
    );
    await addEvents(db, [profile(2000)], undefined, history);
    expect(await db.count("events")).toBe(2);
    db.close();
  });
});
