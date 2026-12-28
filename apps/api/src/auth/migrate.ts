/**
 * Better Auth Migration Runner
 *
 * Runs Better Auth migrations programmatically without requiring the CLI.
 * This gets bundled with the application, avoiding the need for node_modules.
 *
 * IMPORTANT: Does NOT import auth/index.ts to avoid triggering the full
 * Better Auth initialization (which requires Settings to be initialized).
 * The plugins come from `schemaPlugins()`, which auth/index.ts builds its
 * schema-affecting options from too, so both see the same tables.
 */

import { getMigrations } from "better-auth/db/migration";
import { getDatabaseUrl, getDbDialect } from "../database";
import { schemaPlugins } from "./schema-options";

/** Whether a migration plan has anything to run. */
export function hasPendingChanges(plan: {
  toBeCreated: unknown[];
  toBeAdded: unknown[];
  toBeAddedIndexes: unknown[];
}): boolean {
  return (
    plan.toBeCreated.length > 0 ||
    plan.toBeAdded.length > 0 ||
    plan.toBeAddedIndexes.length > 0
  );
}

/**
 * Run Better Auth migrations programmatically.
 *
 * Constructs minimal Better Auth options with just the plugins needed
 * to discover migration tables, without importing the full auth module
 * (which would trigger getSettings() at module load time).
 */
export async function migrateBetterAuth(databaseUrl?: string): Promise<string> {
  const freshDatabase = getDbDialect(databaseUrl || getDatabaseUrl());

  const plan = await getMigrations({
    database: freshDatabase,
    plugins: schemaPlugins(),
  });

  // Since 1.7 a plan can hold only new indexes (on tables and columns that
  // already exist); those must run too.
  if (!hasPendingChanges(plan)) {
    return "up to date";
  }

  await plan.runMigrations();

  const count =
    plan.toBeCreated.length +
    plan.toBeAdded.length +
    plan.toBeAddedIndexes.length;
  return `${count} table(s)/index(es) migrated`;
}
