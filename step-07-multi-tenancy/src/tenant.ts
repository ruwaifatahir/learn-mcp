/**
 * The tenant module: the one place that decides which company, user, role and
 * tier a request is for (book lessons 18.10 and 19.9), plus the helpers every
 * later step uses to put the company into names and messages.
 *
 * - The company and user come only from the verified access token: `org` is
 *   the company the user picked when they connected (src/auth.ts), and it
 *   stays the same for the token's whole life, refreshes included.
 * - Membership and role are read from the member table on every request, so
 *   a removed member or a demoted admin loses access on their next call,
 *   even with a token that is still valid.
 * - Membership decides which company's data a call may touch; the role
 *   decides what the call may do there.
 *
 * No tool, resource or prompt ever takes a company or user ID as input.
 */

import { findTenantDatabase } from "./db";

/** Who this request is for, resolved once per request. */
export interface TenantContext {
  orgId: string;
  userId: string;
  role: "admin" | "member";
  /**
   * "shared" tables with row-level security, or a dedicated "enterprise"
   * database (TENANCY.md). Only the tenant router in src/db.ts reads this and
   * `database`; tools never do.
   */
  tier: "shared" | "enterprise";
  /** The enterprise company's Hyperdrive binding, such as HYPERDRIVE_RETAILER; null when shared. */
  database: string | null;
  /** Ties this request's log lines, and any background work it starts, together. */
  requestId: string;
}

/**
 * The company, user and request carried by every later queue message,
 * Workflow run, task and event. Whoever handles it re-checks the user's
 * membership and role before acting, because by then they may have been
 * removed. It has no role on purpose, so nobody can trust an old one.
 */
export interface TenantEnvelope {
  orgId: string;
  userId: string;
  requestId: string;
}

/**
 * Resolves the tenant context from the verified token's claims, or returns
 * the reason to refuse (shown to the person, so no internal details).
 */
export async function resolveTenant(
  db: D1Database,
  claims: { sub?: unknown; org?: unknown },
  requestId: string,
): Promise<TenantContext | { refused: string }> {
  const userId = typeof claims.sub === "string" ? claims.sub : "";
  const orgId = typeof claims.org === "string" ? claims.org : "";
  if (!userId || !orgId) return { refused: "This token names no company. Reconnect to choose one." };

  // Still a member, and in what role, right now.
  const member = await db
    .prepare(`SELECT role FROM member WHERE userId = ? AND organizationId = ?`)
    .bind(userId, orgId)
    .first<{ role: string }>();
  if (!member) return { refused: "You are no longer a member of this company. Reconnect to sign in again." };

  // Where the company's data lives: the shared database's tenants table.
  const { tier, database } = await findTenantDatabase(orgId);

  return {
    orgId,
    userId,
    // Anything but "admin" gets a member's rights: an unknown role never gets more.
    role: member.role === "admin" ? "admin" : "member",
    tier,
    database,
    requestId,
  };
}

/**
 * A Workers KV key for the caller's company: `org:<orgId>:<part>:...`. Every
 * KV key is built here, so two companies can never share an entry. A part
 * can't be empty or contain ":", so it can't pose as another company's prefix.
 */
export function tenantKey(ctx: TenantContext, ...parts: string[]): string {
  if (parts.length === 0 || parts.some((part) => part === "" || part.includes(":"))) {
    throw new Error(`tenantKey needs one or more parts, none empty or containing ":" (got ${JSON.stringify(parts)}).`);
  }
  return ["org", ctx.orgId, ...parts].join(":");
}

/** The name of the caller's own Durable Object, from the verified context only. */
export function tenantObjectName(ctx: TenantContext): string {
  return `org:${ctx.orgId}:user:${ctx.userId}`;
}
