# nostr-idb

## Unreleased

## 6.2.0

### Examples

- Add `keepHistory` and `maxVersions` to the database options; a history icon marks databases that keep versions. Event details show whether an event is the latest or an older version and how many versions are stored, with a `versions` query. Deleting from event details removes exactly that event.
- Add a History view, shown while the active database keeps history. It lists every address with stored older versions and checks that the raw IndexedDB rows match what `replaceable()`, `query()`, `count()`, `syncPairs()` and `event(id)` return. It shows what changed between versions, and can add newer or late-arriving older versions, or delete a version or a whole address. Event details link to it.
- Move the Stress tab to the end of the navigation, with History after Query when shown. Alt+number shortcuts follow each tab's position.

### Features

- Add an opt-in `keepHistory` option to `NostrIDB`, `WriteQueue` and `addEvents` that keeps every version of replaceable and addressable events. The latest version stays under its `kind:pubkey:d` key and older versions are stored under their event ID. Filter queries, counts, sync pairs, pagination and subscriptions return every version, so callers deduplicate; `replaceable()` still returns the latest and `event(id)` finds any version.
- Cap the older versions kept per address with `maxVersions` (unlimited by default). Deleting or pruning an address removes its history, and older versions count toward `maxEvents`.
- `addEvents` resolves with the rows it wrote and the keys they were stored under.

### Bug Fixes

- `deleteEvent(id)` and `deleteEventsByIds` now delete the latest version of a replaceable event by its event ID. Before, only its `kind:pubkey:d` key matched, and an event ID returned `false`. With `keepHistory`, the newest older version becomes the latest. A `kind:pubkey:d` key still deletes the whole address, and `deleteByFilters({ ids })` removes exactly the listed events.
- Keep the lowest event ID as the latest version when replaceable events have equal timestamps, as NIP-01 specifies, instead of whichever arrived first. This applies to `addEvents`, `NostrIDB.add()` and the write queue. Addresses stored before this fix keep their current latest version until another version of them is written.
- Fix events missing from `NostrIDB` queries and subscriptions after they were written. A query that ran while events were still queued cached its author, kind and tag indexes without them, and later queries used those stale indexes.

### API Notes

- The database upgrades to version 4, which adds a sparse `address` index over older versions. Existing data is kept, but earlier nostr-idb versions cannot open a version 4 database (IndexedDB throws `VersionError`), so downgrading requires deleting it.
- New exports: `getStorageKey`, `setStorageKey`, `StorageKeySymbol`, `isAddressKind`, `compareVersions` (newest first, lowest ID on ties) and `isNewerVersion`, plus the `HistoryOptions` and `WrittenEvent` types.
- `WriteQueue` accepts `HistoryOptions` as a second constructor argument and calls an optional `onWritten(rows)` hook after each committed batch. `IndexCache.addEventToIndexes` and `removeEvent` accept an optional storage key. `getSyncPairsForFilters` takes a `keepHistory` flag. `pruneLastUsed` also returns the keys of older versions it removed.

## 6.1.0

### Examples

- Snapshot and backfill imports use a shared sync-pair inventory to pull missing events from relays advertising NIP-77. The Import tab shows the protocol used for each relay.
- Show the local sync-pair count and inventory read time on the Sync tab; remove `nos.lol` from its default relay selection.

### Features

- Add key-only NIP-77 sync inventories to the IndexedDB and worker APIs. The example sync adapter now fetches event bodies on demand for transfers.

## 6.0.1

### Performance Improvements

- Reduce event-body reads for limited indexed-tag queries while preserving timestamp ties and cached-event precedence.
- Use bulk index reads for dense single-filter selections without a supplied index cache, avoiding per-event request/promise chains; retain point reads for sparse selections, time windows, and mostly cached results.
- Reduce allocation pressure in fallback event-body reads by using native IndexedDB requests with shared handlers instead of per-event Promise wrappers, while preserving reader errors and transaction failures.

