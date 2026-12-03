/**
 * Dumps every Lipila table from a Postgres database to JSON, one file per table,
 * ready for scripts/import-to-firestore.ts. Read-only: it only runs SELECT.
 *
 *   DATABASE_URL=... npx tsx scripts/export-postgres.ts <out-dir>
 *
 * Works for Supabase and for Netlify Database (pass its NETLIFY_DB_URL as DATABASE_URL).
 * The files contain encrypted wallet secrets, so they are written with mode 600
 * and should never be committed.
 */
import { chmod, mkdir, writeFile } from "fs/promises";
import path from "path";
import { Pool } from "pg";

const TABLES = ["users", "otps", "sessions", "claims", "activities", "sponsor", "cashouts", "feedback"];

async function main() {
  const url = process.env.DATABASE_URL?.trim();
  const out = process.argv[2];
  if (!url || !out) throw new Error("Usage: DATABASE_URL=... tsx scripts/export-postgres.ts <out-dir>");
  const ssl = /sslmode=require|supabase\.(co|com)|neon\.tech/i.test(url) ? { rejectUnauthorized: false } : undefined;
  const pool = new Pool({ connectionString: url.replace(/([?&])sslmode=[^&]*/g, "$1").replace(/[?&]$/, ""), max: 1, ssl });
  await mkdir(out, { recursive: true, mode: 0o700 });
  const counts: Record<string, number> = {};
  try {
    for (const table of TABLES) {
      const { rows } = await pool.query(`SELECT * FROM ${table}`);
      const file = path.join(out, `${table}.json`);
      await writeFile(file, JSON.stringify(rows, null, 2), { mode: 0o600 });
      await chmod(file, 0o600);
      counts[table] = rows.length;
    }
  } finally {
    await pool.end();
  }
  await writeFile(path.join(out, "row-counts.json"), JSON.stringify(counts, null, 2));
  console.table(counts);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
