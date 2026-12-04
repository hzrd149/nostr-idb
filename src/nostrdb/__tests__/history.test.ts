import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { NostrIDB } from "../nostrdb.js";
import { openDB } from "../../database/database.js";
import { getEventUID } from "../../database/common.js";
import type { NostrEvent } from "../../lib/nostr.js";
import type { NostrIDBDatabase } from "../../database/schema.js";
import { createTestEvent, getTestPublicKey } from "../../__tests__/helpers.js";

const profile = (created_at: number) =>
  createTestEvent({ kind: 0, created_at, content: `v${created_at}` });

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
