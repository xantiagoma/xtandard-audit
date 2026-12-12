/**
 * The buffered recorder (ADR 0002): fire-and-forget recording for hot paths
 * that must not wait on the database, without ever dropping an event silently.
 *
 * - `record()` validates **synchronously** (structural checks — programmer
 *   errors throw at the call site) and enqueues; it returns immediately.
 * - Batches flush per tenant when `batchSize` is reached or every
 *   `flushIntervalMs`, through `core.recordMany` (one chain append per tenant).
 * - One bad event never takes its batch down. An event the core rejects
 *   (unknown action, no actor, metadata that fails its schema, a `before` hook
 *   that denies it) is isolated by splitting the batch: it goes to `onError`
 *   with its own error, and to `fallback` if any, while the rest are written.
 *   It is never retried or parked, since retrying cannot fix it.
 * - A batch that fails to write is retried with exponential backoff (`retry`),
 *   then split in halves to write around an event that keeps failing. What
 *   still fails goes to `fallback` (if any) **and** `onError` fires; without a
 *   fallback it stays queued for the next flush.
 * - The queue is bounded by `maxQueue`; past it `record()` throws
 *   {@link RecorderOverflowError} — backpressure instead of silent loss.
 * - `flush()` drains now; `close()` stops the timer and drains (call it on
 *   shutdown). A hard crash can lose what is still in memory — use
 *   `core.record` (or a durable `fallback`) where that is unacceptable.
 *
 * @module
 */

import type { AuditCore, RecordInput } from "./core.ts";
import type { AuditEvent } from "./schema.ts";
import type { ActionMap } from "./standard-schema.ts";
import { getAuditContext } from "./context.ts";
import { newId } from "./id.ts";
import { HookDeniedError } from "./hooks/contract.ts";
import { ValidationError, assertValid, validateEventInput } from "./validation.ts";

/** Thrown by {@link Recorder.record} when the queue is full. */
export class RecorderOverflowError extends Error {
  constructor(maxQueue: number) {
    super(`Audit recorder queue is full (${maxQueue} events); events are not being persisted`);
    this.name = "RecorderOverflowError";
  }
}

/**
 * Where events go when they cannot be written (e.g. a JSONL file, stderr, a
 * queue): batches whose write kept failing, and events the core rejected (the
 * `error` says which), so they can be fixed and replayed.
 */
export interface RecorderFallback {
  write(inputs: RecordInput[], error: unknown): void | Promise<void>;
}

/** Options for {@link createRecorder}. */
export interface RecorderOptions {
  /** Flush when this many events are queued. Default 100. */
  batchSize?: number;
  /** Flush at least this often. Default 1000 ms. */
  flushIntervalMs?: number;
  /** Max events held in memory. Default 10 000. */
  maxQueue?: number;
  /** Retries per batch before giving up to the fallback. Default `{ attempts: 3, baseDelayMs: 200 }`. */
  retry?: { attempts?: number; baseDelayMs?: number };
  /** Receives batches that exhausted their retries. */
  fallback?: RecorderFallback;
  /**
   * Called, fallback or not, for every event that was not written: once per
   * rejected event (with that event's error, e.g. a `ValidationError`), and
   * once per flush for the events whose write kept failing after the retries.
   */
  onError?: (error: unknown, inputs: RecordInput[]) => void;
  /** Called after each committed batch. */
  onFlush?: (events: AuditEvent[]) => void;
}

/**
 * Anything that records an audit event: an {@link AuditCore} (resolves to the
 * stored event), a {@link Recorder} (enqueues and returns), typed by a catalog
 * or not, or a test double. Integrations that record into audit (the sibling
 * bridges, your own helpers) take this, so callers pass whichever they use.
 * The return value is the caller's business: await it if it is a promise.
 *
 * @example
 * ```ts
 * import type { AuditRecorderLike } from "@xtandard/audit";
 *
 * export function auditBridge(audit: AuditRecorderLike) {
 *   return (tenant: string, linkId: string) =>
 *     audit.record({ tenant, action: "link.created", actor: { id: "system" }, targets: [{ type: "link", id: linkId }] });
 * }
 * ```
 */
export interface AuditRecorderLike {
  record(input: RecordInput): unknown;
}

