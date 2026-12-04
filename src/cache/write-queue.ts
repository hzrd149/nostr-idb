import type { StoredEvent } from "../lib/nostr.js";
import {
  addEvents,
  updateUsed,
  getEventUID,
  isAddressKind,
  type HistoryOptions,
  type WrittenEvent,
} from "../database/index.js";
import { NostrIDBDatabase } from "../database/schema.js";
import { logger, startTimer } from "../debug.js";
import type { Filter } from "../lib/nostr.js";
import { matchFilters } from "../lib/nostr.js";

const log = logger.extend("WriteQueue");

/** A queue of events to be written to the database */
export class WriteQueue<TEvent extends StoredEvent = StoredEvent> {
  db: NostrIDBDatabase;
  private queuedIds = new Set<string>();
  private eventQueue: TEvent[] = [];
  private eventQueueHead = 0;
  private lastUsedQueue = new Set<string>();
  private metadata = new Map<string, unknown>();
  private operation?: Promise<void>;

  /** Serialize metadata mutations with flushes, including async processing hooks. */
  runExclusive<T>(task: () => Promise<T>): Promise<T> {
    const result = this.operation ? this.operation.then(task) : task();
    const settled = result.then(
      () => {},
      () => {},
    );
    this.operation = settled;
    void settled.then(() => {
      if (this.operation === settled) this.operation = undefined;
    });
    return result;
  }

  /** Options for retaining older versions of replaceable events */
  history: HistoryOptions;

  /**
   * Key identifying a queued entry. With history every version of an address
   * is queued separately, so address kinds are keyed by event ID.
   */
  private queueKey(event: TEvent): string {
    return this.history.keepHistory && isAddressKind(event.kind)
      ? event.id
      : getEventUID(event);
  }

  /** Return the newest pending event for a storage UID. */
  getPending(uid: string): TEvent | undefined {
    if (this.history.keepHistory) {
      let newest: TEvent | undefined;
      for (let i = this.eventQueueHead; i < this.eventQueue.length; i++) {
        const event = this.eventQueue[i];
        if (
          getEventUID(event) === uid &&
          (!newest || event.created_at > newest.created_at)
        )
          newest = event;
      }
      return newest;
    }
    if (!this.queuedIds.has(uid)) return undefined;
    for (let i = this.eventQueueHead; i < this.eventQueue.length; i++) {
      const event = this.eventQueue[i];
      if (getEventUID(event) === uid) return event;
    }
  }

  /** Return the pending sidecar snapshot for an exact event ID. */
  getMetadata(id: string): unknown {
    return structuredClone(this.metadata.get(id));
  }

  /** Whether the queue has an explicit replacement or clear for this event. */
  hasMetadata(id: string): boolean {
    return this.metadata.has(id);
  }

  /** Replace the sidecar of an event still waiting to be written. */
  setMetadata(id: string, metadata: unknown): TEvent | undefined {
    for (let i = this.eventQueueHead; i < this.eventQueue.length; i++) {
      const event = this.eventQueue[i];
      if (event.id === id) {
        this.metadata.set(id, structuredClone(metadata));
        return event;
      }
    }
  }

  /** Called with the rows of each chunk after it is committed to the database */
  onWritten: ((rows: WrittenEvent<TEvent>[]) => void) | null = null;

  /** Called for each chunk of events before they are written to the database */
  processEvents: ((events: TEvent[]) => Promise<TEvent[] | void>) | null = null;

  constructor(db: NostrIDBDatabase, history: HistoryOptions = {}) {
    this.db = db;
    this.history = history;
  }

