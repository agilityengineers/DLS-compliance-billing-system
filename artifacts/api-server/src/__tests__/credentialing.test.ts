// artifacts/api-server/src/__tests__/credentialing.test.ts — the credentialing
// registry over HTTP, against a real PostgreSQL (TEST_DATABASE_URL).
//
// End-to-end proof that the registry persists AND that it is not an open write
// surface: the routes run behind the same session/role gate as the rest of the
// API, so the suite signs in before it can read, and a non-Admin is refused
// the toggles that stop claims. Credential evidence is additionally scoped to
// the caller's organization, proved here with two organizations side by side.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { createDb, runMigrations, type DbHandle } from "@workspace/db";
import { seedRequirements } from "@workspace/db/seed";
import { createApp } from "../app";
import { bootstrapPlatform } from "../lib/bootstrap";
import { loadConfig } from "../lib/config";

const TEST_URL = process.env.TEST_DATABASE_URL;

interface ApiResponse<T = any> {
  status: number;
  body: T;
  cookie: string | null;
}

describe.skipIf(!TEST_URL)("credentialing registry api", () => {
  let handle: DbHandle;
  let base = "";
  let server: ReturnType<ReturnType<typeof createApp>["listen"]>;
  const config = loadConfig({ NODE_ENV: "test", SUPER_ADMIN_PASSWORD: "Setup-Owner-2026" });

  let superCookie: string;
  let orgId: string;
  let adminCookie: string;
  let schedulerCookie: string;

  async function api<T = any>(method: string, path: string, body?: unknown, cookie?: string | null): Promise<ApiResponse<T>> {
    const res = await fetch(base + path, {
      method,
      headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let parsed: unknown = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = text;
    }
    const setCookie = res.headers.get("set-cookie");
    return { status: res.status, body: parsed as T, cookie: setCookie ? setCookie.split(";")[0]! : null };
  }

  beforeAll(async () => {
    handle = createDb(TEST_URL!);
    await handle.db.execute(sql`drop schema public cascade; drop schema if exists drizzle cascade; create schema public;`);
    await runMigrations(handle.db);
    await bootstrapPlatform(handle.db, config);
    await seedRequirements((text, params) => handle.pool.query(text, params));

    const app = createApp({ db: handle.db, config, quiet: true });
    server = app.listen(0);
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const address = server.address();
    base = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;

    // The registry is an ORGANIZATION capability: /requirements is gated on
    // the org Admin role, the same way /org is. A Super_Admin reaches it by
    // being in the org, not by outranking it — so the suite creates a real
    // org Admin and a Scheduler through the platform console, exactly as an
    // operator would.
    // The setup password is single-use: nothing opens until it is replaced.
    const superLogin = await api("POST", "/api/auth/login", {
      email: config.superAdminEmail,
      password: "Setup-Owner-2026",
    });
    expect(superLogin.status).toBe(200);
    expect(superLogin.body.mustChangePassword).toBe(true);
    const rotated = await api(
      "POST",
      "/api/auth/change-password",
      { currentPassword: "Setup-Owner-2026", newPassword: "Owner-Registry-2026" },
      superLogin.cookie
    );
    expect(rotated.status).toBe(200);
    superCookie = rotated.cookie!;

    const orgs = await api("GET", "/api/platform/organizations", undefined, superCookie);
    orgId = orgs.body.organizations[0].id;

    adminCookie = await createAndSignIn(orgId, "registry.admin@durablelifeskills.com", "Reggie Admin", "Admin", "Registry-2026-ok");
    schedulerCookie = await createAndSignIn(orgId, "registry.sched@durablelifeskills.com", "Sam Scheduler", "Scheduler", "Schedule-2026-ok");
  });

  /** Create an account in an organization through the platform console. */
  async function createAccount(
    inOrgId: string, email: string, fullName: string, role: string
  ): Promise<{ id: string; temporaryPassword: string }> {
    const created = await api("POST", "/api/platform/users", { orgId: inOrgId, email, fullName, role }, superCookie);
    expect(created.status).toBe(201);
    return { id: created.body.user.id as string, temporaryPassword: created.body.temporaryPassword as string };
  }

  /** Trade an account's temporary password for a session. */
  async function signIn(email: string, temporaryPassword: string, newPassword: string): Promise<string> {
    const first = await api("POST", "/api/auth/login", { email, password: temporaryPassword });
    expect(first.status).toBe(200);
    const changed = await api("POST", "/api/auth/change-password", {
      currentPassword: temporaryPassword, newPassword,
    }, first.cookie);
    expect(changed.status).toBe(200);
    return changed.cookie ?? first.cookie!;
  }

  /** Create an org account, then trade its temporary password for a session. */
  async function createAndSignIn(
    inOrgId: string, email: string, fullName: string, role: string, newPassword: string
  ): Promise<string> {
    const { temporaryPassword } = await createAccount(inOrgId, email, fullName, role);
    return signIn(email, temporaryPassword, newPassword);
  }

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await handle.pool.end();
  });

  describe("the registry is not an open surface", () => {
    it("refuses an anonymous read", async () => {
      const { status } = await api("GET", "/api/requirements");
      expect(status).toBe(401);
    });

    it("refuses an anonymous write", async () => {
      const { status } = await api("PATCH", "/api/requirements/hipaa", { required: false });
      expect(status).toBe(401);
    });
  });

  describe("GET /requirements", () => {
    it("serves the registry in display order to a signed-in caller", async () => {
      const { status, body } = await api("GET", "/api/requirements", undefined, adminCookie);
      expect(status).toBe(200);
      const rows = body as { id: string; sortOrder: number }[];
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.map((r) => r.sortOrder)).toEqual([...rows.map((r) => r.sortOrder)].sort((a, b) => a - b));
    });

    it("round-trips the jsonb columns as real values, not strings", async () => {
      const { body } = await api("GET", "/api/requirements", undefined, adminCookie);
      const qmap = (body as { id: string; source: { kind: string }; appliesTo: string[]; renewsMonths: number | null }[])
        .find((r) => r.id === "qmap")!;
      expect(qmap.source.kind).toBe("training");
      expect(qmap.appliesTo).toEqual(["Field_Staff"]);
      // QMAP registration does not expire — the correction this registry carries.
      expect(qmap.renewsMonths).toBeNull();
    });
  });

  describe("PATCH /requirements/:id", () => {
    it("persists a toggle — the whole point of the registry", async () => {
      const written = await api("PATCH", "/api/requirements/hipaa", { required: false }, adminCookie);
      expect(written.status).toBe(200);

      // Read it back through a fresh request, not the write's own response.
      const { body } = await api("GET", "/api/requirements", undefined, adminCookie);
      const hipaa = (body as { id: string; required: boolean; gating: boolean }[]).find((r) => r.id === "hipaa")!;
      expect(hipaa.required).toBe(false);
      // Gating cannot outlive Required.
      expect(hipaa.gating).toBe(false);

      await api("PATCH", "/api/requirements/hipaa", { required: true, gating: true }, adminCookie);
    });

    it("records a verification sign-off", async () => {
      const { status, body } = await api("PATCH", "/api/requirements/caps_check", {
        verificationStatus: "confirmed",
        verifiedOn: "2026-09-12",
        verifiedBy: "K. Sandoval",
        verificationNote: "Read C.R.S. 26-3.1-111 and confirmed scope with the CAPS Check Unit.",
      }, adminCookie);
      expect(status).toBe(200);
      expect((body as { verificationStatus: string }).verificationStatus).toBe("confirmed");

      const fresh = await api("GET", "/api/requirements", undefined, adminCookie);
      const caps = (fresh.body as { id: string; verifiedBy: string; verifiedOn: string }[])
        .find((r) => r.id === "caps_check")!;
      expect(caps.verifiedBy).toBe("K. Sandoval");
      expect(caps.verifiedOn).toBe("2026-09-12");
    });

    it("refuses a sign-off with nobody behind it", async () => {
      const { status, body } = await api("PATCH", "/api/requirements/tb_screening", {
        verificationStatus: "confirmed",
        verificationNote: "looks fine",
      }, adminCookie);
      expect(status).toBe(400);
      expect(JSON.stringify(body)).toMatch(/who verified it/i);
    });

    it("404s an unknown requirement", async () => {
      const { status } = await api("PATCH", "/api/requirements/not_a_requirement", { required: false }, adminCookie);
      expect(status).toBe(404);
    });

    it("rejects a malformed body", async () => {
      const { status } = await api("PATCH", "/api/requirements/hipaa", { required: "yes please" }, adminCookie);
      expect(status).toBe(400);
    });

    it("leaves fields the caller did not send alone", async () => {
      await api("PATCH", "/api/requirements/cpr_first_aid", { gating: false }, adminCookie);
      const { body } = await api("GET", "/api/requirements", undefined, adminCookie);
      const cpr = (body as { id: string; label: string; renewsMonths: number | null }[])
        .find((r) => r.id === "cpr_first_aid")!;
      expect(cpr.label).toBe("CPR / First Aid");
      expect(cpr.renewsMonths).toBe(24);
      await api("PATCH", "/api/requirements/cpr_first_aid", { gating: true }, adminCookie);
    });

    it("puts every change on the audit trail, with what it was before", async () => {
      const marker = (await handle.pool.query("select coalesce(max(created_at), 'epoch') as at from audit_log")).rows[0].at;
      await api("PATCH", "/api/requirements/qmap", { gating: false }, adminCookie);
      const refused = await api("PATCH", "/api/requirements/qmap", { gating: true }, schedulerCookie);
      expect(refused.status).toBe(403);

      const { rows } = await handle.pool.query(
        `select a.details, u.email from audit_log a join users u on u.id = a.actor_user_id
          where a.action = 'requirements.updated' and a.target_id = 'qmap' and a.created_at > $1`,
        [marker]
      );
      // One entry: the Admin's change. The refused write changed nothing and recorded nothing.
      expect(rows).toHaveLength(1);
      expect(rows[0].email).toBe("registry.admin@durablelifeskills.com");
      expect(rows[0].details.before).toMatchObject({ required: true, gating: true });
      expect(rows[0].details.after).toMatchObject({ required: true, gating: false });

      await api("PATCH", "/api/requirements/qmap", { gating: true }, adminCookie);
    });

    it("will not let a Scheduler change what blocks a claim", async () => {
      if (!schedulerCookie) return; // no scheduler account in this build
      const { status } = await api("PATCH", "/api/requirements/hipaa", { required: false }, schedulerCookie);
      expect(status).toBe(403);
    });
  });

  describe("GET /staff-credentials", () => {
    // A credential row has no organization of its own — it belongs to the
    // organization of the account its staff_id names. So the staff here are
    // real accounts, in two organizations, plus one row that names nobody.
    let vega: string;       // Field_Staff, the first organization
    let price: string;      // Field_Staff, the first organization
    let okafor: string;     // Field_Staff, the other organization
    let otherAdminCookie: string;
    // The old demo staff id: no account behind it, so no organization.
    const nobody = "00000000-0000-4000-a000-000000000003";

    type Row = { staff_id: string; requirement_id: string; status: string; waive_reason: string | null };
    const staffIds = (rows: Row[]) => [...new Set(rows.map((r) => r.staff_id))].sort();

    beforeAll(async () => {
      vega = (await createAccount(orgId, "maria.vega@durablelifeskills.com", "Maria Vega", "Field_Staff")).id;
      price = (await createAccount(orgId, "devon.price@durablelifeskills.com", "Devon Price", "Field_Staff")).id;

      const other = await api("POST", "/api/platform/organizations", { name: "Other Agency" }, superCookie);
      expect(other.status).toBe(201);
      const otherOrgId = other.body.organization.id as string;
      const otherAdmin = await createAccount(otherOrgId, "admin@other-agency.example", "Olive Admin", "Admin");
      otherAdminCookie = await signIn("admin@other-agency.example", otherAdmin.temporaryPassword, "Other-Agency-2026-ok");
      okafor = (await createAccount(otherOrgId, "ngozi.okafor@other-agency.example", "Ngozi Okafor", "Field_Staff")).id;

      await handle.pool.query(
        `insert into staff_credentials (staff_id, requirement_id, status, completed_on, expires_on, waived_by, waive_reason, waived_at)
         values ($1, 'hipaa', 'verified', '2026-01-15', '2027-01-15', null, null, null),
                ($2, 'hipaa', 'in_progress', null, null, null, null, null),
                ($3, 'hipaa', 'verified', '2026-02-01', '2027-02-01', null, null, null),
                ($3, 'cpr_first_aid', 'waived', null, null, $5, 'Other Agency waiver — recertifying next month', now()),
                ($4, 'hipaa', 'verified', '2026-03-01', null, null, null, null)`,
        [vega, price, okafor, nobody, otherAdmin.id]
      );
    });

    it("refuses an anonymous read", async () => {
      const { status } = await api("GET", "/api/staff-credentials");
      expect(status).toBe(401);
    });

    it("narrows to one staff member", async () => {
      const { status, body } = await api("GET", `/api/staff-credentials?staffId=${vega}`, undefined, adminCookie);
      expect(status).toBe(200);
      const rows = body as Row[];
      expect(rows).toHaveLength(1);
      expect(rows[0].staff_id).toBe(vega);
      expect(rows[0].status).toBe("verified");
    });

    it("serves snake_case keys — the shape the engine reads", async () => {
      const { body } = await api("GET", `/api/staff-credentials?staffId=${price}`, undefined, adminCookie);
      const row = (body as Record<string, unknown>[])[0];
      expect(Object.keys(row).sort()).toEqual([
        "completed_on", "expires_on", "note", "requirement_id", "staff_id", "status", "waive_reason", "waived_by",
      ]);
    });

    it("answers a staffId that is not a UUID with a 400, not a server error", async () => {
      // staff_id is a uuid column, so these must be refused before the query:
      // PostgreSQL would reject each one, and the caller would get a 500.
      const malformed = [
        "not-a-uuid",
        "",
        "42",
        `${vega}0`,
        vega.replaceAll("-", ""),
        `${vega}' or '1'='1`,
      ];
      for (const staffId of malformed) {
        const { status, body } = await api(
          "GET", `/api/staff-credentials?staffId=${encodeURIComponent(staffId)}`, undefined, adminCookie
        );
        expect({ staffId, status, body }).toEqual({ staffId, status: 400, body: { error: "Invalid staff id." } });
      }

      // A repeated parameter is not one id either.
      const twice = await api("GET", `/api/staff-credentials?staffId=${vega}&staffId=${price}`, undefined, adminCookie);
      expect(twice.status).toBe(400);
      expect(twice.body).toEqual({ error: "Invalid staff id." });

      // It is the id that is wrong, whoever asks — including a provider
      // account, which has no organization and would otherwise get [].
      const asProvider = await api("GET", "/api/staff-credentials?staffId=not-a-uuid", undefined, superCookie);
      expect(asProvider.status).toBe(400);
    });

    it("still reads a well-formed id in either letter case", async () => {
      const { status, body } = await api(
        "GET", `/api/staff-credentials?staffId=${vega.toUpperCase()}`, undefined, adminCookie
      );
      expect(status).toBe(200);
      expect((body as Row[]).map((r) => r.staff_id)).toEqual([vega]);
    });

    describe("one organization cannot read another's", () => {
      it("serves the whole roster of the caller's organization, and only that", async () => {
        const { status, body } = await api("GET", "/api/staff-credentials", undefined, adminCookie);
        expect(status).toBe(200);
        expect(staffIds(body as Row[])).toEqual([vega, price].sort());
        expect(body).toHaveLength(2);
      });

      it("serves the other organization its own rows, and only those", async () => {
        const { status, body } = await api("GET", "/api/staff-credentials", undefined, otherAdminCookie);
        expect(status).toBe(200);
        expect(staffIds(body as Row[])).toEqual([okafor]);
        expect((body as Row[]).map((r) => r.requirement_id).sort()).toEqual(["cpr_first_aid", "hipaa"]);
      });

      it("keeps the other organization's waiver reasons out of the response", async () => {
        const { body } = await api("GET", "/api/staff-credentials", undefined, adminCookie);
        expect(JSON.stringify(body)).not.toContain(okafor);
        expect(JSON.stringify(body)).not.toContain("Other Agency waiver");
      });

      it("narrows to nothing when asked for another organization's staff member by id", async () => {
        // In both directions: knowing the id is not a way in.
        const fromFirst = await api("GET", `/api/staff-credentials?staffId=${okafor}`, undefined, adminCookie);
        expect(fromFirst.status).toBe(200);
        expect(fromFirst.body).toEqual([]);

        const fromOther = await api("GET", `/api/staff-credentials?staffId=${vega}`, undefined, otherAdminCookie);
        expect(fromOther.status).toBe(200);
        expect(fromOther.body).toEqual([]);
      });

      it("scopes every member the same way, not just the Admin", async () => {
        const { status, body } = await api("GET", "/api/staff-credentials", undefined, schedulerCookie);
        expect(status).toBe(200);
        expect(staffIds(body as Row[])).toEqual([vega, price].sort());
      });

      it("serves a row that names no account to nobody", async () => {
        // The row exists — it is the scoping that hides it, not its absence.
        const stored = await handle.pool.query(`select 1 from staff_credentials where staff_id = $1`, [nobody]);
        expect(stored.rowCount).toBe(1);

        for (const cookie of [adminCookie, otherAdminCookie, superCookie]) {
          const all = await api("GET", "/api/staff-credentials", undefined, cookie);
          expect(staffIds(all.body as Row[])).not.toContain(nobody);
          const one = await api("GET", `/api/staff-credentials?staffId=${nobody}`, undefined, cookie);
          expect(one.status).toBe(200);
          expect(one.body).toEqual([]);
        }
      });

      it("gives a provider account acting as itself no roster at all", async () => {
        // No organization, so no rows — not every organization's rows.
        const { status, body } = await api("GET", "/api/staff-credentials", undefined, superCookie);
        expect(status).toBe(200);
        expect(body).toEqual([]);
      });
    });
  });
});
