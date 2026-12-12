/**
 * Compile-time type assertions for the public surface of `@xtandard/audit`.
 * Checked by `tsc --noEmit` (via `bun run typecheck` / `check`); NOT run by the
 * test runner: vitest's `*.test.ts` glob excludes `*.test-d.ts`. A failing
 * assertion is a type error, so the build fails. Mirrors `@xtandard/flags`.
 */
import {
  createAuditCore,
  createRecorder,
  defineActions,
  type ActionMetadataInput,
  type AuditActionSpecs,
  type AuditCore,
  type AuditRecorderLike,
  type JsonObject,
  type Recorder,
  type StandardSchemaV1,
} from "../src/index.ts";
import { createMemoryStorage } from "../src/storage/memory.ts";

type Equal<X, Y> =
  (<T>() => T extends X ? 1 : 2) extends <T>() => T extends Y ? 1 : 2 ? true : false;
const expectTrue = <T extends true>(_: T) => {};

declare const amountSchema: StandardSchemaV1<{ invoiceId: string; amount: number }>;

// A bridge's catalog: plain data with a type-only import, no runtime dependency on audit.
const BRIDGE_AUDIT_ACTIONS = {
  "link.created": { group: "Links", targets: ["link"], description: "A short link was created" },
  "link.deleted": { group: "Links", targets: ["link"], outcome: "success" },
} as const satisfies AuditActionSpecs;

const mine = defineActions({
  "invoice.paid": { metadata: amountSchema, targets: ["invoice"] },
  "member.removed": { targets: ["user"] },
});

// The app merges the bridge's catalog into its own.
const actions = defineActions({ ...mine, ...BRIDGE_AUDIT_ACTIONS });
const typed = createAuditCore({ storage: createMemoryStorage(), actions });

// ---- A typed core is an AuditCore (code that accepts any core takes it) ---------------------

const anyCore: AuditCore = typed;
const takesAnyCore = (core: AuditCore) => core;
takesAnyCore(typed);
takesAnyCore(createAuditCore({ storage: createMemoryStorage(), actions: mine }));
const anyRecorder: Recorder = createRecorder(typed);

// The untyped surface still accepts any action name.
void anyCore.record({ tenant: "t", action: "anything.goes", actor: { id: "u" } });
anyRecorder.record({ tenant: "t", action: "anything.goes", actor: { id: "u" } });

// ---- The typed core keeps its checks ---------------------------------------------------------

void typed.record({
  tenant: "t",
  action: "invoice.paid",
  actor: { id: "u" },
  metadata: { invoiceId: "inv_1", amount: 1 },
});
void typed.record({ tenant: "t", action: "link.created", actor: { id: "u" } });
void typed.recordMany([{ tenant: "t", action: "link.deleted", actor: { id: "u" } }]);

// @ts-expect-error unknown action on a typed core
void typed.record({ tenant: "t", action: "nope", actor: { id: "u" } });

// @ts-expect-error metadata must match the action's schema
void typed.record({
  tenant: "t",
  action: "invoice.paid",
  actor: { id: "u" },
  metadata: { invoiceId: "inv_1", amount: "1" },
});

// @ts-expect-error unknown action through a typed recorder
createRecorder(typed).record({ tenant: "t", action: "nope", actor: { id: "u" } });

// ---- Metadata of an action without a schema is a JSON object, not `unknown` ------------------

expectTrue<Equal<ActionMetadataInput<(typeof actions)["member.removed"]>, JsonObject>>(true);
expectTrue<Equal<ActionMetadataInput<(typeof actions)["link.created"]>, JsonObject>>(true);
expectTrue<
  Equal<
    ActionMetadataInput<(typeof actions)["invoice.paid"]>,
    { invoiceId: string; amount: number }
  >
>(true);

void typed.record({
  tenant: "t",
  action: "member.removed",
  actor: { id: "u" },
  // @ts-expect-error metadata is a JSON object
  metadata: "not an object",
});

// ---- AuditActionSpecs rejects what is not an action spec -------------------------------------

// @ts-expect-error outcome must be an AuditOutcome
const badSpecs = { "x.y": { outcome: "maybe" } } as const satisfies AuditActionSpecs;
void badSpecs;

// ---- AuditRecorderLike: anything that records ---------------------------------------------

const takesRecorderLike = (audit: AuditRecorderLike) => audit;
takesRecorderLike(typed); // a typed core
takesRecorderLike(anyCore); // an untyped core
takesRecorderLike(createRecorder(typed)); // a typed recorder (record returns void)
takesRecorderLike(anyRecorder);
takesRecorderLike({ record: (_input: { action: string; metadata?: JsonObject }) => {} }); // a double
// @ts-expect-error not a recorder
takesRecorderLike({ write: () => {} });
