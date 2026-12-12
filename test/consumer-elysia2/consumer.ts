// The root entry's objects must be assignable to the /elysia2 API: its declarations
// share the root entry's types instead of carrying their own copy of every module
// ("Two different types with this name exist").
import { Elysia } from "elysia";
import { createAuditCore, defineActions, type AuditCore } from "@xtandard/audit";
import {
  auditContext,
  auditElysia,
  auditPanel,
  type AuditElysiaOptions,
} from "@xtandard/audit/elysia2";
import { createMemoryStorage } from "@xtandard/audit/storage/memory";

const actions = defineActions({ "invoice.paid": { targets: ["invoice"] } });
const typed = createAuditCore({ storage: createMemoryStorage(), actions });
const core: AuditCore = createAuditCore({ storage: createMemoryStorage() });

const options: AuditElysiaOptions = { prefix: "/audit", core: typed };
new Elysia().use(auditElysia(options)).use(auditContext());
new Elysia().mount("/audit", auditPanel({ basePath: "/audit", core }));