  addEvent(event: TEvent, metadata?: unknown) {
    const key = this.queueKey(event);
    const snapshot = structuredClone(metadata);
    if (this.queuedIds.has(key)) {
      const index = this.eventQueue.findIndex(
        (queued, i) =>
          i >= this.eventQueueHead && this.queueKey(queued) === key,
      );
      if (index < 0) return;
      const previous = this.eventQueue[index];
      if (previous.id !== event.id && event.created_at <= previous.created_at)
        return;
      this.eventQueue[index] = event;
      if (previous.id !== event.id) this.metadata.delete(previous.id);
      if (arguments.length > 1) this.metadata.set(event.id, snapshot);
      this.touch(event);
      return;
    }
    if (arguments.length > 1) this.metadata.set(event.id, snapshot);
    this.eventQueue.push(event);
    this.queuedIds.add(key);
    this.touch(event);
  }
  addEvents(events: TEvent[]) {
    const start = this.eventQueue.length;
    for (const event of events) {
      if (this.queuedIds.has(this.queueKey(event))) continue;
      this.eventQueue.push(event);
      this.lastUsedQueue.add(getEventUID(event));
    }
    // Publish IDs after filtering to preserve duplicates within a single call.
    for (let i = start; i < this.eventQueue.length; i++) {
      this.queuedIds.add(this.queueKey(this.eventQueue[i]));
    }
  }

  touch(event: TEvent | TEvent[]) {
    if (Array.isArray(event)) {
      for (const e of event) this.lastUsedQueue.add(getEventUID(e));
    } else {
      this.lastUsedQueue.add(getEventUID(event));
    }
  }

  /** Snapshot pending entries, including replacements that no longer match a filter. */
  pendingEvents(): TEvent[] {
    return this.eventQueue.slice(this.eventQueueHead);
  }

  matchPending(filters: Filter[]) {
    const matches: TEvent[] = [];
    for (let i = this.eventQueueHead; i < this.eventQueue.length; i++) {
      const event = this.eventQueue[i];
      if (matchFilters(filters, event)) matches.push(event);
    }
    return matches;
  }

  /** Write all events in the queue to the database */
  flush(count = 1000): Promise<void> {
    return this.runExclusive(() => this.flushBatch(count));
  }

  private async flushBatch(count: number) {
    if (
      this.eventQueueHead >= this.eventQueue.length &&
      this.lastUsedQueue.size === 0
    )
      return;
    const end = startTimer("WriteQueue.flush", this.db.name);
    try {
      if (this.eventQueueHead < this.eventQueue.length) {
        let events: TEvent[] = [];
        const metadata = new Map<string, unknown>();
        for (
          let i = 0;
          i < count && this.eventQueueHead < this.eventQueue.length;
          i++
        ) {
          const event = this.eventQueue[this.eventQueueHead++];
          events.push(event);
          if (this.metadata.has(event.id)) {
            metadata.set(event.id, this.metadata.get(event.id));
            this.metadata.delete(event.id);
          }
          this.queuedIds.delete(this.queueKey(event));
        }
        // Each compaction copies at most as many entries as were consumed.
        // Reset before awaiting the hook so newly queued events stay pending.
        if (this.eventQueueHead === this.eventQueue.length) {
          this.eventQueue = [];
          this.eventQueueHead = 0;
        } else if (this.eventQueueHead >= this.eventQueue.length / 2) {
          this.eventQueue = this.eventQueue.slice(this.eventQueueHead);
          this.eventQueueHead = 0;
        }

        if (this.processEvents) {
          const endProcessing = startTimer(
            "WriteQueue.processEvents",
            this.db.name,
          );
          try {
            events = (await this.processEvents(events)) || events;
          } finally {
            endProcessing();
          }
        }

        const written = await addEvents(
          this.db,
          events,
          metadata,
          this.history,
        );
        this.onWritten?.(written);
        log(`Wrote ${events.length} to database`);
        const remaining = this.eventQueue.length - this.eventQueueHead;
        if (remaining > 0) log(`${remaining} left`);
      }

      if (this.lastUsedQueue.size > 0) {
        await updateUsed(this.db, this.lastUsedQueue);
        this.lastUsedQueue.clear();
      }
    } finally {
      end();
    }
  }

  /** Clear the queue */
  clear() {
    this.eventQueue = [];
    this.eventQueueHead = 0;
    this.metadata.clear();
  }
}
