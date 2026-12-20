// The query files in src/sql/ are imported as plain text (the Cloudflare Vite
// plugin bundles .sql files as text modules). This tells TypeScript so.
declare module "*.sql" {
  const text: string;
  export default text;
}
