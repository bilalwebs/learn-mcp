import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { DEDICATED_BINDINGS, dedicatedConnectionString, sharedConnectionString } from "../src/db/router";

// The tenant router's choices that need no database. The test Worker has the shared
// HYPERDRIVE binding and the HYPERDRIVE_ENTERPRISE binding, both with stand-in local
// connection strings (vitest.config.ts).
describe("the tenant router", () => {
  it("knows the shared database", () => {
    expect(sharedConnectionString()).toMatch(/^postgres/);
  });

  it("lists only bindings named HYPERDRIVE_<NAME> as dedicated databases", () => {
    expect(DEDICATED_BINDINGS.length).toBeGreaterThan(0);
    for (const name of DEDICATED_BINDINGS) expect(name).toMatch(/^HYPERDRIVE_[A-Z0-9_]+$/);
  });

  it("gives a shared-tier company no database of its own", () => {
    expect(() => dedicatedConnectionString({ tier: "shared", databaseBinding: null })).toThrow(/only an enterprise company/);
  });

  it.each([
    ["no binding", null],
    ["the shared binding", "HYPERDRIVE"],
    ["a binding that is not on the allow-list", "HYPERDRIVE_SOMEONE_ELSE"],
    ["a name that is not a binding at all", "DB"],
  ])("refuses an enterprise company with %s", (_label, databaseBinding) => {
    expect(() => dedicatedConnectionString({ tier: "enterprise", databaseBinding })).toThrow(/allow-list/);
  });

  it("resolves an allow-listed enterprise binding that is configured", () => {
    expect(dedicatedConnectionString({ tier: "enterprise", databaseBinding: "HYPERDRIVE_ENTERPRISE" })).toMatch(/^postgres/);
  });

  it("fails closed when an allow-listed dedicated binding is missing, instead of using the shared database", () => {
    const bindings = env as unknown as Record<string, unknown>;
    const saved = bindings.HYPERDRIVE_ENTERPRISE;
    bindings.HYPERDRIVE_ENTERPRISE = undefined;
    try {
      expect(() => dedicatedConnectionString({ tier: "enterprise", databaseBinding: "HYPERDRIVE_ENTERPRISE" })).toThrow(/is not configured/);
    } finally {
      bindings.HYPERDRIVE_ENTERPRISE = saved;
    }
  });
});
