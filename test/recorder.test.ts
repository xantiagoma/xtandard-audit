import { afterEach, describe, expect, it, vi } from "vitest";
import { runWithAuditContext } from "../src/context.ts";
import { createAuditCore, type RecordInput } from "../src/core.ts";
import { HookDeniedError } from "../src/hooks/contract.ts";
import { RecorderOverflowError, createRecorder } from "../src/recorder.ts";
import type { ActionMap } from "../src/standard-schema.ts";
import { createMemoryStorage } from "../src/storage/memory.ts";
import { ValidationError } from "../src/validation.ts";

afterEach(() => vi.useRealTimers());

describe("createRecorder", () => {
  it("flushes in batches of at most batchSize", async () => {
    const audit = createAuditCore({ storage: createMemoryStorage() });
    const onFlush = vi.fn();
    const recorder = createRecorder(audit, { batchSize: 3, flushIntervalMs: 60_000, onFlush });
    for (let i = 0; i < 4; i++) recorder.record({ tenant: "t", action: "x", actor: { id: "u" } });
    await new Promise((r) => setTimeout(r, 10));
    // Hitting batchSize starts a drain that empties the queue in batches of at most 3.
    expect(onFlush.mock.calls.map(([events]) => events.length)).toEqual([3, 1]);
    await recorder.close();
    expect(recorder.pending).toBe(0);
    expect(await audit.count("t")).toBe(4);
    expect(() => recorder.record({ tenant: "t", action: "x", actor: { id: "u" } })).toThrow(
      /closed/,
    );
  });

  it("validates synchronously and captures the ambient context at call time", async () => {
    const audit = createAuditCore({ storage: createMemoryStorage() });
    const recorder = createRecorder(audit, { flushIntervalMs: 60_000 });
    expect(() =>
      recorder.record({ tenant: "bad/tenant", action: "x", actor: { id: "u" } }),
    ).toThrow(ValidationError);
    runWithAuditContext({ tenant: "ctx", actor: { id: "u_ctx" }, context: { ip: "1.1.1.1" } }, () =>
      recorder.record({ action: "x" }),
    );
    await recorder.flush();
    const [e] = (await audit.query({ tenant: "ctx" })).items;
    expect(e).toMatchObject({ actor: { id: "u_ctx" }, context: { ip: "1.1.1.1" } });
    await recorder.close();
  });

  it("retries, then parks the batch when there is no fallback (never drops)", async () => {
    const storage = createMemoryStorage();
    const audit = createAuditCore({ storage });
    const real = audit.recordMany;
    let failures = 2;
    audit.recordMany = async (inputs) => {
      if (failures-- > 0) throw new Error("db down");
      return real(inputs);
    };
    const onError = vi.fn();
    const recorder = createRecorder(audit, {
      retry: { attempts: 0 },
      flushIntervalMs: 60_000,
      onError,
    });
    recorder.record({ tenant: "t", action: "x", actor: { id: "u" } });
    await recorder.flush();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(recorder.pending).toBe(1);
    await recorder.flush();
    expect(recorder.pending).toBe(1);
    await recorder.flush();
    expect(recorder.pending).toBe(0);
    expect(await audit.count("t")).toBe(1);
    await recorder.close();
  });

  it("hands exhausted batches to the fallback", async () => {
    const audit = createAuditCore({ storage: createMemoryStorage() });
    audit.recordMany = async () => {
      throw new Error("db down");
    };
    const written: unknown[] = [];
    const recorder = createRecorder(audit, {
      retry: { attempts: 1, baseDelayMs: 1 },
      flushIntervalMs: 60_000,
      fallback: { write: (inputs) => void written.push(...inputs) },
    });
    recorder.record({ tenant: "t", action: "x", actor: { id: "u" } });
    await recorder.close();
    expect(written).toHaveLength(1);
    expect(recorder.pending).toBe(0);
  });

  it("applies backpressure with RecorderOverflowError", () => {
    const audit = createAuditCore({ storage: createMemoryStorage() });
    const recorder = createRecorder(audit, { maxQueue: 2, batchSize: 10, flushIntervalMs: 60_000 });
    recorder.record({ tenant: "t", action: "x", actor: { id: "u" } });
    recorder.record({ tenant: "t", action: "x", actor: { id: "u" } });
    expect(() => recorder.record({ tenant: "t", action: "x", actor: { id: "u" } })).toThrow(
      RecorderOverflowError,
    );
    void recorder.close();
  });

  it("flushes on its interval", async () => {
    vi.useFakeTimers();
    const audit = createAuditCore({ storage: createMemoryStorage() });
    const recorder = createRecorder(audit, { flushIntervalMs: 100 });
    recorder.record({ tenant: "t", action: "x", actor: { id: "u" } });
    await vi.advanceTimersByTimeAsync(150);
    vi.useRealTimers();
    await recorder.flush();
    expect(await audit.count("t")).toBe(1);
    await recorder.close();
  });
});

