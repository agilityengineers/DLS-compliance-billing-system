import { readFileSync } from "node:fs";
import path from "node:path";
import { sql } from "drizzle-orm";
import type { Db } from "./index";
import type { MigrationStatus } from "./migrate";

interface SnapshotTable {
  name: string;
  columns: Record<string, { name: string; type: string; notNull: boolean; primaryKey: boolean; default?: unknown }>;
  indexes: Record<string, unknown>;
  foreignKeys: Record<string, unknown>;
  uniqueConstraints: Record<string, unknown>;
  compositePrimaryKeys: Record<string, unknown>;
  checkConstraints: Record<string, { value: string }>;
}

/**
 * Read-only production checks. Publish synchronizes schema, not journal rows.
 * Compare the current release's snapshot, never manufacture migration history.
 * This is a structural check, not a replacement for scheduled full-chain verification.
 */
export async function schemaReadiness(db: Db, migrationsFolder: string): Promise<MigrationStatus> {
  const journal = JSON.parse(readFileSync(path.join(migrationsFolder, "meta/_journal.json"), "utf8"));
  const latest = journal.entries.at(-1);
  if (!latest) throw new Error("No schema snapshot is available for readiness");
  const snapshot = JSON.parse(readFileSync(path.join(migrationsFolder, "meta",
    `${String(latest.idx).padStart(4, "0")}_snapshot.json`), "utf8")) as { tables: Record<string, SnapshotTable> };
  const columns = (await db.execute(sql`
    SELECT c.relname AS table_name, a.attname AS name, format_type(a.atttypid,a.atttypmod) AS type,
      a.attnotnull AS not_null, pg_get_expr(d.adbin,d.adrelid) AS default_value
    FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid
    JOIN pg_namespace n ON n.oid=c.relnamespace
    LEFT JOIN pg_attrdef d ON d.adrelid=c.oid AND d.adnum=a.attnum
    WHERE n.nspname='public' AND c.relkind IN ('r','p') AND a.attnum>0 AND NOT a.attisdropped
  `)).rows as { table_name: string; name: string; type: string; not_null: boolean; default_value: string | null }[];
  const constraints = (await db.execute(sql`
    SELECT c.relname AS table_name, con.conname AS name, con.contype AS type,
      con.convalidated AS valid, pg_get_constraintdef(con.oid) AS definition
    FROM pg_constraint con JOIN pg_class c ON c.oid=con.conrelid
    JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public'
  `)).rows as { table_name: string; name: string; type: string; valid: boolean; definition: string }[];
  const indexes = (await db.execute(sql`
    SELECT t.relname AS table_name, c.relname AS name FROM pg_index i
    JOIN pg_class c ON c.oid=i.indexrelid JOIN pg_class t ON t.oid=i.indrelid
    JOIN pg_namespace n ON n.oid=t.relnamespace
    WHERE n.nspname='public' AND i.indisvalid AND i.indisready
  `)).rows as { table_name: string; name: string }[];
  let total = 0;
  const pending: string[] = [];
  const check = (ok: boolean, label: string) => { total++; if (!ok) pending.push(label); };
  for (const table of Object.values(snapshot.tables)) {
    const actual = columns.filter(c => c.table_name === table.name);
    check(actual.length > 0, `table:${table.name}`);
    for (const col of Object.values(table.columns)) {
      const found = actual.find(c => c.name === col.name);
      check(Boolean(found && found.type === (col.type === "bigserial" ? "bigint" : col.type)
        && found.not_null === col.notNull
        && ((col.default === undefined && col.type !== "bigserial") || found.default_value !== null)),
      `column:${table.name}.${col.name}`);
    }
    for (const name of Object.keys(table.indexes)) {
      check(indexes.some(i => i.table_name === table.name && i.name === name), `index:${name}`);
    }
    const tableConstraints = constraints.filter(c => c.table_name === table.name);
    for (const [group, type] of [
      [table.foreignKeys, "f"], [table.uniqueConstraints, "u"],
      [table.compositePrimaryKeys, "p"], [table.checkConstraints, "c"],
    ] as const) {
      for (const name of Object.keys(group)) {
        const found = tableConstraints.find(c => c.name === name && c.type === type && c.valid);
        // Detect stale enum-like checks even when their constraint name is unchanged.
        const values = table.checkConstraints[name]?.value.match(/'[^']*'/g) ?? [];
        check(Boolean(found && values.every(v => found.definition.includes(v))), `constraint:${name}`);
      }
    }
    if (Object.values(table.columns).some(c => c.primaryKey)) {
      check(tableConstraints.some(c => c.type === "p" && c.valid), `primary-key:${table.name}`);
    }
  }
  const triggers = (await db.execute(sql`
    SELECT t.tgname AS name, t.tgenabled AS enabled, t.tgtype AS type, p.proname AS function_name,
      pn.nspname AS function_schema, t.tgqual IS NULL AS unconditional
    FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid
    JOIN pg_namespace n ON n.oid=c.relnamespace JOIN pg_proc p ON p.oid=t.tgfoid
    JOIN pg_namespace pn ON pn.oid=p.pronamespace
    WHERE n.nspname='public' AND c.relname='audit_log' AND NOT t.tgisinternal
  `)).rows as { name: string; enabled: string; type: number; function_name: string; function_schema: string; unconditional: boolean }[];
  for (const [name, fn, type] of [
    ["trg_audit_log_chain", "audit_log_chain", 7],
    ["trg_audit_log_no_rewrite", "audit_log_no_rewrite", 27],
    ["trg_audit_log_no_truncate", "audit_log_no_rewrite", 34],
  ] as const) {
    check(triggers.some(t => t.name === name && ["O", "A"].includes(t.enabled)
      && Number(t.type) === type && t.function_name === fn && t.function_schema === "public"
      && t.unconditional), `audit-trigger:${name}`);
  }
  const functions = (await db.execute(sql`
    SELECT
      to_regprocedure('public.audit_log_verify(bigint)') IS NOT NULL AS verifier,
      to_regprocedure('public.audit_log_digest(text,bigint,uuid,timestamp with time zone,uuid,uuid,uuid,text,text,text,jsonb,text)') IS NOT NULL AS digest
  `)).rows[0] as { verifier: boolean; digest: boolean };
  check(functions.verifier, "audit-function:audit_log_verify");
  check(functions.digest, "audit-function:audit_log_digest");
  // Check for unchained records without recomputing every record's digest.
  // Full integrity verification belongs to the existing audit job.
  if (columns.some(c => c.table_name === "audit_log" && c.name === "hash")) {
    const result = (await db.execute(sql`
      SELECT NOT EXISTS (SELECT 1 FROM public.audit_log WHERE hash IS NULL LIMIT 1) AS chained
    `)).rows[0] as { chained: boolean };
    check(result.chained, "audit:unchained-records");
  }
  return { method: "schema", total, applied: total - pending.length, pending, latestApplied: null };
}
