Live `/mcp` URL: https://learn-mcp-step-07.bilalwebs.workers.dev/mcp
# Step 07 notes: one server for many companies
## What was built
- **Multi-tenancy.** One deployment serves many companies. Most use shared tables guarded by row-level security; an enterprise company gets its own Neon database (`stockroom_enterprise`) behind its own Hyperdrive config. The tenant router (`src/db/router.ts`) picks the database, so no tool knows which tier it uses. The decision and its trade-offs are in `TENANCY.md`.
- **A company per connection.** When an AI app connects, the person chooses a company, and the access token speaks for that one company for its whole life. The tenant context (`orgId`, `userId`, `role`, `tier`) is built once per request from the verified token, never from tool input.
- **Invitations.** An admin invites someone by email with `invite_member`. The invited person signs in with that email and accepts on `/accept-invitation`, which checks they are signed in, the email matches, and the invitation is still pending and unexpired.
- **Several companies per person.** A person can belong to more than one company. The "Choose a company" page lists each with its admin and the person's role, so two companies with the same name can be told apart. To work in another company, they disconnect and connect again.
- **Admin and member roles.** Membership decides which company's data a call may touch; the role decides what it may do there. Both are re-read from D1 on every request, so a removed or demoted person loses access on their next call.
- **Tenant isolation.** Every business row carries `org_id`, row-level security is forced on every business table, the company is set for one transaction at a time, and every KV key starts with `org:<orgId>:`.
- **Company settings.** Currency, fiscal year start and sales threshold, stored per company in Neon (`company_settings`, migration 0009) and cached in Workers KV under the company's own key.
## MCP Tools Available
- `list_my_companies`: Lists the companies the signed-in user belongs to, with their role, and marks the one this connection works in.
- `list_company_members`: Lists the members of the current company and their roles (admins only).
- `invite_member`: Invites a person by email to join the current company as a member (admins only).
- `remove_member`: Removes a member from the current company; they lose access on their next call (admins only).
- `get_company_settings`: Shows the current company's currency, fiscal year start and sales threshold.
- `update_company_settings`: Changes the current company's settings (admins only).
- The sales tools from step 6 (`describe_schema`, `answer_business_question`, `list_orders`, `get_sales_summary`, `create_order`, `compare_designs`) now work for whichever company the connection is for, on the shared or the enterprise database.
## What I learned
- **A connection is bound to one company.** The company is chosen at sign-in and written into the token. No tool takes a company or user ID, so the model can't ask for another company's data.
- **A person can belong to several companies.** Each connection still speaks for one of them. Switching means connecting again and getting a new token; the old token keeps its company.
- **Admin and member permissions** are checked on every call from the database, not from the token, so a role change takes effect straight away.
- **Tenant isolation** works in layers: the company comes only from the token, the router sends each company to its own database, and row-level security still hides other companies' rows even from a query that forgot its `WHERE` clause.
## Manual verification
Tested on the deployed server with three users:
- **User A** (`usera@example.com`): admin of their company.
- **User C** (`userc@example.com`): invited by User A and a member of A's company, as well as admin of their own.
- **User B** (`userb@example.com`): a separate company.

Verified:
- **Invitation flow:** User A invited User C, User C accepted on `/accept-invitation`, and User B could not accept User C's invitation or join User A's company.
- **Company selection:** User C selected a company during connection and verified the current company context.
- **ChatGPT:** connected as a custom MCP server and used the tools.
- **Claude:** connected as a custom connector and used the tools.
- **Admin-only actions:** User A could list members and invite members.
- **Member restrictions:** as a member, User C was refused admin-only actions with a 403.
- **Company data isolation:** each user saw only their own company's data and members.

`npm test` passed successfully, including tenant isolation tests. The cross-tenant suite is in `test/tenancy/`; its results are in `TENANCY.md`.
## Screenshots
- **`chatgpt.png`**: ChatGPT verification showing User A as admin and listing company members.
- **`claude.png`**: Claude verification showing User C as a member and the current company context.

## Reflection
In this step, I learned how one MCP server can serve many companies safely: each connection is bound to one company, and roles and memberships are checked on every request.
The most challenging part was the invitation and company selection flow, where the accept button and the company picker did nothing in a real browser, but I got past it by testing each step the way the browser sends it and fixing the origin check and the picker.
Next, I want to learn more about OAuth and session security, and about designing permissions for larger teams.
