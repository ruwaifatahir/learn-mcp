import { readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { build } from "vite";

/**
 * Builds every widget into one self-contained HTML file in widgets/dist/,
 * then checks each one, because a widget that breaks these rules shows up in
 * the chat as an empty box with no error:
 *   - nothing loaded from elsewhere (no <script src>, <link href> or url()):
 *     the host's sandbox would block it;
 *   - small: the page is sent to the host every time it is opened.
 *
 *   npm run build:widgets       (also runs before dev, test, typecheck and deploy)
 */

const WIDGET_NAMES = ["orders-table", "sales-chart", "order-form"];
// React (about 190 KB) plus the MCP Apps client with Zod (about 270 KB) come
// to about 470 KB before compression (about 135 KB sent). The budget leaves
// room for our own code and catches an accidental extra library.
const MAX_BYTES = 600_000;

const root = join(import.meta.dirname, "..");
const dist = join(root, "widgets", "dist");
rmSync(dist, { recursive: true, force: true });

for (const name of WIDGET_NAMES) {
  process.env.WIDGET = name;
  await build({ configFile: join(root, "vite.widgets.config.ts"), logLevel: "warn" });

  const file = join(dist, `${name}.html`);
  const html = readFileSync(file, "utf8");
  const bytes = statSync(file).size;
  const external = html.match(/<script[^>]+\bsrc=|<link[^>]+\bhref=|url\(\s*["']?(https?:)?\/\//i);
  if (external) throw new Error(`${name}.html loads something from elsewhere (${external[0]}). Everything must be inlined.`);
  if (bytes > MAX_BYTES) throw new Error(`${name}.html is ${bytes} bytes, over the ${MAX_BYTES} budget. Remove a dependency.`);
  console.log(`widgets/dist/${name}.html  ${(bytes / 1024).toFixed(0)} KB`);
}