## 6.0.0

### Cursor Pagination

- Add committed-data `queryPage()`, `pages()`, and `iterate()` APIs with serializable continuation cursors, deterministic timestamp/UID ordering, both traversal directions, cancellation, and bounded page/scan sizes.
- Export low-level `getEventsPage`, `iterateEventPages`, and `iterateEvents` helpers. Traversal uses short transactions without eager candidate sets or cache population; sparse filters may return empty continuation pages.

### Features

- Add a worker RPC client/server through the `nostr-idb/worker` export, supporting database operations, subscriptions, pagination, and metadata.
- Add generic event sidecar metadata with typed extraction/attachment hooks, explicit metadata on `add`, and independent `setMetadata` / `clearMetadata` operations.
- Preserve sidecars across duplicate saves, replace them without merging, and isolate them by exact event ID across replaceable-event versions; support pending, cached, and persisted reads and updates.
- Expose low-level sidecar writes and row-reader callbacks without requiring a database version upgrade.

### Diagnostics

- Replace the direct `debug` dependency with browser console logging and library-wide `configureDiagnostics({ debug, timing })` flags, both off by default.
- Add concurrency-safe console timers for database lifecycle, queries and index reads, writes, queue processing, deletion, pruning, and subscription loading.
- Wait for deletion transactions to finish before reporting completion and ending their timers.

### Performance Improvements

- Transfer worker `query()` results in backpressured chunks (100 events by default, configurable via `queryChunkSize`) while preserving query semantics and metadata; release streams on errors and suppress responses after cancellation.
- Speed up event-body cache population by retaining only surviving entries from oversized batches, reusing the eviction iterator, and skipping insertion when body caching is disabled.
- Reduce event-body reads for limited author and kind queries while preserving timestamp ties, cached-event precedence, and filter semantics.
- Reduce IndexedDB write overhead by avoiding unused per-request Promises.
- Drain write queues in amortized linear time and support bulk enqueueing beyond JavaScript's argument limit.
- Use constant-time LRU tracking for index-cache touches and eviction.

### Fixes

- Cancel worker RPC streams when clients close, honor pagination and subscription aborts while waiting for readiness or responses, and propagate subscription metadata attachment failures with server-side cleanup.
- Support empty and limit-only filters across stored event kinds, with bounded ID reads for limit-only filters and a console warning for unlimited empty `NostrIDB` queries and subscriptions.
- Keep index-cache eviction tracking consistent when touching or replacing entries so capacity limits remain enforced.
- Wait for write transactions to complete and propagate transaction failures from `addEvents` and `updateUsed`.

### API Notes

- `IndexCache.lastUsed` now returns an ordering snapshot. Assign a modified snapshot back to update eviction order; mutating the returned array alone no longer changes the cache.

### Examples

- Run example databases in workers, add `@snort/worker-relay` as a comparison backend, and virtualize long lists.
- Rebuild the example app as a browser database manager for stress testing: a visual filter builder synced with JSON, switchable query engines with benchmarking and live subscriptions, an event generator and JSON/JSONL import, multi-relay import with backfill paging, stress workloads (query storm, read+write, subscription fan-out, cold vs warm index cache), database inspection and maintenance, and an expandable activity log that times every action.
- Add a Sync tab that compares and transfers events between the local database and relays with NIP-77 negentropy (pull, push, or both), with per-relay difference bars, transfer progress, relay rejection reasons, and a paged REQ fallback for relays without NIP-77.
- Route example relay traffic through a shared applesauce `RelayPool`, show NIP-11 NIP-77 support and local network permission state per relay, and default typed local hosts such as `localhost:4869` to `ws://`.
- Open several databases as tabs in the example app, each with its own `NostrIDB` options.
- Keep the example app's `NostrIDB` index cache current when it writes with the raw `addEvents()` function, so queries no longer miss newly written events.

### Maintenance

