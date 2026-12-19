import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { ORG_CLAIM } from "../src/claims";
import { b64url, BASE, Browser, claimsOf, REDIRECT, RESOURCE, signedQuery } from "./tenancy/http";
import { addMembership, exchangeCode, registerOAuthClient, signUp, type SignedUpPerson } from "./tenancy/sessions";

// The company picker (/select-company), driven the way its own script (SELECT_COMPANY_SCRIPT in
// src/pages.ts) drives it in a browser: the same requests, with the same bodies, following the
// same responses. A person in two companies that are both named "Personal company" (their own,
// and the inviter's they joined) connects an AI app, clicks one, and must get to consent and a
// token for that company, with the picker shown once and never again in a loop.
//
// Other tests choose a company with set-active and then call /oauth2/continue themselves, which
// hides what the page does with set-active's own reply. This one copies the page's steps; keep
// pickLikeThePage in step with SELECT_COMPANY_SCRIPT.

type Json = { redirect?: boolean; url?: string; message?: string };

async function postJson(browser: Browser, path: string, body: Record<string, unknown>): Promise<Json> {
  const res = await browser.send(`/api/auth${path}`, { method: "POST", json: body });
  const data = (await res.json().catch(() => ({}))) as Json;
  if (!res.ok) throw new Error(`${path} answered ${res.status}: ${data.message ?? ""}`);
  return data;
}

// One click on a company button, as SELECT_COMPANY_SCRIPT handles it: where the browser goes next.
async function pickLikeThePage(browser: Browser, pageUrl: string, organizationId: string): Promise<string | undefined> {
  const oauth_query = signedQuery(pageUrl);
  // The choice itself: set-active, without the OAuth query (see SELECT_COMPANY_SCRIPT).
  await postJson(browser, "/organization/set-active", { organizationId });
  // Then the flow resumes, with the OAuth query.
  const data = await postJson(browser, "/oauth2/continue", { postLogin: true, oauth_query });
  return data.redirect && typeof data.url === "string" ? data.url : undefined;
}

describe("the company picker, as its page drives it", () => {
  let A: SignedUpPerson;
  let C: SignedUpPerson;
  let clientId = "";

  beforeAll(async () => {
    A = await signUp("picker-a");
    C = await signUp("picker-c");
    // C joined A's company: C now has two companies, both named "Personal company".
    await addMembership(C.userId, A.personalOrgId, "member");
    clientId = await registerOAuthClient("Picker app");
  });

  it("sets up the case that was reported: two companies with the same name", async () => {
    const names = (await env.DB.prepare("select o.name from member m join organization o on o.id = m.organizationId where m.userId = ?").bind(C.userId).all<{ name: string }>()).results;
    expect(names.map((n) => n.name)).toEqual(["Personal company", "Personal company"]);
  });

  async function connectChoosing(orgId: string) {
    const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
    const challenge = b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
    const query = new URLSearchParams({
      response_type: "code", client_id: clientId, redirect_uri: REDIRECT, scope: "openid offline_access",
      state: "s1", code_challenge: challenge, code_challenge_method: "S256", resource: RESOURCE,
    });
    let next = (await C.browser.send(`/api/auth/oauth2/authorize?${query}`, { headers: { accept: "text/html" } })).headers.get("location") ?? undefined;
    const pages: string[] = [];
    for (let i = 0; i < 6 && next && !next.startsWith(REDIRECT); i++) {
      const path = new URL(next, BASE).pathname;
      pages.push(path);
      if (path === "/select-company") next = await pickLikeThePage(C.browser, next, orgId);
      else if (path === "/consent") next = (await postJson(C.browser, "/oauth2/consent", { accept: true, oauth_query: signedQuery(next) })).url;
      else throw new Error(`unexpected page ${path}`);
    }
    const code = next?.startsWith(REDIRECT) ? new URL(next).searchParams.get("code") : null;
    return { pages, code, verifier };
  }

  it("explains the old loop: set-active WITH the OAuth query sends the browser back to the picker", async () => {
    // set-active re-sets the session cookie, so Better Auth's OAuth plugin resumes the flow in
    // the same request (its after-hook), but as a fresh authorize, not a post-login
    // continuation. postLogin.shouldRedirect then sees a person in several companies who is not
    // continuing, and sends them to the picker again. The old page followed that reply, so a
    // click reloaded the same page and looked like nothing happened.
    const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
    const challenge = b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
    const query = new URLSearchParams({
      response_type: "code", client_id: clientId, redirect_uri: REDIRECT, scope: "openid offline_access",
      state: "s1", code_challenge: challenge, code_challenge_method: "S256", resource: RESOURCE,
    });
    const pickerUrl = (await C.browser.send(`/api/auth/oauth2/authorize?${query}`, { headers: { accept: "text/html" } })).headers.get("location")!;
    expect(new URL(pickerUrl, BASE).pathname).toBe("/select-company");
    const reply = await postJson(C.browser, "/organization/set-active", { organizationId: A.personalOrgId, oauth_query: signedQuery(pickerUrl) });
    expect(reply.redirect).toBe(true);
    expect(new URL(reply.url!, BASE).pathname).toBe("/select-company");
  });

  it("serves a page whose script sends set-active without the OAuth query, then continues with it", async () => {
    const html = await (await new Browser().send("/select-company", { headers: { accept: "text/html" } })).text();
    const script = html.slice(html.indexOf("<script"), html.indexOf("</script>"));
    expect(script).toContain('fetch("/api/auth/organization/set-active"');
    expect(script).toContain("body: JSON.stringify({ organizationId })");
    expect(script).not.toMatch(/post\("\/organization\/set-active"/);
    expect(script).toContain('post("/oauth2/continue", { postLogin: true })');
  });

  it("gives the page what it needs to tell two 'Personal company' entries apart", async () => {
    type Members = { members: { userId: string; role: string; user?: { email?: string } }[] };
    const membersOf = async (orgId: string) =>
      (await (await C.browser.send(`/api/auth/organization/list-members?organizationId=${encodeURIComponent(orgId)}`)).json()) as Members;
    const inviters = await membersOf(A.personalOrgId);
    const own = await membersOf(C.personalOrgId);
    // The inviter's company: A is its admin, C a member.
    expect(inviters.members.find((m) => m.role.includes("admin"))?.user?.email).toBe(A.email);
    expect(inviters.members.find((m) => m.userId === C.userId)?.role).toBe("member");
    // C's own company: C is its admin.
    expect(own.members.find((m) => m.userId === C.userId)?.role).toBe("admin");
    // And a company C doesn't belong to can't be listed.
    const B = await signUp("picker-b");
    expect((await C.browser.send(`/api/auth/organization/list-members?organizationId=${encodeURIComponent(B.personalOrgId)}`)).status).toBe(403);
  });

  for (const which of ["the inviter's company", "their own Personal company"] as const) {
    it(`completes the flow when the person picks ${which}`, async () => {
      const orgId = which === "the inviter's company" ? A.personalOrgId : C.personalOrgId;
      const { pages, code, verifier } = await connectChoosing(orgId);
      expect(pages.filter((p) => p === "/select-company"), `pages: ${pages.join(" -> ")}`).toHaveLength(1);
      expect(code, `the flow stopped after ${pages.join(" -> ")}`).toBeTruthy();
      expect(claimsOf(await exchangeCode(clientId, code!, verifier))[ORG_CLAIM]).toBe(orgId);
    });
  }
});
