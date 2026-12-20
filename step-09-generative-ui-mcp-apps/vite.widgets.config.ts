import react from "@vitejs/plugin-react";
import { join } from "node:path";
import { defineConfig } from "vite";
import { viteSingleFile } from "vite-plugin-singlefile";

// Builds ONE widget (named by WIDGET, e.g. "orders-table") from
// widgets/<name>.html into a single self-contained widgets/dist/<name>.html.
// scripts/build-widgets.ts runs it once per widget, because inlining
// everything into one file needs one entry per build.
//
// This is browser code for the chat's sandboxed iframe, not the Worker:
// the Worker is built by vite.config.ts and imports these files as text.
const widget = process.env.WIDGET;
if (!widget) throw new Error("Set WIDGET to the widget's name, or run `npm run build:widgets`.");

export default defineConfig({
  root: "widgets",
  plugins: [
    react(),
    // Inlines the JavaScript and CSS into the HTML: the host's sandbox blocks
    // fetching scripts or styles from anywhere, our own Worker included.
    viteSingleFile(),
  ],
  resolve: {
    // The same single copy of Zod as vite.config.ts (see the comment there).
    alias: [{ find: /^zod\/v4$/, replacement: "zod" }],
  },
  build: {
    outDir: "dist",
    // The other widgets' files are already there; keep them.
    emptyOutDir: false,
    rollupOptions: { input: join(import.meta.dirname, "widgets", `${widget}.html`) },
    // Minified, because the whole page is sent each time a widget opens. To
    // debug in the iframe's devtools, build once with minify: false.
    minify: true,
    reportCompressedSize: false,
  },
});
