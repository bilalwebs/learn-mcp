import { describe, expect, it } from "vitest";
import { describeDbError, forTenant } from "../src/db/tenant";

// These need no database.
describe("forTenant", () => {
  it.each([
    ["an empty company", ""],
    ["no company", undefined],
  ])("refuses to run with %s, before it touches the database", async (_label, orgId) => {
    let ran = false;
    await expect(
      forTenant({ orgId: orgId as string }, async () => {
        ran = true;
      }),
    ).rejects.toThrow(/company id/);
    expect(ran).toBe(false);
  });
});

describe("what is logged about a failed database call (lesson 19.10: no rows in logs)", () => {
  it("keeps the kind, the code and the short message", () => {
    const err = Object.assign(new Error("duplicate key value violates unique constraint \"customers_pkey\""), { code: "23505" });
    expect(describeDbError(err)).toBe('Error (SQLSTATE 23505): duplicate key value violates unique constraint "customers_pkey"');
  });
  it("leaves out the detail, which holds the values of the row", () => {
    const err = Object.assign(new Error("duplicate key value violates unique constraint"), {
      code: "23505",
      detail: "Key (org_id, customer_id)=(acme-corp, 7) already exists.",
      where: "COPY customers, line 3: acme-corp,7,Secret Customer",
    });
    const logged = describeDbError(err);
    expect(logged).not.toContain("acme-corp");
    expect(logged).not.toContain("Secret Customer");
  });
  it("copes with something that is not an error", () => {
    expect(describeDbError("boom")).toBe("unknown error");
  });
});
