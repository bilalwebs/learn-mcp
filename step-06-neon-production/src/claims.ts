// The access-token claim that carries the company (organization ID) the user chose
// when they connected. auth.ts writes it into every access token; identity.ts reads
// it on every /mcp request. Kept in its own file so auth.ts and identity.ts can both
// import it without importing each other.
//
// A namespaced name, as Better Auth's docs ask for custom claims, so it can't clash
// with a registered JWT claim.
export const ORG_CLAIM = "urn:learn-mcp:org_id";
