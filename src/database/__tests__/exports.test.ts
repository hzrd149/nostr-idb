import { describe, expect, it } from "vitest";
import * as exports from "../index.js";

describe("exports", () => {
  it("should export the expected members", () => {
    expect(Object.keys(exports).sort()).toMatchInlineSnapshot(`
      [
        "EventUIDSymbol",
        "INDEXABLE_TAGS",
        "NOSTR_IDB_NAME",
        "NOSTR_IDB_VERSION",
        "StorageKeySymbol",
        "addEvents",
        "clearDB",
        "compareVersions",
        "configureDiagnostics",
        "countEvents",
        "countEventsByKind",
        "countEventsByPubkeys",
        "countEventsForFilter",
        "countEventsForFilters",
        "deleteAllEvents",
        "deleteAllReplaceable",
        "deleteByFilter",
        "deleteByFilters",
        "deleteDB",
        "deleteEvent",
        "deleteEventsByIds",
        "deleteReplaceable",
        "getEventTags",
        "getEventUID",
        "getEventsForFilter",
        "getEventsForFilters",
        "getEventsPage",
        "getIdsForFilter",
        "getIdsForFilters",
        "getReplaceableEvents",
        "getStorageKey",
        "getSyncPairsForFilter",
        "getSyncPairsForFilters",
        "isAddressKind",
        "isNewerVersion",
        "iterateEventPages",
        "iterateEvents",
        "openDB",
        "pruneLastUsed",
        "queryForKinds",
        "queryForPubkeys",
        "queryForTag",
        "queryForTagAnd",
        "queryForTime",
        "setEventMetadata",
        "setStorageKey",
        "updateUsed",
      ]
    `);
  });
});
