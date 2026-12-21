# Auth

Who is making this request? Authentication is a pluggable provider on the panel; three ship, and the contract is one function if you need your own. (Whether they _may_ do it is authorization — [Authorization](./AUTHORIZATION.md). Portal tokens are a third, separate lane — [Portal](./PORTAL.md).)

## The contract

```ts
interface Principal {
  id: string;
  email?: string;
  name?: string;
  roles?: string[];
  metadata?: unknown;
}

interface AuthProvider {
  authenticate(request: Request): Promise<Principal | null>;
  /** Optional: the 401 to answer with (e.g. a `WWW-Authenticate` challenge). */
  challenge?(request: Request): Response | undefined;
}
```

Return a `Principal` to admit, or `null` for "not authenticated" (the handler answers `challenge()` or a plain JSON 401). A provider that **throws** is a backend failure (IdP down) and answers 500, not a misleading 401.

The principal is also the **actor** of control-plane operations: erasures, exports, checkpoints, prunes and catalog edits are self-audited with `{ id, name, email }` of the principal (`type: "operator"`), and events recorded through `POST /api/tenants/:tenant/events` without an `actor` default to the principal (`type: "api"`).

## Bundled providers

### `@xtandard/audit/auth/none` (default)

```ts
import { noAuth, ANONYMOUS_PRINCIPAL } from "@xtandard/audit/auth/none";
```

Everyone is `anonymous`. The default so the five-minute quickstart works — put anything internet-reachable behind real auth.

### `@xtandard/audit/auth/basic`

```ts
import { basicAuth, hashPassword } from "@xtandard/audit/auth/basic";

const auth = basicAuth({
  users: [{ username: "ops", passwordHash: await hashPassword("s3cret"), roles: ["admin"] }],
});
```

HTTP Basic with scrypt password hashes (never plaintext at rest), timing-safe verification, and a proper `WWW-Authenticate` challenge. Pair with `AUTH_MODE=basic` + `AUTH_USERNAME`/`AUTH_PASSWORD_HASH` (and `AUTH_ROLE`) on the CLI/standalone. `AUTH_MODE` accepts only `none` (the default, also when empty) or `basic`; any other value (e.g. a typo like `basci`) is rejected at startup rather than falling back to an open panel.

### `@xtandard/audit/auth/delegated`

```ts
import { delegatedAuth } from "@xtandard/audit/auth/delegated";

const auth = delegatedAuth({
  async authenticate(request) {
    const session = await myApp.getSession(request); // your cookie/JWT/IdP
    return session ? { id: session.userId, email: session.email, roles: session.roles } : null;
  },
});
```

The integration point for the auth your app already has — the panel never sees credentials, only your resolved principal.

`authenticate(request, ctx, context)` also receives the **framework context** the request arrived with, so a principal your framework already resolved is reused instead of recomputed. The adapters attach it: Elysia's handler context (with what `derive` / `resolve` added) for `auditElysia`, Hono's `c` for `auditPanel` from `/hono`, Express's `req` (`req.user` from passport, `req.res.locals`) for `/express`, and the Node `IncomingMessage` for the Node handler. `Bun.serve`, `Elysia.mount` and Next.js pass `undefined`. `context` is `{ adapter, ctx }`, for a provider shared by several frameworks.

```ts
import type { Context } from "hono";

const auth = delegatedAuth<Context>({
  authenticate(request, c) {
    const user = c?.get("user"); // set by your Hono auth middleware
    return user ? { id: user.id, email: user.email, roles: user.roles } : null;
  },
});
```

If you build your own `Request` for the panel (outside the adapters), attach the context with `setRequestContext(request, ctx)` from `@xtandard/kit/adapters/node`.

## Wiring

```ts
auditPanel({
  storage,
  auth, // AuthProvider
  authorization, // see docs/AUTHORIZATION.md
  portal: { secret }, // optional third lane, see docs/PORTAL.md
});
```

Order of evaluation per request: a presented `audpt_` bearer token wins (and, if invalid, fails closed with 401 — it never falls back to host auth); otherwise your `auth` provider runs. Public routes skip auth entirely: `/api/openapi.json`, `/api/integrity/keys` (the JWKS auditors verify against) and static UI assets. `/config` runs auth but never rejects — it reports `principal: null` so the UI can show a sign-in state.

## CSRF protection

The panel blocks cross-site request forgery **by default** (`csrf` option, `AuditCsrfOptions`, from `@xtandard/kit/server`). A request a browser can send cross-site **without a CORS preflight** — an HTML form post, a bodyless `POST` (`/api/prune`, `/api/tenants/:t/checkpoints`, a stream retry), or a `text/plain` / `multipart/form-data` / `application/x-www-form-urlencoded` `POST` — is answered `403 { "code": "CSRF" }` before any route runs, unless:

- its `Sec-Fetch-Site` is `same-origin` (or `none`), or its `Origin` is the panel's own host (`Host` or `X-Forwarded-Host`);
- its `Origin` is in `csrf.allowedOrigins` or allowed by the panel's `cors`;
- it carries a bearer token (`Authorization: Bearer …`: API keys, `audpt_` portal tokens), which a browser never attaches on its own. `Basic` credentials do not count: browsers resend them by themselves.

What always passes: `GET`/`HEAD`/`OPTIONS`, JSON requests (recording through `POST /api/tenants/:t/events`), `PUT`/`PATCH`/`DELETE` (all preflighted, so CORS already guards them) and non-browser clients (no `Origin`, no `Sec-Fetch-Site`) such as an ingest service or the CLI. The bundled UI and the React embeds (`<AuditDashboard>`, `<AuditPortal>`) send `X-Xtandard-Csrf: 1` on bodyless and form `POST`s, so they pass from any origin your CORS layer allows.

```ts
auditPanel({
  storage,
  // Same-origin panels need nothing. Trust another origin that posts forms with cookies:
  csrf: { allowedOrigins: ["https://app.acme.com"] }, // or (origin) => origin.endsWith(".acme.com")
  // csrf: false, // turn the check off (only when a gateway or a token of your own guards mutations)
});
```

A cross-origin embed with cookie auth already lists its origin in the panel's `cors`, and that origin is trusted, so there is nothing more to set. When your framework answers CORS instead, the embed's requests pass too (they are JSON or carry `X-Xtandard-Csrf`, both preflighted). The check covers every route the panel answers; if you answer state-changing routes of your own in front of it, run the same check there: `checkCsrf(request, csrfOptions, corsOptions)` from `@xtandard/kit/server` returns the `403` response, or `null` when the request passes.
