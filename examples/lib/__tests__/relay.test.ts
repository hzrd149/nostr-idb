import { defer, of } from "rxjs";
import { afterEach, expect, it, vi } from "vitest";
import { createTestEvent } from "../../../src/__tests__/helpers.js";
import { NostrIDB, openDB } from "../../../src/index.js";
import { IdbSyncStore } from "../idb-store.ts";
import { pool } from "../pool.ts";
import { ImportSession } from "../relay.ts";

afterEach(() => vi.restoreAllMocks());

it("imports only missing IDs on NIP-77 relays and uses REQ on other relays", async () => {
  const db = await openDB("test-relay-import-" + Date.now());
  const nostr = new NostrIDB(db);
  const local = createTestEvent({ kind: 1, created_at: 1 });
  const missing = createTestEvent({ kind: 1, created_at: 2 });
  const urls = ["wss://a.example", "wss://b.example", "wss://c.example"];
  const filter = { kinds: [1], limit: 10 };
  const pairs = vi.spyOn(nostr, "syncPairs");
  const query = vi.spyOn(nostr, "query");
  try {
    await nostr.add(local);
    for (const url of urls) {
      const relay = pool.relay(url);
      const capable = url !== urls[2];
      vi.spyOn(relay, "getSupported").mockResolvedValue(capable ? [77] : []);
      vi.spyOn(relay, "negentropy").mockImplementation((store, f) =>
        defer(async () => {
          if (Array.isArray(store)) throw new Error("expected inventory store");
          expect(await store.getSyncPairs!(f)).toEqual([
            { id: local.id, created_at: 1 },
          ]);
          return { have: [], need: [missing.id] };
        }),
      );
      vi.spyOn(relay, "req").mockImplementation((filters) => {
        expect(filters).toEqual(capable ? { ids: [missing.id] } : [filter]);
        return of(
          { type: "EVENT" as const, from: url, id: "req", event: missing },
          { type: "EOSE" as const, from: url, id: "req" },
        );
      });
    }
    const imported = vi.fn();
    let session!: ImportSession;
    await new Promise<void>((done) => {
      session = new ImportSession(
        urls,
        [filter],
        {
          mode: "snapshot",
          maxPerRelay: 100,
          syncStore: new IdbSyncStore(nostr),
        },
        imported,
        () => {},
        done,
      );
    });
    expect(session.runs.map((r) => [r.method, r.status])).toEqual([
      ["NIP-77", "done"],
      ["NIP-77", "done"],
      ["REQ", "done"],
    ]);
    expect(imported).toHaveBeenCalledTimes(1);
    expect(pairs).toHaveBeenCalledExactlyOnceWith([filter]);
    expect(query).not.toHaveBeenCalled();
  } finally {
    await nostr.stop();
    db.close();
  }
});
