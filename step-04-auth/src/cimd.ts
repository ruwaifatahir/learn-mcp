import { cimd } from "@better-auth/cimd";

/**
 * Client ID Metadata Documents: the client_id is a URL to the app's own
 * description, which Better Auth fetches. Claude and ChatGPT connect this way.
 *
 * Made once per Worker, not per request like the rest of Better Auth: the
 * plugin keeps its document cache (with the ETag it revalidates with) and its
 * per-site fetch limits in this object, and a new one each request would
 * forget both.
 *
 * The client sends the URL, so without limits anyone could make this Worker
 * fetch any address (SSRF). Three guards:
 *   1. Only the known apps' documents are fetched (the allowlist below). The
 *      plugin's own check refuses localhost and private IPs written in the
 *      URL, but can't stop a public name that resolves to a private address
 *      (DNS rebinding), and Workers' fetch can't check that either. A fixed
 *      list closes it. Any other app is refused, so add an app here before
 *      it can connect this way.
 *   2. Redirects are refused (our fetcher, below), so a document can't send
 *      us on to another address. 304 Not Modified is let through: it is the
 *      plugin revalidating its cached copy (If-None-Match), not a redirect.
 *   3. The plugin adds a 5-second timeout, a 5 KB limit and per-site limits.
 * The plugin's own fetcher is Node-only, so we pass one built on fetch.
 */
export const cimdPlugin = cimd({
  isMetadataDocumentUrlAllowed: (url) =>
    [
      // Claude (claude.ai, Desktop, mobile). Fetched and checked: "Claude".
      "https://claude.ai/oauth/mcp-oauth-client-metadata",
      // Claude Code (redirects to localhost). Named in Claude's connector docs.
      "https://claude.ai/oauth/claude-code-client-metadata",
      // ChatGPT. Named in OpenAI's Apps SDK auth docs.
      "https://chatgpt.com/oauth/client.json",
    ].includes(url) ||
    // ChatGPT's other form, one document per connection: /oauth/<callback id>/client.json.
    /^https:\/\/chatgpt\.com\/oauth\/[A-Za-z0-9_-]+\/client\.json$/.test(url),
  fetchClientMetadataResource: async (input, init) => {
    const response = await fetch(input, { ...init, redirect: "manual" });
    if (response.status >= 300 && response.status < 400 && response.status !== 304) {
      await response.body?.cancel();
      throw new Error(`Client metadata redirect refused (HTTP ${response.status})`);
    }
    return response;
  },
  metadataProfile: "mcp-2026-07-28",
});
