import { describe, expect, it, vi } from "vitest";
import { createTestEvent } from "../../__tests__/helpers.js";
import { NostrIDB } from "../../nostrdb/nostrdb.js";
import { openDB } from "../database.js";
import { addEvents } from "../insert.js";
import { getEventsForFilters } from "../query-filter.js";
import type { Filter } from "../../lib/nostr.js";
import {
  getSyncPairsForFilter,
  getSyncPairsForFilters,
} from "../query-sync.js";

describe("NIP-77 inventories", () => {
  it("selects the same inventory as full queries with per-filter limits", async () => {
    const db = await openDB("test-sync-filters-" + Date.now());
    const events = [1, 2, 3, 4].map((time) =>
      createTestEvent({ kind: time % 2 ? 1 : 7, created_at: time }),
    );
    await addEvents(db, events);
    try {
      const cases: Filter[][] = [
        [{}],
        [{ limit: 0 }],
        [{ limit: 1 }],
        [
          { until: 3, limit: 1 },
          { kinds: [7], limit: 1 },
        ],
        [{ ids: events.map((e) => e.id), kinds: [1], limit: 1 }],
        [{ search: "unsupported" }],
        [{ authors: [] }],
      ];
      for (const filters of cases) {
        const full = await getEventsForFilters(db, filters);
        expect(await getSyncPairsForFilters(db, filters)).toEqual(
          full.reverse().map(({ id, created_at }) => ({ id, created_at })),
        );
      }
      await expect(getSyncPairsForFilters(db, [])).rejects.toThrow(
        "No Filters",
      );
    } finally {
      db.close();
    }
  });

  it("projects real IDs with only key reads, including for overlapping exact-ID and tag filters", async () => {
    const db = await openDB("test-sync-" + Date.now());
    const tags = [
      ["t", "one"],
      ["t", "two"],
    ];
    const profile = createTestEvent({ kind: 0, created_at: 10, tags });
    const note = createTestEvent({ kind: 1, created_at: 10, tags });
    const old = createTestEvent({ kind: 30023, created_at: 1 });
    const article = createTestEvent({ kind: 30023, created_at: 20 });
    await addEvents(db, [profile, note, old, article]);
    const bodyReads = [IDBIndex.prototype, IDBObjectStore.prototype].flatMap(
      (proto) =>
        (["get", "getAll", "openCursor"] as const).map((method) =>
          vi.spyOn(proto, method),
        ),
    );
    try {
      const pairs = await getSyncPairsForFilters(db, [
        { ids: [article.id, old.id] },
        {
          authors: [profile.pubkey],
          since: 10,
          until: 10,
          "&t": ["one"],
          "#t": ["one", "two"],
        },
        { kinds: [1] },
      ]);
      expect(pairs).toEqual([
        ...[profile.id, note.id].sort().map((id) => ({ id, created_at: 10 })),
        { id: article.id, created_at: 20 },
      ]);
      expect(
        await getSyncPairsForFilter(db, { ids: [article.id], kinds: [1] }),
      ).toEqual([]);
      for (const read of bodyReads) expect(read).not.toHaveBeenCalled();
    } finally {
      for (const read of bodyReads) read.mockRestore();
      db.close();
    }
  });

  it("applies limits after pending replacements and suppresses stale tag matches", async () => {
    const db = await openDB("test-sync-pending-" + Date.now());
    const old = createTestEvent({
      kind: 0,
      created_at: 1,
      tags: [["t", "old"]],
    });
    const recent = createTestEvent({ kind: 1, created_at: 2 });
    const replacement = createTestEvent({ kind: 0, created_at: 3 });
    await addEvents(db, [old, recent]);
    const nostr = new NostrIDB(db, {
      writeInterval: 100_000,
      maxMemoryEvents: 0,
    });
    try {
      await nostr.add(replacement);
      expect(await nostr.syncPairs({ "#t": ["old"] })).toEqual([]);
      expect(await nostr.syncPairs([{ limit: 1 }, { kinds: [1] }])).toEqual([
        { id: recent.id, created_at: 2 },
        { id: replacement.id, created_at: 3 },
      ]);
      expect(nostr.eventMap.size).toBe(0);
    } finally {
      await nostr.stop();
      db.close();
    }
  });
});
