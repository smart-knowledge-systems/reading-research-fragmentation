/**
 * Database connection and schema management.
 *
 * Uses Bun's built-in SQL driver for PostgreSQL. Connection parameters are
 * read from standard PG* environment variables (PGHOST, PGPORT, PGDATABASE,
 * PGUSER) with sensible defaults for local development.
 *
 * The OpenAI API key is read from the OPENAI_API_KEY environment variable.
 */

import { SQL } from "bun";
import { readFileSync } from "fs";
import { join } from "path";

// --- Database connection ---

export const pg = new SQL({
  hostname: process.env.PGHOST ?? "localhost",
  port: Number(process.env.PGPORT ?? 5432),
  database: process.env.PGDATABASE ?? "reading_research",
  username: process.env.PGUSER ?? process.env.USER,
  max: Number(process.env.PG_POOL_SIZE ?? 10),
});

// --- Schema initialization ---

/**
 * Create all tables and indexes if they don't already exist.
 * Safe to call multiple times (all statements use IF NOT EXISTS).
 */
export async function ensureSchema(): Promise<void> {
  const sql = readFileSync(join(import.meta.dir, "schema.sql"), "utf-8");
  await pg.unsafe(sql);
}

// --- API key loading ---

/**
 * Load the OpenAI API key from the OPENAI_API_KEY environment variable.
 * Throws if not set.
 */
export function loadOpenAIKey(): string {
  const key = process.env.OPENAI_API_KEY;
  if (!key) {
    throw new Error(
      "OPENAI_API_KEY environment variable is not set. " +
      "Export it or add it to a .env file."
    );
  }
  return key;
}
