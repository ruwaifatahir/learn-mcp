import type { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { createAuth } from "./auth";
import { forTenant } from "./db";
import { guard } from "./guard";
import { tenantKey, type TenantContext } from "./tenant";

/**
 * The company tools: its members (list, add, remove), which companies the
 * user is in, and the company's settings (README instruction 5). The member
 * tools and list_my_companies read Better Auth's tables in D1; the settings
 * live in Neon, cached in Workers KV. Like every tool, they take
 * the company and user only from `tenant` (src/tenant.ts), never from their
 * arguments, and their input schemas are strict, so an argument naming a
 * company or user is refused rather than ignored.
 */

/** A company's settings, the same shape in Neon, the KV cache and the result. */
const Settings = z.object({
  currency: z.enum(["PKR", "USD", "EUR", "GBP", "AED", "SAR"]).describe("The currency the company's amounts are in."),
  fiscalYearStart: z.int().min(1).max(12).describe("The month the fiscal year starts: 1 is January, 7 is July."),
  salesThreshold: z.number().min(0).max(10_000_000).describe("The order total, in the company's currency, counted as a large sale."),
});
type Settings = z.infer<typeof Settings>;

/** What a company with no saved settings uses. Pakistan's fiscal year starts in July. */
const DEFAULT_SETTINGS: Settings = { currency: "PKR", fiscalYearStart: 7, salesThreshold: 100_000 };

// One hour in the cache at most. An update deletes the entry at once, but KV
// is eventually consistent: another Cloudflare location can still serve the
// old value for up to about a minute, which is fine for settings.
const CACHE_SECONDS = 3600;

const SELECT_SETTINGS = `SELECT currency, fiscal_year_start AS "fiscalYearStart", sales_threshold::float8 AS "salesThreshold"
  FROM company_settings WHERE org_id = $1`;

const FORBIDDEN = (what: string) =>
  `Forbidden (403): only company admins can ${what}, and you are a member. Ask an admin of your company.`;

export function registerCompanyTools(server: McpServer, tenant: TenantContext): void {
  server.registerTool(
    "list_company_members",
    {
      title: "List company members",
      description:
        "Lists the people in the signed-in user's company: each person's name, email, role (admin or member) and when they joined. " +
        "Only company admins may use it; for anyone else it returns an error saying so. " +
        "Use it when an admin asks who is in their company or team.",
      inputSchema: z.strictObject({}),
      outputSchema: z.object({
        members: z.array(
          z.object({
            name: z.string(),
            email: z.string(),
            role: z.string().describe("admin or member"),
            joinedAt: z.string().describe("When they joined the company, ISO 8601."),
          }),
        ),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      // The role was read from the member table for this request (src/tenant.ts),
      // so this check is made on every call. Hiding the tool from members
      // wouldn't be enough: anyone who knows its name can still call it.
      if (tenant.role !== "admin") {
        const text =
          "Forbidden (403): only company admins can list the company's members, and you are a member. " +
          "Ask an admin of your company if you need this list.";
        return { isError: true, content: [{ type: "text", text }] };
      }
      return guard(
        tenant,
        "list_company_members",
        "The company directory could not be reached just now. Nothing was changed. Try list_company_members again in a moment.",
        async () => {
          // Only the caller's own company, from the verified token: never from input.
          // The members live in the auth database (D1), read through the
          // Worker's env like index.ts does. Business data lives in Neon (src/db.ts).
          const { results: members } = await env.DB.prepare(
            `SELECT u.name, u.email, m.role, m.createdAt AS joinedAt
             FROM member m JOIN "user" u ON u.id = m.userId
             WHERE m.organizationId = ? ORDER BY m.createdAt`,
          )
            .bind(tenant.orgId)
            .all<{ name: string; email: string; role: string; joinedAt: string }>();
          const lines = members.map((m) => `- ${m.name} <${m.email}>, ${m.role}, joined ${m.joinedAt}`);
          const text = `${members.length} member(s) in your company:\n${lines.join("\n")}`;
          return { content: [{ type: "text", text }], structuredContent: { members } };
        },
      );
    },
  );

  server.registerTool(
    "add_company_member",
    {
      title: "Add a company member",
      description:
        "Adds a person who already has a Stockroom account to the signed-in user's company, by their email, as a member (default) or an admin. " +
        "Only company admins may use it; for anyone else it returns an error saying so. " +
        "No email is sent: tell the person to reconnect Stockroom and choose this company on the company page. " +
        "If nobody has an account with that email, it says so; ask them to sign up first, then try again.",
      // Strict: an argument it doesn't know (a company or user ID) is refused, not ignored.
      inputSchema: z.strictObject({
        email: z.email().max(254).describe("The email the person signed up to Stockroom with."),
        role: z.enum(["member", "admin"]).default("member").describe("member (default) or admin."),
      }),
      outputSchema: z.object({
        email: z.string(),
        role: z.string().describe("Their role in your company now: admin or member."),
        added: z.boolean().describe("false if they were already in your company; then nothing changed."),
      }),
      // Writes, changes nothing that exists, and a repeat call adds no one twice.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ email, role }) => {
      // Re-checked on every call, like list_company_members.
      if (tenant.role !== "admin") {
        const text = "Forbidden (403): only company admins can add members, and you are a member. Ask an admin of your company to add them.";
        return { isError: true, content: [{ type: "text", text }] };
      }
      return guard(tenant, "add_company_member", "The person could not be added just now. Nothing was changed. Try add_company_member again in a moment.", async () => {
        // Emails aren't verified (no email is sent), so this only finds the
        // account that signed up with this address. The admin should check
        // with the person that it is theirs. Their name isn't returned, so a
        // guessed email tells the admin no more than that an account exists.
        const user = await env.DB.prepare(`SELECT id FROM "user" WHERE lower(email) = lower(?)`).bind(email).first<{ id: string }>();
        if (!user) {
          const text = `No Stockroom account uses ${email}. Ask them to sign up first (connecting Stockroom in Claude or ChatGPT creates one), then try again.`;
          return { isError: true, content: [{ type: "text", text }] };
        }
        const existing = await env.DB.prepare(`SELECT role FROM member WHERE organizationId = ? AND userId = ?`)
          .bind(tenant.orgId, user.id)
          .first<{ role: string }>();
        if (existing) {
          const text = `${email} is already in your company, as ${existing.role}. Nothing was changed.`;
          return { content: [{ type: "text", text }], structuredContent: { email, role: existing.role, added: false } };
        }
        // Always the caller's company, from the verified token. addMember is
        // server-only in Better Auth (no URL reaches it), and it enforces the
        // membership limit and refuses a duplicate.
        await createAuth(env).api.addMember({ body: { userId: user.id, organizationId: tenant.orgId, role } });
        // An audit line: who added whom, where. IDs only, no email.
        console.log(JSON.stringify({ event: "member_added", orgId: tenant.orgId, userId: tenant.userId, requestId: tenant.requestId, addedUserId: user.id, role }));
        const text = `Added ${email} to your company as ${role}. They should reconnect Stockroom and choose your company on the company page.`;
        return { content: [{ type: "text", text }], structuredContent: { email, role, added: true } };
      });
    },
  );

  server.registerTool(
    "remove_company_member",
    {
      title: "Remove a company member",
      description:
        "Removes a person from the signed-in user's company, by the email they signed up with. They lose access to the company's data " +
        "on their very next call. Their Stockroom account and any other companies they belong to are not touched. " +
        "Only company admins may use it, and an admin can't remove themselves. Confirm the email with the user before calling.",
      inputSchema: z.strictObject({
        email: z.email().max(254).describe("The email of the person to remove, as list_company_members shows it."),
      }),
      outputSchema: z.object({ email: z.string(), removed: z.boolean().describe("false if they weren't in your company; then nothing changed.") }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ email }) => {
      if (tenant.role !== "admin") return { isError: true, content: [{ type: "text", text: FORBIDDEN("remove members") }] };
      return guard(tenant, "remove_company_member", "The person could not be removed just now. Nothing was changed. Try again in a moment.", async () => {
        // Only someone in the caller's company can be found: the join is on
        // the company from the token.
        const target = await env.DB.prepare(
          `SELECT m.userId, m.role FROM member m JOIN "user" u ON u.id = m.userId
           WHERE m.organizationId = ? AND lower(u.email) = lower(?)`,
        )
          .bind(tenant.orgId, email)
          .first<{ userId: string; role: string }>();
        // The same answer whether the account doesn't exist or is in another
        // company, so this tool can't be used to learn who has an account.
        if (!target) {
          const text = `${email} isn't a member of your company. Nothing was changed.`;
          return { content: [{ type: "text", text }], structuredContent: { email, removed: false } };
        }
        if (target.userId === tenant.userId) {
          const text = "You can't remove yourself. Ask another admin of your company to do it.";
          return { isError: true, content: [{ type: "text", text }] };
        }
        // Through Better Auth's database adapter: its removeMember endpoint
        // needs a signed-in browser session, which a connector never has.
        const auth = await createAuth(env).$context;
        await auth.adapter.delete({
          model: "member",
          where: [
            { field: "organizationId", value: tenant.orgId },
            { field: "userId", value: target.userId },
          ],
        });
        // An audit line: who removed whom, where. IDs only, no email.
        console.log(
          JSON.stringify({ event: "member_removed", orgId: tenant.orgId, userId: tenant.userId, requestId: tenant.requestId, removedUserId: target.userId }),
        );
        const text = `Removed ${email} from your company. Their next call with this company is refused.`;
        return { content: [{ type: "text", text }], structuredContent: { email, removed: true } };
      });
    },
  );

  server.registerTool(
    "list_my_companies",
    {
      title: "List my companies",
      description:
        "Lists the companies the signed-in user belongs to, their role in each, and which one this connection is working in. " +
        "A connection works in one company only, chosen when the user connected. To work in another company, the user must " +
        "disconnect and reconnect Stockroom, then choose that company on the company page; no tool can switch it.",
      inputSchema: z.strictObject({}),
      outputSchema: z.object({
        companies: z.array(z.object({ name: z.string(), role: z.string(), current: z.boolean() })),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () =>
      guard(tenant, "list_my_companies", "Your companies could not be listed just now. Try list_my_companies again in a moment.", async () => {
        // Only the caller's own memberships, from the verified token's user.
        const { results } = await env.DB.prepare(
          `SELECT o.id, o.name, m.role FROM member m JOIN organization o ON o.id = m.organizationId
           WHERE m.userId = ? ORDER BY o.name`,
        )
          .bind(tenant.userId)
          .all<{ id: string; name: string; role: string }>();
        // Company IDs stay on the server: the model gets names only.
        const companies = results.map((c) => ({ name: c.name, role: c.role, current: c.id === tenant.orgId }));
        const lines = companies.map((c) => `- ${c.name} (${c.role})${c.current ? ", this connection" : ""}`);
        const text =
          `You belong to ${companies.length} company(ies):\n${lines.join("\n")}` +
          (companies.length > 1 ? "\nTo work in another one, disconnect and reconnect Stockroom, then choose it on the company page." : "");
        return { content: [{ type: "text", text }], structuredContent: { companies } };
      }),
  );

  server.registerTool(
    "get_company_settings",
    {
      title: "Get company settings",
      description:
        "Gets the signed-in user's company settings: the currency its amounts are in, the month its fiscal year starts, " +
        "and the order total it counts as a large sale. Any member may read them. Use them to format amounts and to answer " +
        "questions about the fiscal year or large sales.",
      inputSchema: z.strictObject({}),
      outputSchema: Settings,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () =>
      guard(tenant, "get_company_settings", "The settings could not be read just now. Try get_company_settings again in a moment.", async () => {
        const settings = await readSettings(tenant);
        return { content: [{ type: "text", text: settingsText(settings) }], structuredContent: settings };
      }),
  );

  server.registerTool(
    "update_company_settings",
    {
      title: "Update company settings",
      description:
        "Changes one or more of the signed-in user's company settings: currency, fiscal year start month, or the large-sale threshold. " +
        "Leave out any setting that should stay the same. Only company admins may use it; for anyone else it returns an error saying so. " +
        "Changing the currency relabels amounts; it does not convert them.",
      inputSchema: z
        .strictObject({
          currency: Settings.shape.currency.optional(),
          fiscalYearStart: Settings.shape.fiscalYearStart.optional(),
          salesThreshold: Settings.shape.salesThreshold.optional(),
        })
        .refine((input) => Object.values(input).some((value) => value !== undefined), "Give at least one setting to change."),
      outputSchema: Settings,
      // Overwrites the old values, and the same call twice leaves the same settings.
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ currency, fiscalYearStart, salesThreshold }) => {
      // The role was read from the member table for this request (src/tenant.ts).
      if (tenant.role !== "admin") return { isError: true, content: [{ type: "text", text: FORBIDDEN("change the company settings") }] };
      return guard(tenant, "update_company_settings", "The settings could not be saved just now. Nothing was changed. Try again in a moment.", async () => {
        // One statement: a company with no row gets the defaults for anything
        // not given; one with a row keeps its old value for anything not given.
        const settings = await forTenant(
          tenant,
          async (client) => {
            const { rows } = await client.query<Settings>(
              `INSERT INTO company_settings AS s (org_id, currency, fiscal_year_start, sales_threshold, updated_by)
               VALUES ($1, coalesce($2, $5), coalesce($3, $6::smallint), coalesce($4, $7::numeric), $8)
               ON CONFLICT (org_id) DO UPDATE SET
                 currency = coalesce($2, s.currency),
                 fiscal_year_start = coalesce($3, s.fiscal_year_start),
                 sales_threshold = coalesce($4, s.sales_threshold),
                 updated_by = $8, updated_at = now()
               RETURNING currency, fiscal_year_start AS "fiscalYearStart", sales_threshold::float8 AS "salesThreshold"`,
              [
                tenant.orgId,
                currency ?? null,
                fiscalYearStart ?? null,
                salesThreshold ?? null,
                DEFAULT_SETTINGS.currency,
                DEFAULT_SETTINGS.fiscalYearStart,
                DEFAULT_SETTINGS.salesThreshold,
                tenant.userId,
              ],
            );
            return rows[0]!;
          },
          { readOnly: false },
        );
        // Neon first, then the cache: if this delete failed, the next read
        // would only be stale until the entry expires, never wrong for good.
        await env.CACHE.delete(tenantKey(tenant, "settings"));
        console.log(JSON.stringify({ event: "settings_updated", orgId: tenant.orgId, userId: tenant.userId, requestId: tenant.requestId }));
        return { content: [{ type: "text", text: `Saved. ${settingsText(settings)}` }], structuredContent: settings };
      });
    },
  );
}

/** The company's settings: from the KV cache, or from Neon (then cached). */
async function readSettings(tenant: TenantContext): Promise<Settings> {
  const key = tenantKey(tenant, "settings");
  // Parsed, not trusted: a cache entry that doesn't fit the shape is ignored.
  const cached = Settings.safeParse(await env.CACHE.get(key, "json"));
  if (cached.success) return cached.data;
  const row = await forTenant(tenant, async (client) => (await client.query<Settings>(SELECT_SETTINGS, [tenant.orgId])).rows[0]);
  const settings = row ?? DEFAULT_SETTINGS;
  await env.CACHE.put(key, JSON.stringify(settings), { expirationTtl: CACHE_SECONDS });
  return settings;
}

/** The settings in one sentence, for the text the model reads. */
function settingsText(settings: Settings): string {
  const month = new Date(Date.UTC(2000, settings.fiscalYearStart - 1, 1)).toLocaleString("en", { month: "long", timeZone: "UTC" });
  return `Currency: ${settings.currency}. Fiscal year starts in ${month}. Large sale: ${settings.salesThreshold} ${settings.currency} or more.`;
}
