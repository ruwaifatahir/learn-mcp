// The built widgets in widgets/dist/ are imported as plain text, like the
// .sql files (src/sql.d.ts): the Cloudflare Vite plugin bundles .html files
// as text modules. `npm run build:widgets` makes them; this tells TypeScript.
declare module "*.html" {
  const text: string;
  export default text;
}
