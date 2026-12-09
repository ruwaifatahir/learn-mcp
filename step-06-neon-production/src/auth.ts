import { mcp } from "@better-auth/mcp";
import { betterAuth } from "better-auth";
import { APIError } from "better-auth/api";
import { jwt, organization } from "better-auth/plugins";
import { cimdPlugin } from "./cimd";

/**
 * Sign-in for the MCP server: Better Auth as the OAuth server that Claude and
 * ChatGPT sign users in with. It serves its endpoints under /api/auth
 * (authorize, token, register, jwks) and the discovery files under
 * /.well-known. The sign-in and consent pages are in pages.ts.
 *
 * How companies (organizations) behave today:
 *   1. When a new user signs up, a company "<Name>'s company" is created for
 *      them automatically, and they are its admin.
 *   2. Every user belongs to exactly one company.
 *   3. Users can't create another company themselves.
 *   4. Inviting an email that already has a company is refused.
 *   5. Accepting an invitation while already in a company is refused (covers
 *      someone who got a company after the invitation was sent).
 *   6. When connecting from Claude or ChatGPT, the consent page shows the
 *      app's name and the user's company, with Allow / Deny. Nobody is asked
 *      to choose a company.
 *   7. Every access token, including refreshed ones, carries the user's
 *      company as `org`, read from the member table when the token is issued.
 *
 * Known limit: invitations can't succeed yet. Rules 1 and 5 clash: an invited
 * person who already has an account is in their personal company (refused by
 * rule 4), and a new one gets a personal company when they sign up, before
 * they can accept (refused by rule 5). Harmless today, as there is no
 * invitation feature. Fix when adding one: at sign-up, skip the personal
 * company if the email has a pending invitation.
 */

/** The pages Better Auth redirects the browser to (served by pages.ts). */
export const SIGN_IN_PAGE = "/sign-in";
export const CONSENT_PAGE = "/consent";

/**
 * Who is calling /mcp, as checked on this request: the user and their company
 * from the verified token, and their role read fresh from the member table.
 */
export type Caller = { userId: string; orgId: string; role: string };

/**
 * Builds Better Auth for one request. It is built per request, not once per
 * Worker: an instance kept between requests holds on to the previous
 * request's D1 connection, and later requests can hang on it.
 */
export function createAuth(env: Env) {
  // Without a secret, Better Auth falls back to a public default one (it only
  // refuses when NODE_ENV is "production", which Workers don't promise), and
  // anyone could then forge session cookies. So refuse to run instead.
  if (!env.BETTER_AUTH_SECRET || env.BETTER_AUTH_SECRET.length < 32) {
    throw new Error("BETTER_AUTH_SECRET is missing or shorter than 32 characters. Set it with `npx wrangler secret put BETTER_AUTH_SECRET`.");
  }

  // The MCP endpoint's own URL. Tokens are issued for this audience only, so a
  // token minted for some other server is refused here (RFC 8707).
  const mcpResource = new URL("/mcp", env.BETTER_AUTH_URL).toString();

  const auth = betterAuth({
    // Our public address. Issuer, redirect and cookie checks all use it.
    baseURL: env.BETTER_AUTH_URL,
    // Signs session cookies and encrypts the token-signing keys stored in D1.
    secret: env.BETTER_AUTH_SECRET,
    // Better Auth recognises a D1 binding and talks to it directly.
    database: env.DB,
    // People sign in with email and password. No email is sent, so addresses
    // aren't verified; fine for this step, revisit before real customers.
    emailAndPassword: { enabled: true },
    // The jwt plugin's /token hands out a session JWT. MCP clients never need
    // it, so it is switched off rather than left as one more way in.
    disabledPaths: ["/token"],

    databaseHooks: {
      user: {
        create: {
          // Every new user gets a personal company and is its admin, so every
          // user belongs to a company from their first sign-in.
          after: async (user) => {
            await auth.api.createOrganization({
              body: { name: `${user.name}'s company`, slug: `personal-${user.id.toLowerCase()}`, userId: user.id },
            });
          },
        },
      },
    },

    plugins: [
      // Signs access tokens as JWTs and publishes the public keys at /api/auth/jwks.
      jwt(),
      // Companies (tenants), members and roles. The creator of a company is its
      // admin; everyone added later is a member. People can't create more
      // companies themselves: the personal one is made by the hook above.
      organization({
        creatorRole: "admin",
        allowUserToCreateOrganization: false,
        // One company per user: refuse to put someone who already has one into
        // another. Checked when an invitation is sent (so the admin hears at
        // once) and again when it is accepted, because the invitee may have
        // got a company in between (by signing up, or through another invitation).
        organizationHooks: {
          beforeCreateInvitation: async ({ invitation }) => {
            // The invitee may not have an account yet; then there is nothing to refuse.
            const existing = await env.DB.prepare(
              `SELECT 1 FROM member JOIN "user" ON "user".id = member.userId WHERE lower("user".email) = lower(?)`,
            )
              .bind(invitation.email)
              .first();
            if (existing) {
              throw new APIError("FORBIDDEN", { message: "This email already belongs to a company, so it can't be invited to another." });
            }
          },
          beforeAcceptInvitation: async ({ user }) => {
            const existing = await env.DB.prepare(`SELECT 1 FROM member WHERE userId = ?`).bind(user.id).first();
            if (existing) {
              throw new APIError("FORBIDDEN", { message: "This email already belongs to a company. Use a different email to join." });
            }
          },
        },
      }),
      // The OAuth server for MCP clients. It also serves the protected-resource
      // metadata at /.well-known/oauth-protected-resource.
      mcp({
        resource: mcpResource,
        loginPage: SIGN_IN_PAGE,
        consentPage: CONSENT_PAGE,
        // openid and profile say who signed in; offline_access lets the client
        // refresh the token instead of signing the user in every hour.
        scopes: ["openid", "profile", "offline_access"],
        // Only a person signing in (authorization_code) and refreshing that
        // sign-in. No client_credentials: every token here belongs to a user.
        grantTypes: ["authorization_code", "refresh_token"],
        // Dynamic Client Registration, the fallback the spec still allows: Claude
        // registers itself this way. Registering gives an app nothing by itself;
        // it still needs a person to sign in and click Allow.
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
        // A used refresh token is refused straight away (no 30-second grace),
        // so a stolen one can't be replayed.
        refreshTokenReuseInterval: 0,
        // This app builds Better Auth per request; remember the resource row
        // for the process so it isn't re-read from D1 on every request.
        resourceSeedScope: "process",
        // Puts the user's one company in the access token as `org`. Better Auth
        // calls this for every token it issues, on sign-in and on refresh, so
        // a refreshed token always carries the current company. The role is
        // NOT put in the token: it is looked up on every request, so a change
        // takes effect at once.
        customAccessTokenClaims: async ({ user }) => {
          const row = user
            ? await env.DB.prepare(`SELECT organizationId FROM member WHERE userId = ?`)
                .bind(user.id)
                .first<{ organizationId: string }>()
            : null;
          if (!row) throw new APIError("FORBIDDEN", { message: "Your account has no company. Please contact support." });
          return { org: row.organizationId };
        },
      }),
      // Client ID Metadata Documents (cimd.ts), made once per Worker.
      cimdPlugin,
    ],
  });
  return auth;
}
