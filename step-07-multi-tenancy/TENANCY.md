# Tenancy decision record: Stockroom's sales server

This record explains how the step 7 server keeps each company's data apart, which isolation model it uses for which kind of customer, and why. It follows book lesson [19.7 Shared tables, or a database per company?](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/three-ways-to-keep-data-apart/) and Neon's [multitenancy guide](https://neon.com/docs/guides/multitenancy).

## 1. Why this server is multi-tenant

Stockroom sells one sales assistant to many companies (tenants) from one deployment: many small distributors on a shared plan, and one large retailer that insists on its own database. Every company has its own people, orders, customers and settings, and no company may ever see another's. A single leak would end Stockroom's business.

So multi-tenancy is the architecture of the whole server, not a feature of one tool:

- The company comes only from the verified access token, chosen when the user connects (book lesson [18.10](https://agentfactory.panaversity.org/building-ai-workers/securing-connectors/where-the-tenant-comes-from/)). No tool takes a company or user ID as input.
- Every business row carries `org_id`, and the database itself enforces which company a query may touch.
- One data layer decides where each company's data lives, so tools never need to know.

## 2. The three isolation models

| Model | What it means |
| --- | --- |
| **Shared schema + row-level security** (pool) | All companies share the same tables. Every row carries `org_id`, and Postgres row-level security filters every query to the company set for the transaction. |
| **Schema per tenant** (bridge) | One Postgres database, but each company gets its own schema (`tenant_acme.orders`, `tenant_beta.orders`, ...), with the same tables in each. |
| **Database per tenant** (silo) | Each company gets its own database (or its own Neon project), with its own tables and its own connection. |

## 3. Comparison

| | Shared schema + RLS | Schema per tenant | Database per tenant |
| --- | --- | --- | --- |
| **Isolation** | Logical. Every row is guarded by a forced policy on `org_id`, so even a query that forgets its filter sees only the caller's rows. A wrong policy, a role with `BYPASSRLS`, or a cache that ignores the company could still leak, so these need their own checks (book lesson 19.10). | Stronger naming boundary: a query must name the right schema. But all schemas share one database and one set of roles, so a wrong `search_path` or a broad grant can still cross companies. | Strongest. A company's connection reaches only its own database; another company's rows are not there to leak. |
| **Cost** | Lowest. One database and one connection pool for every company. Adding a company adds rows, not infrastructure. | Low to medium. One database, but thousands of schemas make the catalog large and tooling slower. | Highest. A database (and its connection pool and Hyperdrive config) per company, even for a company with a few hundred rows. |
| **Migrations** | Simplest. Each numbered migration runs once. | Every migration runs once per schema; a failure halfway leaves schemas on different versions. | Every migration runs once per database, by script. Drift between databases is the main risk, so a migrate-all script is required. |
| **Performance / noisy neighbours** | One company's heavy import or report shares compute and connections with everyone. Needs per-company limits. | The same: schemas share one database's compute. | Best. A company's load stays on its own database (if it also has its own compute). |
| **Backup & restore** | One backup for everyone. Restoring one company means extracting its rows by `org_id`, not rolling back the whole database. | One backup, but a single schema can be dumped and restored on its own. | Each database is backed up and restored on its own, without touching anyone else. |
| **Compliance** | Hardest to argue to an auditor who asks for physical separation, data residency or deletion guarantees. | Somewhat easier, but still one database. | Easiest: separate storage, separate credentials, and closing a company can mean deleting its database. |

## 4. Decision

**Shared schema with row-level security for normal customers, and a dedicated Neon database for enterprise customers.**

How this step builds it:

- **Shared tier (default).** Every company starts here. Its rows live in the shared tables of `neondb` on the `step-07` Neon branch, reached through the shared Hyperdrive config (binding `HYPERDRIVE`). Row-level security is enabled and forced on every table with an `org_id` (migrations 0007 and 0008). `forTenant` sets the company per transaction with `set_config('app.tenant_id', $1, true)` (book lesson [19.9](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/one-company-per-transaction/)).
- **Enterprise tier.** A company whose row in `public.tenants` says `enterprise` gets its own database, `stockroom_enterprise`, reached through its own Hyperdrive config (binding `HYPERDRIVE_ENTERPRISE`). The same numbered migrations run on it, so it has the same tables and the same row-level security: `npm run db:migrate:all` applies them to the shared database (`DATABASE_URL`) and to every enterprise database (`TENANT_DATABASE_URLS`), one after another, and reports any database that fails.
- **One router.** `src/db/router.ts` turns a company into the right database connection. A binding name read from the `tenants` table is used only if it is on the router's allow-list. An enterprise company whose database is not configured gets an error, never the shared database. Tools call `forTenant` and never see the tier.
- **The same guards on both tiers.** The Worker connects only as the `connector` role (no `BYPASSRLS`, no schema changes, no `TRUNCATE`), and query caching is off on both Hyperdrive configs, because a cache keyed on query text cannot see the company setting.

Schema per tenant is not used. For many small companies it adds migration and catalog cost without the isolation of a separate database, and for a large company a dedicated database is the clearer boundary.

**Known limit of this setup.** To stay on Neon's free plan, the enterprise database is a second database on the same Neon branch, not a separate Neon project. It has its own tables, credentials path and Hyperdrive config, but it shares the branch's compute and its point-in-time restore with the shared database. A paying enterprise customer would get its own Neon project (its own compute, backups and region). Moving it there changes only the Hyperdrive config the binding points at, not the code.

## 5. Why this fits Stockroom

- **Many small distributors, low cost.** Most of Stockroom's customers are small. Shared tables mean a new company costs nothing to add, one migration updates everyone, and row-level security keeps them apart even if one query has a bug.
- **One large retailer with its own database.** The retailer's requirement is met without a fork of the code or a second deployment: it is a row in `tenants` and a Hyperdrive binding, and every tool works for it unchanged.
- **One deployment for everyone.** Both tiers run in the same Worker, so every fix and feature ships once.
- **A leak would end the business.** The company comes only from the token, the database enforces it on both tiers, the router fails closed, and the Worker's role cannot switch off the guard. Each of these is checked by tests rather than trusted.
- **Room to grow.** A shared-tier company can move to the enterprise tier later by copying its rows to a dedicated database and changing its `tenants` row. Noisy neighbours on the shared tier are handled first with per-company limits, and with a dedicated tier when a company outgrows them.

## Tenant Context Map

Every place the server touches company data needs the tenant context: the company (`orgId`), the user (`userId`) and their role, and from build step 3 the tier. In every place below the rule is the same: **the context comes from the authenticated identity, never from what the client or the model sends.**

Where the context comes from today: `/mcp` is protected by `requireMcpAuth` (`src/index.ts`), which verifies the access token's signature, issuer, audience and expiry. `resolveIdentity` (`src/identity.ts`) then takes `userId` from the token's `sub` claim and `orgId` from its `urn:learn-mcp:org_id` claim (the company the user chose when connecting), and re-reads the user's role from the D1 `member` table on every request, so a removed or demoted member loses access on the next call. The identity reaches the MCP server through `authInfo` (`src/mcp.ts`) and is handed to every tool. Build step 3 turns this into one tenant module that resolves `{ orgId, userId, role, tier }` once per request.

### MCP Tools

`describe_schema`, `answer_business_question`, `list_orders`, `get_sales_summary`, `create_order` and `compare_designs` (`src/sales-tools.ts`), and `list_company_members` (`src/members.ts`).

- **Why:** every tool reads or writes one company's rows (or its member list), so it must know which company it acts for.
- **Never accepted from input:** a company or user ID, an `org_id`, a role, a tier, a database name or SQL. No input schema has such a field, and `test/sales-tools.test.ts` fails if one appears. `create_order` also takes no price and no order ID.
- **Always from the identity:** `identity.orgId` is the `$1` of every statement, and `identity.role` decides admin-only tools such as `list_company_members`.

### MCP Resources

`sales://schema` (`src/resources.ts`).

- **Why:** today it is a fixed description of the table design with no company rows, so it is cached publicly (`cacheScope: "public"`). Any future resource that returns company data, such as one per order, must be scoped to the caller's company.
- **Never accepted from input:** a company ID in the resource URI. A guessed URI (for example `sales://orders/<id>`) must never return another company's data, and a resource whose result depends on the caller must never be cached publicly.
- **Always from the identity:** the company for any company-specific resource, whose result is cached only privately (`cacheScope: "private"`).

### MCP Prompts

`explore_sales` (`src/prompts.ts`).

- **Why:** the prompt only builds instructions that tell the model which tools to call. It reads no data itself, but the tools it names act for the caller's company.
- **Never accepted from input:** a company in its arguments. Its one argument, `focus`, is an enum (revenue, customers or products).
- **Always from the identity:** the company of every tool call the prompt leads to, through the tools above.

### Database access

`forTenant` (`src/db/tenant.ts`), the only way tools reach Neon.

- **Why:** row-level security on every table with an `org_id` (migrations 0007 and 0008) needs the company set in each transaction, or it shows nothing (it fails closed).
- **Never accepted from input:** the value passed to `set_config('app.tenant_id', $1, true)`, the database connection, or the role the Worker connects as. Tools never import the database driver or open a connection; `test/db/query-check.test.ts` fails if they do.
- **Always from the identity:** the `orgId` set for the transaction, passed as a parameter and never joined into SQL text. The Worker always connects as the `connector` role (no `BYPASSRLS`).

### KV storage

Company settings (build step 5), cached in Workers KV through the `SETTINGS` binding by `src/settings.ts`. Neon (`public.company_settings`) is the source of truth.

- **Why:** KV has no row-level security. The only thing that keeps two companies' entries apart is the key.
- **Never accepted from input:** any part of a key that names the company, or a whole key. A bare key such as `settings` would be shared by every company.
- **Always from the identity:** the company prefix, built by the tenant helper: `tenantKey(ctx, "settings")` gives `org:<orgId>:settings`. Cached settings are cleared on update.

### Router

The tenant router (`src/db/router.ts`), called by `forTenant`.

- **Why:** it decides whether a company's queries go to the shared database (`HYPERDRIVE`) or to its own database (`HYPERDRIVE_ENTERPRISE`). A wrong decision would send a company's queries to a database that holds someone else's data, or none of its own.
- **Never accepted from input:** the tier, the database or the binding name. The tier comes from the `tenants` table, which the Worker can only read (tiers are set by the owner), and a binding name from that table is used only if it is on the router's allow-list. An unconfigured enterprise database is an error, never a fallback to the shared one.
- **Always from the identity:** the `orgId` used to look up the company's `tenants` row, which is read under row-level security, so a company can read only its own row.

### Logging / Audit

Tool failure logs (`src/sales-tools.ts`, through `describeDbError` in `src/db/tenant.ts`) and, from later steps, an audit log of consequential actions.

- **Why:** a log line that names the wrong company misleads an investigation, and a log line that carries row values leaks data to whoever reads the logs (book lesson 19.10).
- **Never accepted from input:** the company or user written in a log field, and no row values at all. Logs carry the error kind, the SQLSTATE and Postgres's short message, never a statement's parameters or an error's `detail`. Tool errors returned to the model never include database messages.
- **Always from the identity:** the `orgId`, `userId` and request ID on any log or audit entry that records who did what. Log fields that carry the company start with it, like every other name the server stores.

### Future background jobs

Queue messages (step 12), Workflow runs (step 13), tasks (step 14) and events (step 15).

- **Why:** this work runs after the request that started it has ended, sometimes hours later, so it cannot see that request's token, and the person may have been removed or demoted since.
- **Never accepted from input:** a company or user inside a message body, a Workflow parameter or a task argument written by the model or a client. A message is not a credential.
- **Always from the identity:** the tenant envelope, `TenantEnvelope { orgId, userId, requestId }`, filled in from the verified identity when the work is started (build step 3). The handler re-checks that user's current membership and role in the database right before each consequential action, and stops with a clear reason if the right is gone. Durable Object names come from the same tenant helper: `tenantObjectName(ctx)` gives `org:<orgId>:user:<userId>`.

## Invitations: a known limit

An admin invites someone with `invite_member`. The server sends no email, so the admin shares the link (`/accept-invitation?id=<invitation id>`), and the person accepts it on this server, signed in (`src/pages.ts`, `src/invitations.ts`).

**The invitation is accepted only by a signed-in user whose email matches it, not a verified email.** The README asks for a verified email. This server never verifies email addresses: sign-up sends no email, so Better Auth's `emailVerified` is always false, and requiring it would block every invitation. So the check is that the signed-in account's email equals the invited email (compared trimmed and lower-cased).

What that means:

- **The risk.** Anyone who can create an account with the invited address before the real person does, and who also has the link, could accept. Two things are needed together: the link (which the admin shares privately) and an account with that exact address.
- **What limits it.** An invitation is for one email, expires after 48 hours, and can be used once. An invitation for a different email is shown exactly like one that does not exist, so a forwarded or guessed link does not reveal that it is real. Only admins can invite, and `remove_member` takes a wrongly added person out again; they lose access on their next request.
- **How to close it.** Add email verification (an email provider and Better Auth's verification flow), then require `emailVerified` in `acceptInvitation`. A company with its own identity provider can use single sign-on instead (README build step 6), so membership comes from the company's own directory.

## Single sign-on: per-company identity providers

Stockroom's large retailer wants its staff to sign in with the accounts its IT team already manages. README build step 6 adds this with Better Auth's SSO plugin (`@better-auth/sso`): a company links **its own** OpenID Connect (OIDC) identity provider, such as Okta or Microsoft Entra ID, and its staff sign in through it and land in that company.

### Overview

- **How it fits together.** Single sign-on answers only "who is this person?". It replaces the password step of the sign-in page and nothing after it. The AI app still connects through this server's own OAuth flow, the token still names one company, and `/mcp` still re-checks membership and role in D1 on every request (book lesson 18.10).
- **One provider, one company.** Every identity provider is stored with the company it belongs to (`organizationId` in D1's `ssoProvider` table, migration `migrations/0002_sso.sql`). People who sign in through it join that company and no other.
- **OIDC only.** The setup page, the sign-in form and the tests cover OIDC. SAML is refused on every path (see Security below).
- **Where it lives.**
  - `src/create-auth.ts` configures the plugin.
  - `src/sso.ts` holds the registration rules.
  - `src/pages.ts` has the admin setup page (`/sso-setup`) and the "Sign in with your company" form.
  - `test/sso.test.ts`, with a fake identity provider in `test/fake-idp.ts`, proves the rules.
- **How this differs from step 4.** Step 4's optional SSO prompt was about signing people in with an identity provider at all. Here every provider is tied to one company. It decides which company its staff join, as members, and a person can still belong to other companies (see Multiple companies below).

### Registration

- **Only a company admin can link a provider.** The admin opens `/sso-setup` while working in their company, and enters:
  - a provider ID;
  - the provider's issuer URL;
  - the staff's email domain;
  - the client ID and client secret of the app they created at the identity provider.
- **Where the details go.** The page passes them to `registerCompanySsoProvider` in `src/sso.ts`, which is the only place this server registers a provider.
- **The company comes from the admin's session, never from the form.** `registerCompanySsoProvider` takes the active company from Better Auth's session cookie. It re-reads the admin's role in that company from D1, validates the form with Zod, and then registers the provider for that company.
- **Every provider is linked to a company. Global providers are forbidden.** By default the plugin allows a provider with no company. Anyone who can make the identity provider assert an email at that provider's domain could then sign in through it without joining any company, and they would get a Personal company of their own. So a before-hook in `src/create-auth.ts` refuses every `/sso/register` call without a non-empty `organizationId` (400, `ORGANIZATION_REQUIRED`). That covers calls to Better Auth's own endpoint (`/api/auth/sso/register`) as well as this server's code.
- **A provider can't become global later.** The plugin's update endpoint never writes `organizationId`, and no providers are defined in code (`defaultSSO` is not used).
- **After registering.** The admin registers the redirect URI shown on the result page at their identity provider: this server's URL followed by `/api/auth/sso/callback/<provider ID>`. The client secret is stored by the plugin in D1's `ssoProvider` table, which holds auth data only, and is never shown again.

### Trusted origins

- **What the setting is.** `SSO_TRUSTED_ORIGINS` lists the identity providers' origins, separated by commas. For example: `https://dev-123456.okta.com,https://login.microsoftonline.com`.
- **Where it's set.** It's a text binding in `cloudflare.config.ts` for the deployed Worker, and a line in `.dev.vars` for `npm run dev`. It isn't a secret.
- **Why the plugin needs it.** The plugin fetches a provider's discovery document only from a trusted origin. It also checks the provider's endpoints against them.
- **HTTPS only, exact origins only.** `parseTrustedOrigins` keeps an entry only if it is a plain `https://` origin with no path, query, fragment, user name or wildcard.
  - Better Auth would accept a pattern such as `*.example.com`, but a pattern trusts hosts nobody has checked, so it is refused.
  - Duplicates are merged.
  - Anything else is left out and logged, so a typo never trusts more than was meant and never stops sign-in.
- **When it's empty.** The option isn't passed to Better Auth at all, so its behaviour is unchanged: it trusts only its own origin. No identity provider can then be registered; registration fails with `discovery_untrusted_origin` before the provider is contacted.
- **A known effect.** Better Auth trusts these origins across the whole app, including its redirect and cross-site request checks, so only checked identity providers belong in the list.

### User provisioning

- **Everyone who joins through a provider is a member.** `organizationProvisioning.defaultRole` is `"member"`, and no rule maps identity-provider groups to `admin`. An admin of a company can change that company's identity provider, so that power is not handed to whoever manages a group at the identity provider. An admin can promote a member later, as for any member.
- **The first sign-in.** The person enters the provider ID on the sign-in page ("Sign in with your company"), signs in at their identity provider, and comes back to `/api/auth/sso/callback/<provider ID>`. The plugin then creates the user and links the identity provider's account. It creates the session, and adds the user to the provider's company.
- **No Personal company is created.** A person who signs up with a password gets a "Personal company" when their first session is created (the `session.create.before` hook in `src/create-auth.ts`). The SSO plugin creates the session **before** it adds the membership (in `handleOIDCCallback` in `@better-auth/sso`), so without a special case the hook would see no membership yet and create a Personal company too. So the hook recognises an SSO callback (`/sso/callback/:providerId`), looks the provider up, and uses its company without creating anything.
- **The active company.** After an SSO sign-in, the session's active company is the provider's company, on the first sign-in and on every later one. A returning SSO user signs in as the same user, with the same membership, and gets no new company.
- **The AI app's connection carries on.** The sign-in form sends the signed OAuth query (`oauth_query`), as the password form does. Better Auth keeps it through the trip to the identity provider and resumes the AI app's authorization afterwards, usually straight to the consent page.

### Multiple companies

- **The company picker still decides.** If the person belongs to more than one company, for example a retailer employee who also has their own distributor account, the existing `/select-company` page asks which company this connection is for. That holds after an SSO sign-in too, even though the SSO company is the active one.
- **A token speaks for one company.** The chosen company is written into the access token (`urn:learn-mcp:org_id`) for that token's whole life, and every tool acts for it alone.
- **Switching companies means reconnecting.** No tool changes the company a token speaks for (`list_my_companies` says so). To work in another company, the person disconnects the AI app, connects again and picks the other company.

### Pending invitations

The plugin does not add someone to a company when they have a pending, unexpired invitation to it. It leaves the invitation to decide their role. Such a person signs in through SSO, but belongs to no company yet.

- **No token.** Their session's active company is the provider's company, which they are not a member of, so the flow sends them to `/select-company`. That page offers only companies they belong to, here none, so no token is issued. Making that company active is refused too.
- **No Personal company either.** The SSO branch of the session hook creates nothing.
- **To join,** they accept the invitation on `/accept-invitation` (with the email match described above) and then connect again. They join with the invited role.

### Security

- **`organizationId` is required** on every provider registration, by the before-hook. This makes global providers impossible.
- **SAML is refused.** The same before-hook refuses any `samlConfig`, with 400 `SAML_NOT_SUPPORTED`. It does this on registration and on `/sso/update-provider`, where it would add SAML to an OIDC provider, for both HTTP calls and `auth.api` calls. OIDC registrations and updates are unchanged.
- **Who may register.** `providersLimit` gives registration only to someone who is an admin of at least one company, read from D1 on each attempt; everyone else is refused with 403. The plugin itself then checks that the caller is an owner or admin of the company named. `src/sso.ts` checks the admin role in the session's company again.
- **The admin setup page checks the request's `Origin`.** A POST to `/sso-setup` must come from this server's own origin, so another site can't use an admin's cookie to change their company's sign-in. Its errors are short sentences (`SSO_REGISTRATION_MESSAGES`), never raw Better Auth or database errors, and it never shows the client secret again.
- **Trusted-origin validation.** Discovery documents are fetched only from origins in `SSO_TRUSTED_ORIGINS`, which must be exact `https://` origins. The plugin also refuses non-public hosts for the token, user-info and key endpoints unless they are trusted, so a provider can't point the server at an internal address.
- **The rest of the server's rules still apply.** SSO users are members like any others: the token names one company, `/mcp` re-checks membership and role on every request, and a removed member loses access on their next call, with the same token.

### Current limits

- **No SAML.** Only OIDC is supported. A company whose identity provider speaks only SAML can't use single sign-on here yet. Adding it would mean lifting the `SAML_NOT_SUPPORTED` refusal, and testing SAML's own checks (signatures, audience, replay) first.
- **No domain verification.** A provider's email domain only chooses which provider a sign-in goes to. Nothing proves the company owns that domain, which needs DNS records. Two consequences follow:
  - An identity provider is trusted for whatever email addresses it asserts, and those sign-ins only create new users.
  - The plugin never links them to an existing account by email. That is safer, but it means the next limit.
- **No `resolveUser`.** The plugin's way to map an identity-provider account to an existing user needs a database with native transactions, and D1 has none. For the same reason `guardProviderMutation` is not available: a company admin can update or delete their company's provider with only the plugin's owner or admin check.
- **Password accounts can't link automatically.** Someone who already has an email-and-password account here, and later signs in through SSO with the same email, is refused (`account not linked`). They keep using their password, or the account is linked by hand.
- **Only an admin can register a provider.** A company's staff can't set up SSO themselves. An admin signs in with a password first, opens `/sso-setup` in their company, and registers the provider.
- **Emails from SSO are not verified.** `trustEmailVerified` is off, so SSO users start with `emailVerified` false, like everyone else here. Invitations are still matched by email only (see Invitations: a known limit).

**Tests.** `test/sso.test.ts` covers the rules above against the real Worker and D1, with a fake OIDC identity provider: 40 tests. They cover the setup page's gates and its `Origin` check, every registration refusal (including SAML), the trusted-origin parsing, the first and later sign-ins, the company picker, the pending invitation and removal. The full suite passes (761 tests; see Cross-tenant test results below). A real identity provider is still to be tried by hand (README build step 8).


## Cross-tenant test results (README build step 7)

The cross-tenant suite in `test/tenancy/` acts as one company and tries every way to reach another company's data. A test passes only if every attempt fails. It runs with `npm test`, against the real Worker, its D1 database and two throwaway Neon databases: a shared database and an enterprise company's own database, both with the same migrations.

**Final run (2026-12-17).** `npm run typecheck` passes. `npm test` gave **39 test files, 761 tests passed, 0 failed, 0 skipped**, in 1,234 seconds. The cross-tenant suite is 208 of those tests, in 11 files.

### How the suite finds a leak

- **Two companies of each kind.** The demo companies alpha and beta are on the shared tier; beta's first customer is renamed "Beta Only Ltd", so any leak between them is visible. Each test file also creates its own shared-tier company and enterprise company, so files that run at the same time never share a company.
- **Decoy rows.** Each company also has a row under its own ID in the database it must never reach: the enterprise company's in the shared database, the shared company's in the enterprise database. Row-level security can't hide those rows, because they carry the caller's own `org_id`. A reply that contains "DECOY" therefore means a query reached the wrong database.
- **Real tokens.** The token tests go through the whole OAuth flow (sign-up, company choice, consent, code, token), then call `/mcp` with the token, as Claude or ChatGPT does.

### What each suite proves

| File | Tests | What it proves |
| --- | --- | --- |
| `shared-isolation.test.ts` | 7 | Two shared-tier companies in the same tables never see each other's rows. With no `WHERE` clause, each sees exactly its own `org_id` in every business table. A company with no rows sees nothing. |
| `enterprise-isolation.test.ts` | 11 | The enterprise company's data is out of reach of shared companies, and the other way round. Each tier's routing reaches only its own data, even with the other company's decoy in the same tables. |
| `company-switching.test.ts` | 11 | Each token names exactly one company, the one chosen. A new connection gives a new token for the new company. Old tokens keep their company, even when the browser switches company. |
| `tool-isolation.test.ts` | 32 | Every tool, one by one: `describe_schema`, `answer_business_question`, `list_orders` (including another company's cursor), `get_sales_summary`, `compare_designs`, `create_order` (another company's IDs, a price or order ID in the arguments), `list_company_members`, `list_my_companies`, `get_company_settings` and `update_company_settings`. Each tool answers only for the caller's company, ignores a company named in its arguments in every form, and leaks nothing in its replies or refusals. |
| `row-level-security.test.ts` | 32 | On both databases: RLS is forced on every table with an `org_id`. Its policies filter `org_id` on `app.tenant_id` for reads and writes. Writes to another company are refused, and updates or deletes aimed at it change nothing. The Worker's role can't switch RLS off nine different ways. With no company set it sees nothing. The company is set per transaction only. Crafted company values and SQL in tool arguments get nowhere. |
| `authorization.test.ts` | 24 | Removed members are refused (403) on their next call with the same token. Non-members are refused by every tool. Edited tokens are refused (401). Nobody can choose a company they don't belong to. Role changes apply on the next call. No token, however valid, gets past a missing membership. |
| `enterprise-routing.test.ts` | 20 | The enterprise company always reaches its own database and shared companies always the shared one, including when calls overlap. Routing stays right after company switching, after reconnecting with a new browser and AI app, and after membership changes. Decoys never appear. Arguments naming a tier, a database, a binding or another company change nothing. |
| `regression.test.ts` | 22 | One pass over everything that existed before: the same 12 tools, the resource and the prompt, every page, the OAuth flow, token claims, the tools through `/mcp`, company switching, routing, settings and authorization. |
| `data-isolation.test.ts`, `rls.test.ts`, `tokens.test.ts` | 49 | Earlier versions of the suites above (see the note below). |

### Coverage of README build step 7

- **Guessed IDs:** another company's customer, product and order IDs (`create_order`, `tool-isolation`), and another company's `list_orders` cursor.
- **Resource URIs:** guessed `sales://` URIs for another company's order (`data-isolation`). There are no note URIs: the notes were replaced by the sales data in build step 5.
- **KV keys:** every settings key starts with `org:<orgId>:`, and each company's entry holds its own value (`tool-isolation`, `regression`).
- **A query with its `WHERE` clause removed:** row-level security still shows only the company set, on both databases (`shared-isolation`, `enterprise-isolation`, `row-level-security`, `enterprise-routing`).
- **Choosing a company the user doesn't belong to:** refused, and no token is issued for it (`authorization`, `company-switching`).
- **Access after removal:** refused on the next call with the same token (`authorization`, `regression`).
- **A shared-tier and a dedicated-tier company:** every suite uses both.

### Known limits of these results

- **Same branch for both tiers.** The enterprise test database is a second database on the same Neon branch as the shared one, as in production here (see Decision). The tests prove the routing and the policies, not separate compute.
- **Overlapping older files.** `data-isolation.test.ts`, `rls.test.ts` and `tokens.test.ts` repeat checks the newer suites make in more depth, and add about 345 seconds of test time. Only two of their checks exist nowhere else: `invite_member` and `remove_member` across companies, and guessed resource URIs, both in `data-isolation.test.ts`. They're kept until those two checks have a home in `tool-isolation.test.ts`.
- **Two older tests close to their limit.** Two tests outside `test/tenancy/` ran close to their 30-second limit in the final run: `test/db/rls.test.ts`'s planted `WITH CHECK` bug took 29.9 seconds, and `test/db/sales-tools-db.test.ts`'s ten questions took 25.6 seconds. They passed, but a busier Neon compute can time them out.
