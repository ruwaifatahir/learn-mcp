import { SELECT_COMPANY_PAGE, SIGN_IN_PAGE } from "./auth";

/**
 * The HTML pages Better Auth sends the browser to while signing someone in
 * for Claude or ChatGPT: sign-in (or sign-up), choosing a company (only for
 * people in more than one) and consent.
 */

/** Where Better Auth serves its endpoints: its default basePath, which auth.ts keeps. */
const AUTH_BASE_PATH = "/api/auth";

/**
 * Returns the page for SIGN_IN_PAGE, SELECT_COMPANY_PAGE or CONSENT_PAGE. The pages are static HTML with a
 * small script. They keep the signed OAuth query from their own URL
 * (`location.search`) and send it back with each call as `oauth_query`, which
 * is how Better Auth knows which authorization request the person is finishing.
 */
export function authPage(pathname: string): Response {
  const nonce = crypto.randomUUID().replaceAll("-", "");
  const page = pathname === SIGN_IN_PAGE ? SIGN_IN : pathname === SELECT_COMPANY_PAGE ? SELECT_COMPANY : CONSENT;
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${page.title} · Stockroom</title>
<style>
  body { font-family: system-ui, sans-serif; max-width: 26rem; margin: 4rem auto; padding: 0 1rem; color: #222; }
  label { display: block; margin: .75rem 0 .25rem; } input { width: 100%; padding: .5rem; box-sizing: border-box; }
  button { margin-top: 1rem; padding: .6rem 1rem; cursor: pointer; } .error { color: #b00020; } .hidden { display: none; }
</style></head>
<body><h1>${page.title}</h1>${page.body}
<p id="error" class="error" role="alert"></p>
<script nonce="${nonce}">
// The signed query Better Auth put on this page's URL.
const oauthQuery = location.search.slice(1);
const show = (message) => { document.getElementById("error").textContent = message; };
// Calls a Better Auth endpoint with the signed query and follows its redirect.
async function call(path, body) {
  const response = await fetch("${AUTH_BASE_PATH}" + path, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...body, oauth_query: oauthQuery }),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.message || data.error_description || "Something went wrong. Please try again.");
  if (data.url) location.href = data.url; else show("Done. You can close this window.");
}
async function get(path) {
  const response = await fetch("${AUTH_BASE_PATH}" + path);
  if (!response.ok) throw new Error("Please sign in again.");
  return response.json();
}
${page.script}
</script></body></html>`;
  return new Response(html, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      // Only our own script, nothing from other sites, and the page can't be
      // framed (clickjacking the Allow button).
      "Content-Security-Policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`,
      "Cache-Control": "no-store",
    },
  });
}

const SIGN_IN = {
  title: "Sign in",
  body: `<form id="form">
  <label for="name" class="signup hidden">Your name</label><input id="name" class="signup hidden" autocomplete="name">
  <label for="email">Email</label><input id="email" type="email" required autocomplete="email">
  <label for="password">Password</label><input id="password" type="password" required minlength="8" autocomplete="current-password">
  <button id="submit" type="submit">Sign in</button>
</form>
<p><a href="#" id="toggle">New here? Create an account</a></p>`,
  script: `let signingUp = false;
document.getElementById("toggle").addEventListener("click", (event) => {
  event.preventDefault();
  signingUp = !signingUp;
  for (const el of document.querySelectorAll(".signup")) el.classList.toggle("hidden", !signingUp);
  document.getElementById("name").required = signingUp;
  document.querySelector("h1").textContent = signingUp ? "Create an account" : "Sign in";
  document.getElementById("submit").textContent = signingUp ? "Create account" : "Sign in";
  event.target.textContent = signingUp ? "Already have an account? Sign in" : "New here? Create an account";
});
document.getElementById("form").addEventListener("submit", async (event) => {
  event.preventDefault();
  show("");
  const email = document.getElementById("email").value, password = document.getElementById("password").value;
  try {
    if (signingUp) await call("/sign-up/email", { name: document.getElementById("name").value, email, password });
    else await call("/sign-in/email", { email, password });
  } catch (error) { show(error.message); }
});`,
};

// Only for people in more than one company (auth.ts, postLogin): they choose
// which company this connection is for. The choice is made the session's
// active company, and auth.ts checks again that they are a member of it.
const SELECT_COMPANY = {
  title: "Choose a company",
  body: `<p>You belong to more than one company. Which one is this connection for?
To work in another company later, connect again and choose it.</p>
<div id="companies"></div>`,
  script: `(async () => {
  try {
    const companies = await get("/organization/list");
    const list = document.getElementById("companies");
    for (const company of companies) {
      const button = document.createElement("button");
      button.textContent = company.name; // textContent: a company name is never run as HTML
      button.addEventListener("click", async () => {
        show("");
        try {
          const response = await fetch("${AUTH_BASE_PATH}/organization/set-active", {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ organizationId: company.id }),
          });
          if (!response.ok) throw new Error("That company could not be chosen. Please try again.");
          await call("/oauth2/continue", { postLogin: true });
        } catch (error) { show(error.message); }
      });
      list.append(button, document.createElement("br"));
    }
  } catch (error) { show(error.message); }
})();`,
};

const CONSENT = {
  title: "Allow access?",
  body: `<p><strong id="client">An app</strong> wants to use your company's Stockroom sales data for you.</p>
<p>Company: <strong id="company">loading…</strong></p>
<p>If you allow, you will be sent back to <strong id="redirect"></strong>. Only allow if that is the app you are connecting.</p>
<button id="allow">Allow</button> <button id="deny">Deny</button>`,
  script: `const params = new URLSearchParams(oauthQuery);
const clientId = params.get("client_id");
// Anyone can register an app and call it "Claude", so the name alone
// proves nothing. Where the sign-in goes back to does: show its site.
// It comes from the signed query, so it is the address Better Auth uses.
document.getElementById("redirect").textContent = new URL(params.get("redirect_uri")).host;
// The app's name and the company load separately: looking up a client by
// its metadata URL (CIMD, as ChatGPT uses) can take several seconds, and
// the company shouldn't wait for it.
get("/oauth2/public-client?client_id=" + encodeURIComponent(clientId))
  .then((client) => { document.getElementById("client").textContent = client.client_name || clientId; })
  .catch((error) => show(error.message));
Promise.all([get("/organization/list"), get("/get-session")])
  .then(([companies, session]) => {
    // The company this connection is for, the same rule as auth.ts: the one
    // chosen on the company page, or the user's only company.
    const chosen = companies.find((c) => c.id === session?.session?.activeOrganizationId) ?? (companies.length === 1 ? companies[0] : null);
    document.getElementById("company").textContent = chosen?.name ?? "";
  })
  .catch((error) => show(error.message));
document.getElementById("allow").addEventListener("click", async () => {
  try { await call("/oauth2/consent", { accept: true }); } catch (error) { show(error.message); }
});
document.getElementById("deny").addEventListener("click", async () => {
  try { await call("/oauth2/consent", { accept: false }); } catch (error) { show(error.message); }
});`,
};
