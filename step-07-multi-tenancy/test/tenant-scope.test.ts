import { describe, expect, it } from "vitest";
import { tenantKey, tenantObjectName, type TenantEnvelope } from "../src/tenant-scope";

// These need no database.
describe("tenantKey", () => {
  it("prefixes the key with the company", () => {
    expect(tenantKey("acme", "settings")).toBe("org:acme:settings");
  });

  it("gives two companies different keys for the same name", () => {
    expect(tenantKey("acme", "settings")).not.toBe(tenantKey("beta", "settings"));
  });

  it("keeps a key that has its own parts", () => {
    expect(tenantKey("1VPIXw7Mko095tkWyTBStiNI5aaGTtW2", "cache:orders:page-1")).toBe("org:1VPIXw7Mko095tkWyTBStiNI5aaGTtW2:cache:orders:page-1");
  });

  it.each([
    ["an empty company", "", "settings"],
    ["a company with the separator in it", "acme:user:x", "settings"],
    ["a company with a space", "acme corp", "settings"],
    ["an empty key", "acme", ""],
  ])("refuses %s", (_label, orgId, key) => {
    expect(() => tenantKey(orgId, key)).toThrow();
  });
});

describe("tenantObjectName", () => {
  it("names one user's object inside one company", () => {
    expect(tenantObjectName("acme", "user-1")).toBe("org:acme:user:user-1");
  });

  it("gives the same user in two companies two different objects", () => {
    expect(tenantObjectName("acme", "user-1")).not.toBe(tenantObjectName("beta", "user-1"));
  });

  it.each([
    ["an empty company", "", "user-1"],
    ["an empty user", "acme", ""],
    ["a company that forges a user part", "acme:user:other", "user-1"],
    ["a user with the separator in it", "acme", "user-1:extra"],
  ])("refuses %s", (_label, orgId, userId) => {
    expect(() => tenantObjectName(orgId, userId)).toThrow();
  });
});

describe("TenantEnvelope", () => {
  it("carries the company, user, role and tier", () => {
    const envelope: TenantEnvelope = { orgId: "acme", userId: "user-1", role: "member", tier: "shared" };
    expect(Object.keys(envelope).sort()).toEqual(["orgId", "role", "tier", "userId"]);
  });
});