describe("recorder idempotency", () => {
  it("assigns ids at enqueue, so replaying a partially committed batch does not duplicate", async () => {
    const audit = createAuditCore({ storage: createMemoryStorage() });
    const real = audit.recordMany.bind(audit);
    let first = true;
    audit.recordMany = async (inputs) => {
      if (first) {
        first = false;
        await real(inputs.filter((i) => i.tenant === "a")); // tenant "a" commits…
        throw new Error("db down"); // …then the batch fails
      }
      return real(inputs);
    };
    const recorder = createRecorder(audit, {
      retry: { attempts: 1, baseDelayMs: 1 },
      flushIntervalMs: 60_000,
    });
    recorder.record({ tenant: "a", action: "x", actor: { id: "u" } });
    recorder.record({ tenant: "b", action: "x", actor: { id: "u" } });
    await recorder.close();
    expect(await audit.count("a")).toBe(1);
    expect(await audit.count("b")).toBe(1);
  });
});

describe("recorder batch isolation", () => {
  const ok = (n: number): RecordInput => ({
    tenant: "t",
    action: "x",
    actor: { id: "u" },
    metadata: { n },
  });

  it("writes the valid events when one has no actor, and reports the invalid one", async () => {
    const audit = createAuditCore({ storage: createMemoryStorage() });
    const onError = vi.fn();
    const fallback: { inputs: RecordInput[]; error: unknown }[] = [];
    const recorder = createRecorder(audit, {
      flushIntervalMs: 60_000,
      onError,
      fallback: { write: (inputs, error) => void fallback.push({ inputs, error }) },
    });
    recorder.record({ tenant: "t", action: "x" }); // no actor, no audit context
    recorder.record(ok(1));
    await recorder.flush();

    expect(await audit.count("t")).toBe(1);
    expect(recorder.pending).toBe(0);
    expect(onError).toHaveBeenCalledTimes(1);
    const [error, inputs] = onError.mock.calls[0]!;
    expect(error).toBeInstanceOf(ValidationError);
    expect((error as Error).message).toMatch(/actor is required/);
    expect(inputs).toEqual([expect.objectContaining({ action: "x", tenant: "t" })]);
    expect(inputs[0].actor).toBeUndefined();
    expect(fallback).toHaveLength(1);
    expect(fallback[0]!.error).toBeInstanceOf(ValidationError);
    await recorder.close();
  });

  it("isolates every rejected event of a mixed batch, keeps order and never retries them", async () => {
    // An untyped core with a strict catalog: the unknown actions fail at runtime only.
    const actions: ActionMap = { "x.ok": {} };
    const audit = createAuditCore({ storage: createMemoryStorage(), actions });
    const calls: number[] = [];
    const real = audit.recordMany.bind(audit);
    audit.recordMany = (inputs) => {
      calls.push(inputs.length);
      return real(inputs);
    };
    const onError = vi.fn();
    const recorder = createRecorder(audit, {
      flushIntervalMs: 60_000,
      batchSize: 100,
      retry: { attempts: 3, baseDelayMs: 60_000 }, // a retry would time the test out
      onError,
    });
    const names = ["x.ok", "nope.1", "x.ok", "x.ok", "nope.2", "x.ok", "x.ok", "x.ok"];
    names.forEach((action, n) =>
      recorder.record({ tenant: "t", action, actor: { id: "u" }, metadata: { n } }),
    );
    await recorder.flush();

    const { items } = await audit.query({ tenant: "t", limit: 100 });
    expect(items.map((e) => e.metadata.n).sort()).toEqual([0, 2, 3, 5, 6, 7]);
    expect([...items].sort((a, b) => a.seq - b.seq).map((e) => e.metadata.n)).toEqual([
      0, 2, 3, 5, 6, 7,
    ]);
    expect(onError).toHaveBeenCalledTimes(2);
    for (const [error, inputs] of onError.mock.calls) {
      expect(error).toBeInstanceOf(ValidationError);
      expect(inputs).toHaveLength(1);
    }
    expect(onError.mock.calls.map(([, [input]]) => input.action)).toEqual(["nope.1", "nope.2"]);
    // One failed write, then a bounded search: far fewer writes than one per event.
    expect(calls[0]).toBe(8);
    expect(calls.length).toBeLessThanOrEqual(1 + 2 * 2 * Math.ceil(Math.log2(8)));
    expect(verifyOk(await audit.verify("t"))).toBe(true);
    await recorder.close();
  });

  it("isolates an event a before hook denies", async () => {
    const audit = createAuditCore({
      storage: createMemoryStorage(),
      hooks: {
        before(e) {
          if (e.type === "event.record" && e.actions.includes("secret.x")) {
            throw new HookDeniedError("not allowed");
          }
        },
      },
    });
    const onError = vi.fn();
    const recorder = createRecorder(audit, { flushIntervalMs: 60_000, onError });
    recorder.record(ok(1));
    recorder.record({ tenant: "t", action: "secret.x", actor: { id: "u" } });
    recorder.record(ok(2));
    await recorder.flush();
    expect(await audit.count("t")).toBe(2);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]![0]).toBeInstanceOf(HookDeniedError);
    expect(recorder.pending).toBe(0);
    await recorder.close();
  });

  it("writes around an event whose write keeps failing", async () => {
    const audit = createAuditCore({ storage: createMemoryStorage() });
    const real = audit.recordMany.bind(audit);
    audit.recordMany = async (inputs) => {
      if (inputs.some((i) => (i.metadata as { n?: number } | undefined)?.n === 2)) {
        throw new Error("row too large");
      }
      return real(inputs);
    };
    const onError = vi.fn();
    const recorder = createRecorder(audit, {
      flushIntervalMs: 60_000,
      retry: { attempts: 1, baseDelayMs: 1 },
      onError,
    });
    for (let n = 0; n < 5; n++) recorder.record(ok(n));
    await recorder.flush();

    expect(await audit.count("t")).toBe(4);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]![1].map((i: RecordInput) => i.metadata?.n)).toEqual([2]);
    // No fallback: only the failing event is parked for the next flush.
    expect(recorder.pending).toBe(1);
    audit.recordMany = real;
    await recorder.flush();
    expect(await audit.count("t")).toBe(5);
    await recorder.close();
  });

  it("stops splitting when storage is down, and parks the whole batch", async () => {
    const audit = createAuditCore({ storage: createMemoryStorage() });
    const real = audit.recordMany.bind(audit);
    let calls = 0;
    audit.recordMany = async () => {
      calls++;
      throw new Error("db down");
    };
    const onError = vi.fn();
    const recorder = createRecorder(audit, {
      flushIntervalMs: 60_000,
      retry: { attempts: 0 },
      onError,
    });
    for (let n = 0; n < 16; n++) recorder.record(ok(n));
    await recorder.flush();

    expect(calls).toBe(3); // the batch, then each half once
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]![1]).toHaveLength(16);
    expect(recorder.pending).toBe(16);
    audit.recordMany = real;
    await recorder.flush();
    expect(await audit.count("t")).toBe(16);
    await recorder.close();
  });
});

const verifyOk = (report: { ok: boolean }) => report.ok;
