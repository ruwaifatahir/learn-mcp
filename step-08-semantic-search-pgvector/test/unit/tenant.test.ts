import { applyD1Migrations, type D1Migration } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { resolveTenant, tenantKey, tenantObjectName, type TenantContext, type TenantEnvelope } from "../../src/tenant";

// The tenant module on its own: resolveTenant against the member table, and
// the helpers later steps use for KV keys, Durable Object names and envelopes.

const ctx: TenantContext = { orgId: "orgA", userId: "user1", role: "member", tier: "shared", database: null, requestId: "req1" };

beforeAll(async () => {
  await applyD1Migrations(env.DB, (env as unknown as { TEST_MIGRATIONS: D1Migration[] }).TEST_MIGRATIONS);
  const now = new Date().toISOString();
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES ('u-unit', 'Unit', 'unit@example.com', 0, ?, ?)`).bind(now, now),
    env.DB.prepare(`INSERT INTO organization (id, name, slug, createdAt) VALUES ('org-unit', 'Unit Co', 'unit-co', ?)`).bind(now),
    env.DB.prepare(`INSERT INTO organization (id, name, slug, createdAt) VALUES ('org-other', 'Other Co', 'other-co', ?)`).bind(now),
    env.DB.prepare(`INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES ('m-unit', 'org-unit', 'u-unit', 'admin', ?)`).bind(now),
  ]);
});

describe("resolveTenant", () => {
  it("resolves company, user, current role, tier and request from the claims", async () => {
    expect(await resolveTenant(env.DB, { sub: "u-unit", org: "org-unit" }, "req-9")).toEqual({
      orgId: "org-unit", userId: "u-unit", role: "admin", tier: "shared", database: null, requestId: "req-9",
    });
  });

  it("reads the role again each time", async () => {
    await env.DB.prepare(`UPDATE member SET role = 'member' WHERE id = 'm-unit'`).run();
    expect(await resolveTenant(env.DB, { sub: "u-unit", org: "org-unit" }, "r")).toMatchObject({ role: "member" });
    // A role the server doesn't know gets a member's rights, never more.
    await env.DB.prepare(`UPDATE member SET role = 'owner' WHERE id = 'm-unit'`).run();
    expect(await resolveTenant(env.DB, { sub: "u-unit", org: "org-unit" }, "r")).toMatchObject({ role: "member" });
    await env.DB.prepare(`UPDATE member SET role = 'admin' WHERE id = 'm-unit'`).run();
  });

  it.each([
    ["a company the user isn't in", { sub: "u-unit", org: "org-other" }],
    ["a company that doesn't exist", { sub: "u-unit", org: "nope" }],
    ["no company claim", { sub: "u-unit" }],
    ["a company claim that isn't a string", { sub: "u-unit", org: ["org-unit"] }],
    ["no user", { org: "org-unit" }],
  ])("refuses %s", async (_label, claims) => {
    expect(await resolveTenant(env.DB, claims, "r")).toHaveProperty("refused");
  });
});

describe("tenantKey", () => {
  it("starts every key with the company", () => {
    expect(tenantKey(ctx, "settings")).toBe("org:orgA:settings");
    expect(tenantKey(ctx, "cache", "report")).toBe("org:orgA:cache:report");
  });

  it("gives two companies different keys for the same name", () => {
    expect(tenantKey({ ...ctx, orgId: "orgB" }, "settings")).not.toBe(tenantKey(ctx, "settings"));
  });

  it.each([
    ["no parts", []],
    ["an empty part", [""]],
    ["a part posing as another company", ["x:org:orgB"]],
  ])("refuses %s", (_label, parts) => {
    expect(() => tenantKey(ctx, ...parts)).toThrow("tenantKey");
  });
});

describe("tenantObjectName", () => {
  it("names the object by company and user", () => {
    expect(tenantObjectName(ctx)).toBe("org:orgA:user:user1");
    expect(tenantObjectName({ ...ctx, userId: "user2" })).not.toBe(tenantObjectName(ctx));
  });
});

describe("TenantEnvelope", () => {
  it("carries company, user and request, and no role to trust later", () => {
    const envelope: TenantEnvelope = { orgId: ctx.orgId, userId: ctx.userId, requestId: ctx.requestId };
    expect(Object.keys(envelope).sort()).toEqual(["orgId", "requestId", "userId"]);
    // @ts-expect-error: a role is not part of the envelope; handlers read it again.
    const withRole: TenantEnvelope = { ...envelope, role: "admin" };
    expect(withRole).toBeDefined();
  });
});
