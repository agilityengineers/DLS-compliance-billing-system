import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { pgcrypto } from "@electric-sql/pglite/contrib/pgcrypto";
import { drizzle } from "drizzle-orm/pglite";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import type { Db } from "../src";
import { migrationStatus } from "../src/migrate";
import { schemaReadiness } from "../src/schema-readiness";

describe("managed-production readiness", () => {
  const folder = path.resolve("lib/db/migrations");
  const pg = new PGlite({ extensions: { pgcrypto } });
  const db = drizzle(pg) as unknown as Db;
  beforeAll(async () => {
    for (const name of readdirSync(folder).filter(n => n.endsWith(".sql")).sort()) {
      await pg.exec(readFileSync(path.join(folder, name), "utf8"));
    }
    await pg.exec(readFileSync("db/production-objects.sql", "utf8"));
  });
  afterAll(async () => { vi.unstubAllEnvs(); await pg.close(); });

  it("passes a complete published schema without journal rows", async () => {
    vi.stubEnv("NODE_ENV", "production");
    const result = await migrationStatus(db, folder);
    expect(result.method).toBe("schema");
    expect(result.pending).toEqual([]);
    expect(result.applied).toBe(result.total);
    expect(result.latestApplied).toBeNull();
    vi.unstubAllEnvs();
  });
  it("still uses the migration journal outside production", async () => {
    vi.stubEnv("NODE_ENV", "development");
    const result = await migrationStatus(db, folder);
    expect(result.method).toBe("journal");
    expect(result.applied).toBe(0);
    const journal = JSON.parse(readFileSync(path.join(folder, "meta/_journal.json"), "utf8"));
    expect(result.pending.length).toBe(journal.entries.length);
    vi.unstubAllEnvs();
  });
  it.each([
    ["ALTER TABLE clients DROP COLUMN guardian_name", "column:clients.guardian_name"],
    ["DROP TABLE client_photos", "table:client_photos"],
    ["DROP INDEX idx_client_photos_org", "index:idx_client_photos_org"],
    ["ALTER TABLE audit_log DISABLE TRIGGER trg_audit_log_chain", "audit-trigger:trg_audit_log_chain"],
    ["DROP TRIGGER trg_audit_log_no_truncate ON audit_log", "audit-trigger:trg_audit_log_no_truncate"],
    ["DROP FUNCTION audit_log_verify(bigint)", "audit-function:audit_log_verify"],
    ["ALTER TABLE clients DROP CONSTRAINT clients_status_check; ALTER TABLE clients ADD CONSTRAINT clients_status_check CHECK (status IN ('Active','Inactive'))", "constraint:clients_status_check"],
    ["ALTER TABLE audit_log DISABLE TRIGGER trg_audit_log_chain; INSERT INTO audit_log(action,target_type) VALUES ('test','test')", "audit:unchained-records"],
  ])("fails closed for %s", async (statement, expected) => {
    await pg.exec("BEGIN");
    try {
      await pg.exec(statement);
      expect((await schemaReadiness(db, folder)).pending).toContain(expected);
    } finally { await pg.exec("ROLLBACK"); }
  });
});
