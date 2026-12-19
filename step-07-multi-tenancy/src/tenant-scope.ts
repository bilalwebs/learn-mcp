import type { Tier } from "./db/router";
import type { Role } from "./identity";

// Tenant-scoped names and the tenant envelope, shared by every later step (KV keys, Durable
// Object names, queue messages, Workflow runs, tasks and events). Every name the server stores
// starts with the company, so two companies can never share an entry (book lesson 18.12).
//
// The company and user always come from the verified identity, never from tool input.

// Who a piece of work is for. It travels with work that runs after the request that started it
// (queue messages, Workflow params, tasks, events), filled in from the verified identity.
//
// role and tier are a snapshot of the moment the work started. A handler must not trust them
// for a consequential action: it re-checks the user's current membership and role in the
// database right before acting, because the user may have been removed or demoted since.
export interface TenantEnvelope {
  orgId: string;
  userId: string;
  role: Role;
  tier: Tier;
}

// Company and user IDs are Better Auth IDs: letters, digits, '_' and '-'. Anything else (in
// particular ':', the separator below) is refused, so an ID can never forge another company's
// prefix, as an orgId of "acme:user:x" would.
const ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

// True for a value that may be used as a company or user ID in a tenant-scoped name.
export function isTenantId(value: unknown): value is string {
  return typeof value === "string" && ID_PATTERN.test(value);
}

function checkId(kind: "orgId" | "userId", value: string): void {
  if (!isTenantId(value)) {
    throw new Error(`${kind} must be 1 to 128 letters, digits, '_' or '-'`);
  }
}

// A Workers KV key for one company: org:<orgId>:<key>. The key part is chosen by the server
// (for example "settings"), never by the model.
export function tenantKey(orgId: string, key: string): string {
  checkId("orgId", orgId);
  if (typeof key !== "string" || key.length === 0) throw new Error("key must not be empty");
  return `org:${orgId}:${key}`;
}

// The name of one user's Durable Object inside one company: org:<orgId>:user:<userId>.
export function tenantObjectName(orgId: string, userId: string): string {
  checkId("orgId", orgId);
  checkId("userId", userId);
  return `org:${orgId}:user:${userId}`;
}