- Remove unused direct `esbuild` and `fake-indexeddb` development dependencies; Vite manages esbuild and browser tests use native IndexedDB.
- Add a concise exported API overview to the README, including database helpers, cache utilities, and types.
- Simplify the README to a package overview and pseudocode usage example; keep development and release guidance in `AGENTS.md`.
- Instruct agents to validate and commit significant changes and new features without including unrelated work.
- Update Vitest browser and coverage packages to 4.1.12 to address critical browser-mode and moderate mocker vulnerabilities.
- Remove unused Svelte development dependencies and configuration from the React-based examples setup.
- Replace Changesets with changelog-based change tracking and a manual release workflow using `pnpm publish`.

## 5.1.1

### Patch Changes

- 92d3562: Fix ID filtering, per-filter query limits, and stale caches after pruning. Add `maxMemoryEvents` to bound cached event bodies.

## 5.1.0

### Minor Changes

- e6488e0: Add support for storing unsigned events in database

## 5.0.0

### Major Changes

- 7455b1c: Update NostrIDB to match latest NIP-DB interface
- 7455b1c: Remove worker exports

## 4.1.0

### Minor Changes

- 64c7d85: Add support for NIP-91 AND tag filters

## 4.0.1

### Patch Changes

- 9d32650: Fix missing files in package

## 4.0.0

### Major Changes

- 7f9b180: Change `NostrIDB.filters` method to return `Promise<NostrEvent[]>` instead of stream handlers

## 3.0.0

### Major Changes

- 6f4d8ae: Rename `getEventsFromAddressPointers` to `getReplaceableEvents`
- 6f4d8ae: Rename `NostrIDB` type to `NostrIDBDatabase`
- 6f4d8ae: Bump `nostr-tools` to `2.17`
- 6f4d8ae: Remove the websocket interfaces
- 6f4d8ae: Rename `GENERIC_TAGS` to `INDEXABLE_TAGS`
- 6f4d8ae: Replace `RelayCore` with simpler `NostrIDB` class

### Minor Changes

- 6f4d8ae: Add stricter types

## 2.4.0

### Minor Changes

- d4cdfc9: Remove event validation when inserting events
- d4cdfc9: Update replaceable events UID to follow NIP-01 addresses

## 2.3.0

### Minor Changes

- e21466a: Bump `nostr-tools` to `2.14` and lock minor version

### Patch Changes

- 98377e6: Export `NostrIDB` type
- e21466a: Cache event UID on event

## 2.2.0

### Minor Changes

- 9be773e: Add `processEvents` method to `WriteQueue`

## 2.1.6

### Patch Changes

- Add error handler for onevent callback

## 2.1.5

### Patch Changes

- Add timeout for subscriptions

## 2.1.4

### Patch Changes

- Add missing fire method to subscription type

## 2.1.1

### Patch Changes

- 890f64a: don't rebroadcast duplicate events

## 2.1.0

### Minor Changes

- 55e853c: Add in memory eventMap to relay core

## 2.0.1

### Patch Changes

- e4ec1d1: Fix multiple filters being interpreted as and

## 2.0.0

### Major Changes

- d7c74fb: Remove single `addEvent` method
- e09e98c: Add `WebSocket` class
- e09e98c: Add `LocalWebSocket` class
- e09e98c: Add `WorkerWebSocket` class
- e09e98c: Add `SharedWorkerWebSocket` class
- e09e98c: Add `NostrIDBWorker` and `NostrIDBSharedWorker` classes

## 1.1.1

### Patch Changes

- ec4b4e2: Fix event UID

## 1.1.0

### Minor Changes

- 7004c24: Add simple prune methods

## 1.0.0

### Major Changes

- 9bbdbc7: Upgrade nostr-tools to v2

### Minor Changes

- 9bbdbc7: Support ephemeral events
- 446cb1e: Support replaceable and parameterized replaceable events

## 0.2.0

### Minor Changes

- f223129: Added `CacheRelay` class
- 6c04558: Add `IndexCache` for relay
