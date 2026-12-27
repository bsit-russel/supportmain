import { defineConfig } from 'drizzle-kit';

// Used by `pnpm --filter @supportmain/api db:generate` to write new SQL migrations
// into api/drizzle. Applying them is done by src/db/migrate.ts.
export default defineConfig({
  dialect: 'postgresql',
  schema: './src/db/schema.ts',
  out: './drizzle',
  dbCredentials: { url: process.env.DATABASE_URL ?? '' },
});