/** A buffered recorder over a core. */
export interface Recorder<A extends ActionMap = ActionMap> {
  /** Enqueue an event. Throws synchronously on invalid input or overflow. */
  record(input: RecordInput<A>): void;
  /** Flush everything queued now. Resolves when the queue is drained (or parked). */
  flush(): Promise<void>;
  /** Stop the timer and flush. */
  close(): Promise<void>;
  /** Events waiting to be persisted. */
  readonly pending: number;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** The core refused the event itself: writing it again can never succeed. */
const isRejection = (err: unknown): boolean =>
  err instanceof ValidationError || err instanceof HookDeniedError;

/**
 * Create a buffered recorder.
 *
 * @example
 * ```ts
 * import { createAuditCore, createRecorder } from "@xtandard/audit";
 *
 * const audit = createAuditCore({ storage });
 * const recorder = createRecorder(audit, {
 *   batchSize: 200,
 *   onError: (err, batch) => logger.error({ err, lost: batch.length }, "audit backlog"),
 * });
 *
 * recorder.record({ tenant: "acme", action: "user.login", actor: { id: "u_1" } });
 * process.on("SIGTERM", () => recorder.close());
 * ```
 */
export function createRecorder<A extends ActionMap>(
  core: AuditCore<A>,
  options: RecorderOptions = {},
): Recorder<A> {
  const batchSize = options.batchSize ?? 100;
  const intervalMs = options.flushIntervalMs ?? 1000;
  const maxQueue = options.maxQueue ?? 10_000;
  const attempts = options.retry?.attempts ?? 3;
  const baseDelayMs = options.retry?.baseDelayMs ?? 200;

  let queue: RecordInput<A>[] = [];
  let flushing: Promise<void> | null = null;
  let closed = false;
  const timer = setInterval(() => void flush(), intervalMs);
  (timer as { unref?: () => void }).unref?.();

  /** One write of a batch; resolves to the error, or `undefined` once committed. */
  async function attempt(batch: RecordInput<A>[]): Promise<unknown> {
    try {
      const events = await core.recordMany(batch);
      options.onFlush?.(events);
      return undefined;
    } catch (err) {
      return err;
    }
  }

  type Failure = { input: RecordInput<A>; error: unknown };

  /**
   * Write around the events that make `batch` fail by splitting it in halves,
   * one attempt per half, left before right so the chain keeps the queue's
   * order (a write error probes the right half first, to tell an outage from
   * one bad event). Resolves to the events that still fail. Every event carries its id
   * from `record()`, so re-writing a half that partially committed is
   * idempotent.
   */
  async function isolate(batch: RecordInput<A>[], error: unknown): Promise<Failure[]> {
    if (batch.length === 1) return [{ input: batch[0]!, error }];
    const mid = Math.ceil(batch.length / 2);
    const left = batch.slice(0, mid);
    const right = batch.slice(mid);
    const leftError = await attempt(left);
    if (leftError !== undefined && !isRejection(error) && !isRejection(leftError)) {
      // A write error on both halves means storage is down, not one bad event: stop
      // splitting instead of hammering it once per event.
      const rightError = await attempt(right);
      if (rightError !== undefined && !isRejection(rightError)) {
        return batch.map((input) => ({ input, error: rightError }));
      }
      return [
        ...(await isolate(left, leftError)),
        ...(rightError === undefined ? [] : await isolate(right, rightError)),
      ];
    }
    const failures = leftError === undefined ? [] : await isolate(left, leftError);
    const rightError = await attempt(right);
    return rightError === undefined
      ? failures
      : [...failures, ...(await isolate(right, rightError))];
  }

  async function persist(batch: RecordInput<A>[]): Promise<void> {
    let error: unknown;
    for (let i = 0; i <= attempts; i++) {
      error = await attempt(batch);
      if (error === undefined) return;
      // A rejection is deterministic: retrying with backoff cannot fix it.
      if (isRejection(error)) break;
      if (i < attempts) await sleep(baseDelayMs * 2 ** i);
    }
    const failures = await isolate(batch, error);
    const failed: RecordInput<A>[] = [];
    let lastError: unknown = error;
    for (const f of failures) {
      if (isRejection(f.error)) {
        options.onError?.(f.error, [f.input as RecordInput]);
        if (options.fallback) await options.fallback.write([f.input as RecordInput], f.error);
      } else {
        failed.push(f.input);
        lastError = f.error;
      }
    }
    if (failed.length === 0) return;
    options.onError?.(lastError, failed as RecordInput[]);
    if (options.fallback) {
      await options.fallback.write(failed as RecordInput[], lastError);
    } else {
      // Park them back at the front: retried on the next flush, bounded by maxQueue.
      queue = [...failed, ...queue];
      throw lastError;
    }
  }

  async function drain(): Promise<void> {
    while (queue.length > 0) {
      const batch = queue.slice(0, batchSize);
      queue = queue.slice(batch.length);
      try {
        await persist(batch);
      } catch {
        return; // parked; try again next tick
      }
    }
  }

  function flush(): Promise<void> {
    if (!flushing) {
      flushing = drain().finally(() => {
        flushing = null;
      });
    }
    return flushing;
  }

  return {
    record(input) {
      if (closed) throw new Error("Audit recorder is closed");
      if (queue.length >= maxQueue) throw new RecorderOverflowError(maxQueue);
      // Resolve ambient context now: the flush runs outside the caller's async scope.
      const scope = getAuditContext();
      const raw = input as RecordInput;
      const resolved = {
        ...raw,
        ...(raw.tenant === undefined && scope?.tenant ? { tenant: scope.tenant } : {}),
        ...(raw.actor === undefined && scope?.actor ? { actor: scope.actor } : {}),
        ...(scope?.context ? { context: { ...scope.context, ...raw.context } } : {}),
        occurredAt: raw.occurredAt ?? new Date(),
        // An id fixed at enqueue time makes retries and fallback replays idempotent: a batch
        // that partially committed (recordMany commits per tenant) is not duplicated.
        id: raw.id ?? newId("evt"),
      };
      assertValid(validateEventInput(resolved));
      queue.push(resolved as RecordInput<A>);
      if (queue.length >= batchSize) void flush();
    },
    flush,
    async close() {
      closed = true;
      clearInterval(timer);
      await flush();
    },
    get pending() {
      return queue.length;
    },
  };
}
