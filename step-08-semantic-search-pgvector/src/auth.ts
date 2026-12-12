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
 *   2. A user can belong to more than one company. Only a company's admin
 *      adds people to it, with the add_company_member tool (src/tools.ts),
 *      and only people who already have an account.
 *   3. Users can't create another company themselves.
 *   4. Invitations are switched off (disabledPaths below). Emails aren't
 *      verified, so anyone could sign up with an invited address and accept
 *      in the real person's place.
 *   5. Removing a member, or changing a role, takes effect on their next
 *      call: src/tenant.ts reads the member table on every request.
 *   6. When connecting from Claude or ChatGPT, the user picks the company the
 *      connection is for. With one company that is automatic; with more, the
 *      company page (SELECT_COMPANY_PAGE) asks. The consent page then shows the
 *      app's name and that company, with Allow / Deny.
 *   7. The pick is stored as the grant's reference (the consent, the code and
 *      the refresh token all keep it), and every access token carries it as
 *      `org`. So a connection speaks for one company for its whole life,
 *      refreshes included: to work in another company, the user reconnects.
 *      If they are no longer a member of it, no new token is issued.
 */

/** The pages Better Auth redirects the browser to (served by pages.ts). */
export const SIGN_IN_PAGE = "/sign-in";
export const SELECT_COMPANY_PAGE = "/select-company";
export const CONSENT_PAGE = "/consent";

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
    throw new Error("BETTER_AUTH_SECRET is missing or shorter than 32 characters. Set it with `cf workers secrets update BETTER_AUTH_SECRET`.");
  }

  // The MCP endpoint's own URL. Tokens are issued for this audience only, so a
  // token minted for some other server is refused here (RFC 8707).
  const mcpResource = new URL("/mcp", env.BETTER_AUTH_URL).toString();

  /** The companies the user belongs to right now, from the member table. */
  async function companiesOf(userId: string): Promise<string[]> {
    const { results } = await env.DB.prepare(`SELECT organizationId FROM member WHERE userId = ? ORDER BY createdAt`)
      .bind(userId)
      .all<{ organizationId: string }>();
    return results.map((row) => row.organizationId);
  }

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
    // Invitations are off too (rule 4 above): an admin adds people with
    // add_company_member instead.
    disabledPaths: ["/token", "/organization/invite-member", "/organization/accept-invitation"],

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
      // admin; people an admin adds get the role the admin chose (member by
      // default, see add_company_member). People can't create more
      // companies themselves: the personal one is made by the hook above.
      organization({
        creatorRole: "admin",
        allowUserToCreateOrganization: false,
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
        // Choosing the company, after sign-in and before consent. Better Auth
        // stores the chosen company as the grant's reference (consentReferenceId),
        // keeps it on the code and the refresh token, and hands it to
        // customAccessTokenClaims below as `referenceId` every time.
        postLogin: {
          page: SELECT_COMPANY_PAGE,
          // Ask whenever the user has more than one company, so they choose on
          // every connect. On the way back (isContinuation) the choice must be
          // one of their companies; the page's request alone proves nothing.
          shouldRedirect: async ({ user, session, isContinuation }) => {
            const companies = await companiesOf(user.id);
            if (companies.length <= 1) return false;
            const chosen = session.activeOrganizationId;
            return !(isContinuation && typeof chosen === "string" && companies.includes(chosen));
          },
          // The company this connection is for: the one chosen on the company
          // page (the session's active company), or the user's only company.
          consentReferenceId: async ({ user, session }) => {
            const companies = await companiesOf(user.id);
            const chosen = session.activeOrganizationId;
            if (typeof chosen === "string" && companies.includes(chosen)) return chosen;
            if (companies.length === 1) return companies[0];
            throw new APIError("FORBIDDEN", {
              message: companies.length ? "Choose a company to connect." : "Your account has no company. Please contact support.",
            });
          },
        },
        // Puts the connection's company in every access token as `org`: the
        // one picked when connecting (`referenceId`), never "the user's
        // current company", so a refresh can't move a connection to another
        // company. If the user has left it, no token is issued at all, and the
        // client has to reconnect. The role is NOT put in the token: it is
        // looked up on every request (src/tenant.ts), so a change takes effect at once.
        customAccessTokenClaims: async ({ user, referenceId }) => {
          if (!user || !referenceId || !(await companiesOf(user.id)).includes(referenceId)) {
            throw new APIError("FORBIDDEN", { message: "You are not a member of this company any more. Reconnect to choose a company." });
          }
          return { org: referenceId };
        },
      }),
      // Client ID Metadata Documents (cimd.ts), made once per Worker.
      cimdPlugin,
    ],
  });
  return auth;
}
