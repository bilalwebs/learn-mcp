import { auth } from "./auth";
import type { Role } from "./identity";
import type { TenantEnvelope } from "./tenant-scope";

// Invitations and memberships (README build step 5), read and written through Better Auth's
// own database adapter (the D1 tables of its organization plugin: invitation, member, user),
// as identity.ts and members.ts do, so table and column names always match its schema.
//
// Better Auth's organization endpoints expect a signed-in browser session, not the connector's
// OAuth token, so the MCP tools cannot call them. These functions write the same tables
// directly, and so they make the checks those endpoints would make themselves:
//   - the company is always the caller's own (tenant.orgId), never an input;
//   - only an admin may invite or remove (tenant.role, re-read from D1 for this request);
//   - an invitation is accepted only by a signed-in user whose email matches it.
//
// The server sends no email. An invitation is accepted on this server's own signed-in page,
// and only the email match proves the person is the one invited; see TENANCY.md.

export type InviteRole = Extract<Role, "admin" | "member">;
const INVITE_ROLES: readonly string[] = ["admin", "member"];

// How long an invitation stays open: Better Auth's own default (48 hours).
const INVITATION_LIFETIME_MS = 48 * 60 * 60 * 1000;

const PENDING = "pending";
const ACCEPTED = "accepted";

// Email addresses are compared trimmed and lower-cased, as Better Auth stores them.
function normaliseEmail(email: string): string {
  return email.trim().toLowerCase();
}

