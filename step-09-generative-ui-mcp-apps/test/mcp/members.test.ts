import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { mcpClient, signIn, signUp, textOf } from "../setup/mcp";

// add_company_member: an admin adds someone who already has an account to
// their own company. Members are refused, the company always comes from the
// token, and invitations (which would trust an unverified email) are off.

async function companyUser(name: string) {
  const user = await signUp(name);
  return { ...user, ...mcpClient((request) => exports.default.fetch(request), user.token) };
}

const membersOf = async (orgId: string) =>
  (await env.DB.prepare(`SELECT userId, role FROM member WHERE organizationId = ?`).bind(orgId).all<{ userId: string; role: string }>()).results;

describe("add_company_member", () => {
  it("lets an admin add an existing user, who then picks the company when they reconnect", async () => {
    const admin = await companyUser("Amir");
    const person = await signUp("Bilal");

    const result = await admin.call("add_company_member", { email: person.email });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual({ email: person.email, role: "member", added: true });
    expect(await membersOf(admin.orgId)).toContainEqual({ userId: person.userId, role: "member" });
    // The person's name isn't handed back: an email is all the admin learns about.
    expect(textOf(result)).not.toContain("Bilal");

    // Two companies now: connecting asks, and the new one works, as a member.
    const there = await signIn(person.email, admin.orgId);
    expect(there.askedForCompany).toBe(true);
    expect(there.orgId).toBe(admin.orgId);
    const client = mcpClient((request) => exports.default.fetch(request), there.token);
    expect((await client.call("describe_schema", {})).isError).toBeFalsy();
    expect((await client.call("list_company_members", {})).isError).toBe(true);
    expect((await client.call("add_company_member", { email: admin.email })).isError).toBe(true);
  });

  it("adds an admin when asked, and matches the email in any case", async () => {
    const admin = await companyUser("Cara");
    const person = await signUp("Dawood");
    const result = await admin.call("add_company_member", { email: person.email.toUpperCase(), role: "admin" });
    expect(result.structuredContent).toMatchObject({ role: "admin", added: true });
    const there = await signIn(person.email, admin.orgId);
    const client = mcpClient((request) => exports.default.fetch(request), there.token);
    expect((await client.call("list_company_members", {})).isError).toBeFalsy();
  });

  it("refuses a member, and adds no one", async () => {
    const admin = await companyUser("Esha");
    const member = await signUp("Faraz");
    const outsider = await signUp("Gul");
    await admin.call("add_company_member", { email: member.email });
    const asMember = mcpClient((request) => exports.default.fetch(request), (await signIn(member.email, admin.orgId)).token);

    const refused = await asMember.call("add_company_member", { email: outsider.email });
    expect(refused.isError).toBe(true);
    expect(textOf(refused)).toContain("Forbidden (403)");
    expect((await membersOf(admin.orgId)).map((m) => m.userId)).not.toContain(outsider.userId);
  });

  it("says so when no account uses the email, and adds no one", async () => {
    const admin = await companyUser("Hina");
    const before = await membersOf(admin.orgId);
    const result = await admin.call("add_company_member", { email: `nobody-${crypto.randomUUID()}@example.com` });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("sign up first");
    expect(await membersOf(admin.orgId)).toEqual(before);
  });

  it("changes nothing when the person is already in the company", async () => {
    const admin = await companyUser("Imran");
    const person = await signUp("Javeria");
    await admin.call("add_company_member", { email: person.email, role: "admin" });
    const again = await admin.call("add_company_member", { email: person.email });
    expect(again.isError).toBeFalsy();
    expect(again.structuredContent).toEqual({ email: person.email, role: "admin", added: false });
    expect((await membersOf(admin.orgId)).filter((m) => m.userId === person.userId)).toEqual([{ userId: person.userId, role: "admin" }]);
  });

  it("only ever adds to the caller's own company: a company named in the arguments is refused", async () => {
    const admin = await companyUser("Kamran");
    const other = await companyUser("Laila");
    const person = await signUp("Moin");
    for (const extra of [{ org_id: other.orgId }, { organizationId: other.orgId }, { userId: person.userId }]) {
      const result = await admin.call("add_company_member", { email: person.email, ...extra });
      expect(result.isError, JSON.stringify(extra)).toBe(true);
    }
    expect((await membersOf(other.orgId)).map((m) => m.userId)).toEqual([other.userId]);
    expect((await membersOf(admin.orgId)).map((m) => m.userId)).toEqual([admin.userId]);
  });

  it("rejects an input that isn't an email or a known role", async () => {
    const admin = await companyUser("Nadia");
    expect((await admin.call("add_company_member", { email: "not-an-email" })).isError).toBe(true);
    expect((await admin.call("add_company_member", { email: admin.email, role: "owner" })).isError).toBe(true);
  });
});

describe("invitations", () => {
  it("are switched off, because an unverified email could accept in someone else's place", async () => {
    for (const path of ["/api/auth/organization/invite-member", "/api/auth/organization/accept-invitation"]) {
      const response = await exports.default.fetch(
        new Request("http://localhost:8787" + path, {
          method: "POST",
          headers: { Origin: "http://localhost:8787", "Content-Type": "application/json" },
          body: JSON.stringify({ email: "x@example.com", role: "member", invitationId: "x" }),
        }),
      );
      // 404, not 401: the route is gone, signed in or not.
      expect(response.status, path).toBe(404);
    }
  });
});
