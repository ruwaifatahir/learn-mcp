import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";

// Vite builds the Worker for `cf dev` and `cf deploy`; the Cloudflare plugin
// reads cloudflare.config.ts and runs the code in the Workers runtime.
export default defineConfig({
  plugins: [cloudflare()],
  resolve: {
    // Some libraries import "zod/v4" and others "zod". Bundled separately they
    // become two copies of Zod that don't recognise each other's schemas, and
    // the Worker stops at startup with "ZodLazy is not a constructor". One name
    // for both keeps a single copy. Exact match only, so no other path changes.
    alias: [{ find: /^zod\/v4$/, replacement: "zod" }],
  },
});