// A loose shape check only: the tools validate addresses with their own Zod schema.
function looksLikeEmail(email: string): boolean {
  return email.length > 0 && email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

async function adapter() {
  return (await auth.$context).adapter;
}

interface UserRow {
  id: string;
  email: string;
}
interface MemberRow {
  id: string;
  organizationId: string;
  userId: string;
  role: string;
}
interface InvitationRow {
  id: string;
  organizationId: string;
  email: string;
  role: string | null;
  status: string;
  expiresAt: Date | string;
  inviterId: string;
}

// ---------------------------------------------------------------- createInvitation

export type CreateInvitationResult =
  | { ok: true; invitation: { id: string; email: string; role: InviteRole; expiresAt: string } }
  | { ok: false; reason: "not_admin" | "invalid_email" | "invalid_role" | "already_member" | "already_invited" };

// Invite a person, by email, to the caller's company, as a member or an admin.
export async function createInvitation(tenant: TenantEnvelope, email: string, role: InviteRole): Promise<CreateInvitationResult> {
  if (tenant.role !== "admin") return { ok: false, reason: "not_admin" };
  if (!INVITE_ROLES.includes(role)) return { ok: false, reason: "invalid_role" };
  const invitedEmail = normaliseEmail(email);
  if (!looksLikeEmail(invitedEmail)) return { ok: false, reason: "invalid_email" };

  const db = await adapter();

  // Someone with that email who is already in this company needs no invitation.
  const user = await db.findOne<UserRow>({ model: "user", where: [{ field: "email", value: invitedEmail }] });
  if (user) {
    const membership = await db.findOne<MemberRow>({
      model: "member",
      where: [
        { field: "userId", value: user.id },
        { field: "organizationId", value: tenant.orgId },
      ],
    });
    if (membership) return { ok: false, reason: "already_member" };
  }

  // One open invitation per email per company.
  const open = await db.findMany<InvitationRow>({
    model: "invitation",
    where: [
      { field: "organizationId", value: tenant.orgId },
      { field: "email", value: invitedEmail },
      { field: "status", value: PENDING },
    ],
  });
  if (open.some((i) => new Date(i.expiresAt).getTime() > Date.now())) return { ok: false, reason: "already_invited" };

  const now = new Date();
  const expiresAt = new Date(now.getTime() + INVITATION_LIFETIME_MS);
  // The adapter generates the id.
  const created = await db.create<Omit<InvitationRow, "id"> & { createdAt: Date }, InvitationRow>({
    model: "invitation",
    data: {
      organizationId: tenant.orgId,
      email: invitedEmail,
      role,
      status: PENDING,
      expiresAt,
      createdAt: now,
      inviterId: tenant.userId,
    },
  });
  return { ok: true, invitation: { id: created.id, email: invitedEmail, role, expiresAt: expiresAt.toISOString() } };
}

// ---------------------------------------------------------------- acceptInvitation

// The person accepting, from a signed-in browser session (the accept page), never from input.
export interface SignedInUser {
  userId: string;
  email: string;
}

export type AcceptInvitationResult =
  | { ok: true; organizationId: string; role: InviteRole }
  | { ok: false; reason: "not_found" | "expired" | "not_pending" | "already_member" };

// Accept an invitation as the signed-in user. The company and the role come from the
// invitation row; the only thing taken from the link is which invitation it is.
export async function acceptInvitation(invitationId: string, user: SignedInUser): Promise<AcceptInvitationResult> {
  const db = await adapter();
  const invitation = await db.findOne<InvitationRow>({ model: "invitation", where: [{ field: "id", value: invitationId }] });
  // An invitation for someone else is reported exactly as one that does not exist, so a
  // guessed or forwarded link tells nobody that it is real.
  if (!invitation || normaliseEmail(invitation.email) !== normaliseEmail(user.email)) {
    return { ok: false, reason: "not_found" };
  }
  if (invitation.status !== PENDING) return { ok: false, reason: "not_pending" };
  if (new Date(invitation.expiresAt).getTime() <= Date.now()) return { ok: false, reason: "expired" };
  // A stored role outside the two this server knows is not trusted; such an invitation is unusable.
  if (!invitation.role || !INVITE_ROLES.includes(invitation.role)) return { ok: false, reason: "not_found" };
  const role = invitation.role as InviteRole;

  const existing = await db.findOne<MemberRow>({
    model: "member",
    where: [
      { field: "userId", value: user.userId },
      { field: "organizationId", value: invitation.organizationId },
    ],
  });
  if (existing) return { ok: false, reason: "already_member" };

  // D1 has no transactions across these writes. Claim the invitation first: the update only
  // matches while it is still pending, so of two accepts at the same moment only one wins.
  const claimed = await db.update<InvitationRow>({
    model: "invitation",
    where: [
      { field: "id", value: invitation.id },
      { field: "status", value: PENDING },
    ],
    update: { status: ACCEPTED },
  });
  if (!claimed) return { ok: false, reason: "not_pending" };

  try {
    await db.create({
      model: "member",
      data: { organizationId: invitation.organizationId, userId: user.userId, role, createdAt: new Date() },
    });
  } catch (err) {
    // Put the invitation back, so the person can try again.
    await db.update({ model: "invitation", where: [{ field: "id", value: invitation.id }], update: { status: PENDING } }).catch(() => {});
    throw err;
  }
  return { ok: true, organizationId: invitation.organizationId, role };
}

// ---------------------------------------------------------------- removeMember

export type RemoveMemberResult =
  | { ok: true; email: string }
  | { ok: false; reason: "not_admin" | "invalid_email" | "not_found" | "cannot_remove_self" | "last_admin" };

// Remove a person, by email, from the caller's company. Their membership in any other company
// is untouched. Because /mcp re-reads membership on every request, they lose access to this
// company on their next call.
export async function removeMember(tenant: TenantEnvelope, email: string): Promise<RemoveMemberResult> {
  if (tenant.role !== "admin") return { ok: false, reason: "not_admin" };
  const targetEmail = normaliseEmail(email);
  if (!looksLikeEmail(targetEmail)) return { ok: false, reason: "invalid_email" };

  const db = await adapter();
  const user = await db.findOne<UserRow>({ model: "user", where: [{ field: "email", value: targetEmail }] });
  // Someone who is not in this company is reported the same way whether or not they exist
  // anywhere else, so the tool cannot be used to find out who has an account.
  const membership = user
    ? await db.findOne<MemberRow>({
        model: "member",
        where: [
          { field: "userId", value: user.id },
          { field: "organizationId", value: tenant.orgId },
        ],
      })
    : null;
  if (!user || !membership) return { ok: false, reason: "not_found" };

  // An admin removing themselves could leave the company with nobody able to manage it.
  if (membership.userId === tenant.userId) return { ok: false, reason: "cannot_remove_self" };
  if (membership.role.split(",").map((r) => r.trim()).includes("admin")) {
    const admins = (
      await db.findMany<MemberRow>({ model: "member", where: [{ field: "organizationId", value: tenant.orgId }] })
    ).filter((m) => m.role.split(",").map((r) => r.trim()).includes("admin"));
    if (admins.length <= 1) return { ok: false, reason: "last_admin" };
  }

  // Both conditions in the delete, so it can only ever remove this company's row.
  await db.delete({
    model: "member",
    where: [
      { field: "id", value: membership.id },
      { field: "organizationId", value: tenant.orgId },
    ],
  });
  return { ok: true, email: targetEmail };
}
