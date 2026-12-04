import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { NostrIDB } from "../nostrdb.js";
import { openDB } from "../../database/database.js";
import { getEventUID } from "../../database/common.js";
import type { NostrEvent } from "../../lib/nostr.js";
import type { NostrIDBDatabase } from "../../database/schema.js";
import { createTestEvent, getTestPublicKey } from "../../__tests__/helpers.js";

const profile = (created_at: number) =>
  createTestEvent({
    kind: 0,
    created_at,
    // unique content: identical fields would hash to the same event id
    content: `v${created_at} ${Math.random()}`,
  });

describe("NostrIDB keepHistory", () => {
  let db: NostrIDBDatabase;
  let nostrDB: NostrIDB;
  const pubkey = getTestPublicKey();
  const filter = { kinds: [0], authors: [pubkey] };
  const ids = (events: { id: string }[]) => events.map((e) => e.id).sort();
  // A long write interval keeps added events pending until settle() runs
  const settle = () => new Promise((r) => setTimeout(r, 450));

  beforeEach(async () => {
    db = await openDB("test-nostrdb-history-" + Date.now() + Math.random());
    nostrDB = new NostrIDB(db, {
      writeInterval: 200,
      pruneInterval: 100000,
      keepHistory: true,
    });
    // Let the initial flush pass so later adds stay queued
    await new Promise((r) => setTimeout(r, 20));
  });

  afterEach(async () => {
    await nostrDB.stop();
    db.close();
  });

  it("stores every version, pending and committed", async () => {
    const [v1, v2, v3] = [profile(1000), profile(2000), profile(3000)];
    await nostrDB.add(v2);
    await nostrDB.add(v3);
    await nostrDB.add(v1);

    // pending versions are all visible before the flush
    expect(ids(await nostrDB.query(filter))).toEqual(ids([v1, v2, v3]));
    expect(ids(await nostrDB.syncPairs(filter))).toEqual(ids([v1, v2, v3]));

    await settle();
    expect(await db.count("events")).toBe(3);
    expect(ids(await nostrDB.query(filter))).toEqual(ids([v1, v2, v3]));
    expect((await nostrDB.replaceable(0, pubkey))?.id).toBe(v3.id);
    expect((await nostrDB.event(v1.id))?.id).toBe(v1.id);
  });

  it("does not overwrite the cached latest with an archived version", async () => {
    const [v1, v2] = [profile(1000), profile(2000)];
    await nostrDB.add(v1);
    await nostrDB.add(v2);
    await settle();

    // Load the archived version into the event map first
    await nostrDB.query({ ids: [v1.id] });
    nostrDB.eventMap.clear();
    await nostrDB.query({ ids: [v1.id] });
    expect(nostrDB.eventMap.get(getEventUID(v2))?.id).not.toBe(v1.id);
    expect(nostrDB.eventMap.get(v1.id)?.id).toBe(v1.id);

    // A cached query still returns both versions
    expect(ids(await nostrDB.query(filter))).toEqual(ids([v1, v2]));
    expect(ids(await nostrDB.query(filter))).toEqual(ids([v1, v2]));
    expect((await nostrDB.replaceable(0, pubkey))?.id).toBe(v2.id);
  });

  it("notifies subscribers of every new version, once", async () => {
    const [v1, v2] = [profile(1000), profile(2000)];
    await nostrDB.add(v2);
    await settle();

    const seen: string[] = [];
    const controller = new AbortController();
    const done = (async () => {
      for await (const event of nostrDB.subscribe(filter, {
        signal: controller.signal,
      }))
        seen.push(event.id);
    })();
    await settle();
    await nostrDB.add(v1);
    await nostrDB.add(v1);
    await settle();
    controller.abort();
    await done;
    expect(seen.sort()).toEqual(ids([v1, v2]));
  });

  it("deleteReplaceable removes every version", async () => {
    await nostrDB.add(profile(1000));
    await nostrDB.add(profile(2000));
    await settle();
    await nostrDB.query(filter);

    expect(await nostrDB.deleteReplaceable(pubkey, 0)).toBe(true);
    expect(await db.count("events")).toBe(0);
    expect(nostrDB.eventMap.size).toBe(0);
    expect(await nostrDB.query(filter)).toEqual([]);
  });

  it("deleteEvent(id) on the latest removes one version and promotes the next", async () => {
    const [v1, v2, v3] = [profile(1000), profile(2000), profile(3000)];
    for (const v of [v1, v2, v3]) await nostrDB.add(v);
    await settle();
    await nostrDB.query(filter); // warm the event map and index cache

    expect(await nostrDB.deleteEvent(v3.id)).toBe(true);
    expect((await nostrDB.replaceable(0, pubkey))?.id).toBe(v2.id);
    expect(ids(await nostrDB.query(filter))).toEqual(ids([v1, v2]));
    expect(await nostrDB.count(filter)).toBe(2);
    expect(await nostrDB.event(v3.id)).toBeUndefined();
  });

  it("keeps the lowest id as latest for equal timestamps", async () => {
    const [low, high] = [profile(1000), profile(1000)].sort((a, b) =>
      a.id < b.id ? -1 : 1,
    );
    await nostrDB.add(high);
    await nostrDB.add(low);
    await settle();
    expect((await nostrDB.replaceable(0, pubkey))?.id).toBe(low.id);
    expect(ids(await nostrDB.query(filter))).toEqual(ids([low, high]));
  });

  it("keeps the lowest id for equal timestamps without history", async () => {
    const plain = new NostrIDB(
      await openDB("test-nostrdb-tie-" + Date.now() + Math.random()),
      { writeInterval: 200, pruneInterval: 100000 },
    );
    await new Promise((r) => setTimeout(r, 20));
    const [low, high] = [profile(1000), profile(1000)].sort((a, b) =>
      a.id < b.id ? -1 : 1,
    );
    // both stay queued together, then both arrive in separate batches
    await plain.add(high);
    await plain.add(low);
    await settle();
    expect((await plain.replaceable(0, pubkey))?.id).toBe(low.id);
    await plain.add(high);
    await settle();
    expect((await plain.replaceable(0, pubkey))?.id).toBe(low.id);
    await plain.stop();
  });

  it("keeps the latest-only behaviour by default", async () => {
    const plain = new NostrIDB(
      await openDB("test-nostrdb-nohistory-" + Date.now()),
      { writeInterval: 10, pruneInterval: 100000 },
    );
    await plain.add(profile(2000));
    await plain.add(profile(1000));
    await settle();
    expect(await plain.query(filter)).toHaveLength(1);
    await plain.stop();
  });
});
