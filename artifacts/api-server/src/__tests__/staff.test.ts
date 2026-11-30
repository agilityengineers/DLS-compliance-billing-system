// artifacts/api-server/src/__tests__/staff.test.ts — adding staff and keeping
// what the agency must know about them, over HTTP against a real PostgreSQL
// (TEST_DATABASE_URL).
//
// The points that matter: a person added here signs in with their username
// and not with their email; the profile is saved with the account or not at
// all; a document filed against a requirement becomes that requirement's
// evidence, with its expiry date; and none of it leaves the organization.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { createDb, runMigrations, type DbHandle } from "@workspace/db";
import { createApp } from "../app";
import { bootstrapPlatform } from "../lib/bootstrap";
import { loadConfig } from "../lib/config";
import { Mailer, MemoryTransport } from "../lib/mail";

const TEST_URL = process.env.TEST_DATABASE_URL;

interface ApiResponse<T = any> {
  status: number;
  body: T;
  cookie: string | null;
  headers: Headers;
}

const PDF = new TextEncoder().encode("%PDF-1.4 test document");

describe.skipIf(!TEST_URL)("staff onboarding", () => {
  let handle: DbHandle;
  let base = "";
  let server: ReturnType<ReturnType<typeof createApp>["listen"]>;
  const transport = new MemoryTransport();
  const config = loadConfig({
    NODE_ENV: "test",
    SUPER_ADMIN_PASSWORD: "Setup-Owner-2026",
    APP_BASE_URL: "https://portal.example.test",
    CRON_SECRET: "cron-secret-for-tests",
  });

  let superCookie: string;
  let adminCookie: string;
  let schedulerCookie: string;
  let otherAdminCookie: string;
  let staffId: string;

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
    return { status: res.status, body: parsed as T, cookie: setCookie ? setCookie.split(";")[0]! : null, headers: res.headers };
  }

  async function upload(path: string, bytes: Uint8Array, contentType: string, cookie: string): Promise<ApiResponse> {
    const res = await fetch(base + path, { method: "POST", headers: { "content-type": contentType, cookie }, body: bytes });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null, cookie: null, headers: res.headers };
  }

  const query = (meta: Record<string, string>) => new URLSearchParams(meta).toString();

  async function createAndSignIn(org: string, email: string, role: string): Promise<string> {
    const created = await api("POST", "/api/platform/users", { orgId: org, email, fullName: "Someone", role }, superCookie);
    expect(created.status).toBe(201);
    const temporaryPassword = created.body.temporaryPassword as string;
    const first = await api("POST", "/api/auth/login", { email, password: temporaryPassword });
    expect(first.status).toBe(200);
    const changed = await api("POST", "/api/auth/change-password", { currentPassword: temporaryPassword, newPassword: "Staff-2026-ok!" }, first.cookie);
    expect(changed.status).toBe(200);
    return changed.cookie ?? first.cookie!;
  }

  beforeAll(async () => {
    handle = createDb(TEST_URL!);
    await handle.db.execute(sql`drop schema public cascade; drop schema if exists drizzle cascade; create schema public;`);
    await runMigrations(handle.db);
    await bootstrapPlatform(handle.db, config);
    const app = createApp({ db: handle.db, config, quiet: true, mailer: new Mailer(handle.db, config, transport) });
    server = app.listen(0);
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const address = server.address();
    base = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;

    const superLogin = await api("POST", "/api/auth/login", { email: config.superAdminEmail, password: "Setup-Owner-2026" });
    const rotated = await api("POST", "/api/auth/change-password", { currentPassword: "Setup-Owner-2026", newPassword: "Owner-Staff-2026" }, superLogin.cookie);
    superCookie = rotated.cookie!;
    const orgs = await api("GET", "/api/platform/organizations", undefined, superCookie);
    const orgId = orgs.body.organizations[0].id as string;
    const other = await api("POST", "/api/platform/organizations", { name: "Other Agency", slug: "other-agency" }, superCookie);

    adminCookie = await createAndSignIn(orgId, "lisa.staff@durablelifeskills.com", "Admin");
    schedulerCookie = await createAndSignIn(orgId, "sam.staff@durablelifeskills.com", "Scheduler");
    otherAdminCookie = await createAndSignIn(other.body.organization.id, "ann.staff@example.test", "Admin");
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await handle.pool.end();
  });

  const newHire = {
    fullName: "Garnet Rivers",
    username: "GRivers",
    email: "garnet.rivers@example.test",
    hireDate: "2026-11-16",
    jobTitle: "Direct Support Professional",
    phone: "970-555-0170",
    hadPriorRelias: true,
    priorReliasEmployer: "Mountain Valley Supports",
    availability: {
      days: {
        mon: { available: true, start: "08:00", end: "16:00" },
        tue: { available: true, start: "08:00", end: "16:00" },
        sat: { available: false, start: "", end: "" },
      },
      notes: "No Sundays.",
    },
  };

  it("adds a person with their profile, invites them, and names the username in the invitation", async () => {
    const before = transport.sent.length;
    const res = await api("POST", "/api/staff", newHire, adminCookie);
    expect(res.status).toBe(201);
    staffId = res.body.staff.user.id;
    expect(res.body.staff.user).toMatchObject({ fullName: "Garnet Rivers", username: "grivers", email: "garnet.rivers@example.test", role: "Field_Staff", mustChangePassword: true });
    expect(res.body.staff.profile).toMatchObject({
      hireDate: "2026-11-16",
      jobTitle: "Direct Support Professional",
      hadPriorRelias: true,
      priorReliasEmployer: "Mountain Valley Supports",
      reliasTransferredOn: null,
    });
    expect(res.body.staff.profile.availability.days.mon).toEqual({ available: true, start: "08:00", end: "16:00" });
    expect(res.body.temporaryPassword).toEqual(expect.any(String));

    const invite = transport.sent.slice(before).find((m) => m.to === "garnet.rivers@example.test");
    expect(invite?.message.kind).toBe("account.invite");
    expect(invite?.message.text).toContain("Your username is grivers");
  });

  it("signs the person in with the username, and not with the email", async () => {
    const created = await api("POST", "/api/staff", { fullName: "Uma Name", username: "uma.name", email: "uma.name@example.test" }, adminCookie);
    expect(created.status).toBe(201);
    const password = created.body.temporaryPassword as string;

    const byEmail = await api("POST", "/api/auth/login", { email: "uma.name@example.test", password });
    expect(byEmail.status).toBe(401);
    expect(byEmail.body.error.code).toBe("INVALID_CREDENTIALS");

    const byUsername = await api("POST", "/api/auth/login", { email: "Uma.Name", password });
    expect(byUsername.status).toBe(200);
    expect(byUsername.body.mustChangePassword).toBe(true);

    // An account that was never given a username still signs in with its email.
    const admin = await api("POST", "/api/auth/login", { email: "lisa.staff@durablelifeskills.com", password: "Staff-2026-ok!" });
    expect(admin.status).toBe(200);
  });

  it("refuses a username that is taken, malformed or an email address, and adds nobody when it does", async () => {
    const taken = await api("POST", "/api/staff", { fullName: "Second Garnet", username: "grivers", email: "second@example.test" }, adminCookie);
    expect(taken.status).toBe(409);
    expect(taken.body.error.code).toBe("USERNAME_TAKEN");
    for (const username of ["ab", "has space", "me@example.test", ".dot"]) {
      const bad = await api("POST", "/api/staff", { fullName: "Bad Name", username, email: "bad.name@example.test" }, adminCookie);
      expect(bad.status).toBe(400);
    }
    // "Yes" to earlier Relias training needs the employer to ask Relias about.
    const noEmployer = await api("POST", "/api/staff", { fullName: "No Employer", username: "noemployer", email: "no.employer@example.test", hadPriorRelias: true }, adminCookie);
    expect(noEmployer.status).toBe(400);
    const all = await api("GET", "/api/staff", undefined, adminCookie);
    const emails = all.body.staff.map((s: any) => s.user.email);
    expect(emails).not.toContain("second@example.test");
    expect(emails).not.toContain("bad.name@example.test");
    expect(emails).not.toContain("no.employer@example.test");
  });

  it("edits the profile, records the Relias transfer, and gives an older account its first profile", async () => {
    const edited = await api("PATCH", `/api/staff/${staffId}`, { jobTitle: "Job Coach", reliasTransferredOn: "2026-11-20", phone: "" }, adminCookie);
    expect(edited.status).toBe(200);
    expect(edited.body.staff.profile).toMatchObject({ jobTitle: "Job Coach", reliasTransferredOn: "2026-11-20", phone: null, hireDate: "2026-11-16" });

    // Saying "no earlier training" after all clears the employer and the transfer date with it.
    const none = await api("PATCH", `/api/staff/${staffId}`, { hadPriorRelias: false }, adminCookie);
    expect(none.body.staff.profile).toMatchObject({ hadPriorRelias: false, priorReliasEmployer: null, reliasTransferredOn: null });

    const all = await api("GET", "/api/staff", undefined, adminCookie);
    const scheduler = all.body.staff.find((s: any) => s.user.email === "sam.staff@durablelifeskills.com");
    expect(scheduler.profile).toBeNull();
    const first = await api("PATCH", `/api/staff/${scheduler.user.id}`, { hireDate: "2025-02-03", username: "sam.sched" }, adminCookie);
    expect(first.status).toBe(200);
    expect(first.body.staff.profile.hireDate).toBe("2025-02-03");
    expect(first.body.staff.user.username).toBe("sam.sched");
  });

  it("turns a driver's license and an insurance card into credential evidence with their expiry dates", async () => {
    const license = await upload(
      `/api/staff/${staffId}/documents?${query({ fileName: "license.pdf", label: "Driver's license", requirementId: "drivers_license", documentNumber: "12-345-6789", expiresOn: "2029-05-01" })}`,
      PDF,
      "application/pdf",
      adminCookie
    );
    expect(license.status).toBe(201);
    expect(license.body.document).toMatchObject({ label: "Driver's license", requirementId: "drivers_license", expiresOn: "2029-05-01", sizeBytes: PDF.length });

    const insurance = await upload(
      `/api/staff/${staffId}/documents?${query({ fileName: "card.pdf", label: "Auto insurance", requirementId: "auto_insurance", issuedOn: "2026-10-01", expiresOn: "2027-04-01" })}`,
      PDF,
      "application/pdf",
      adminCookie
    );
    expect(insurance.status).toBe(201);
    const credentials = insurance.body.staff.credentials;
    expect(credentials.find((c: any) => c.requirement_id === "drivers_license")).toMatchObject({ status: "verified", expires_on: "2029-05-01", staff_id: staffId });
    expect(credentials.find((c: any) => c.requirement_id === "auto_insurance")).toMatchObject({ status: "verified", completed_on: "2026-10-01", expires_on: "2027-04-01" });

    // The renewed card replaces the date; removing it falls back to the older card, and removing both clears the evidence.
    const renewed = await upload(
      `/api/staff/${staffId}/documents?${query({ fileName: "card-2027.pdf", label: "Auto insurance", requirementId: "auto_insurance", expiresOn: "2027-10-01" })}`,
      PDF,
      "application/pdf",
      adminCookie
    );
    expect(renewed.body.staff.credentials.find((c: any) => c.requirement_id === "auto_insurance").expires_on).toBe("2027-10-01");
    const afterRemoval = await api("DELETE", `/api/staff/${staffId}/documents/${renewed.body.document.id}`, undefined, adminCookie);
    expect(afterRemoval.body.staff.credentials.find((c: any) => c.requirement_id === "auto_insurance").expires_on).toBe("2027-04-01");
    const cleared = await api("DELETE", `/api/staff/${staffId}/documents/${insurance.body.document.id}`, undefined, adminCookie);
    expect(cleared.body.staff.credentials.find((c: any) => c.requirement_id === "auto_insurance")).toBeUndefined();
    expect(cleared.body.staff.documents).toHaveLength(1);

    const download = await fetch(`${base}/api/staff/${staffId}/documents/${license.body.document.id}/content`, { headers: { cookie: adminCookie } });
    expect(download.status).toBe(200);
    expect(download.headers.get("content-disposition")).toContain("attachment");
    expect(new Uint8Array(await download.arrayBuffer())).toEqual(PDF);
  });

  it("refuses what the folder does not take", async () => {
    const meta = { fileName: "x.pdf", label: "Driver's license" };
    expect((await upload(`/api/staff/${staffId}/documents?${query(meta)}`, PDF, "text/html", adminCookie)).status).toBe(400);
    expect((await upload(`/api/staff/${staffId}/documents?${query(meta)}`, new Uint8Array(), "application/pdf", adminCookie)).status).toBe(400);
    expect((await upload(`/api/staff/${staffId}/documents?${query({ ...meta, requirementId: "no_such_requirement" })}`, PDF, "application/pdf", adminCookie)).status).toBe(400);
    expect((await upload(`/api/staff/${staffId}/documents?${query({ ...meta, issuedOn: "2026-05-01", expiresOn: "2026-04-01" })}`, PDF, "application/pdf", adminCookie)).status).toBe(400);
  });

  it("records evidence by hand, requires a reason for a waiver, and removes it again", async () => {
    const recorded = await api("PUT", `/api/staff/${staffId}/credentials/background_check`, { status: "verified", completedOn: "2026-11-10" }, adminCookie);
    expect(recorded.status).toBe(200);
    expect(recorded.body.staff.credentials.find((c: any) => c.requirement_id === "background_check")).toMatchObject({ status: "verified", completed_on: "2026-11-10", expires_on: null });

    expect((await api("PUT", `/api/staff/${staffId}/credentials/tb_screening`, { status: "waived" }, adminCookie)).status).toBe(400);
    const waived = await api("PUT", `/api/staff/${staffId}/credentials/tb_screening`, { status: "waived", waiveReason: "Office role, no client contact." }, adminCookie);
    expect(waived.body.staff.credentials.find((c: any) => c.requirement_id === "tb_screening")).toMatchObject({ status: "waived", waive_reason: "Office role, no client contact." });

    const removed = await api("PUT", `/api/staff/${staffId}/credentials/tb_screening`, { status: "not_started" }, adminCookie);
    expect(removed.body.staff.credentials.find((c: any) => c.requirement_id === "tb_screening")).toBeUndefined();
    expect((await api("PUT", `/api/staff/${staffId}/credentials/no_such_requirement`, { status: "verified" }, adminCookie)).status).toBe(404);
  });

  it("shows whoever schedules the availability and nothing else, and keeps the rest to Admins", async () => {
    const availability = await api("GET", "/api/staff/availability", undefined, schedulerCookie);
    expect(availability.status).toBe(200);
    const garnet = availability.body.staff.find((s: any) => s.id === staffId);
    expect(garnet).toMatchObject({ fullName: "Garnet Rivers", jobTitle: "Job Coach" });
    expect(garnet.availability.notes).toBe("No Sundays.");
    expect(Object.keys(garnet).sort()).toEqual(["availability", "fullName", "id", "jobTitle", "role"]);

    // Credential statuses and dates are readable by any member, for claim readiness — and only their own organization's.
    const evidence = await api("GET", "/api/staff/credentials", undefined, schedulerCookie);
    expect(evidence.status).toBe(200);
    expect(evidence.body.credentials.map((c: any) => c.requirement_id).sort()).toEqual(["background_check", "drivers_license"]);
    expect((await api("GET", "/api/staff/credentials", undefined, otherAdminCookie)).body.credentials).toHaveLength(0);

    expect((await api("GET", "/api/staff", undefined, schedulerCookie)).status).toBe(403);
    expect((await api("GET", `/api/staff/${staffId}`, undefined, schedulerCookie)).status).toBe(403);
    expect((await api("POST", "/api/staff", { fullName: "Nope", username: "nope", email: "nope@example.test" }, schedulerCookie)).status).toBe(403);
  });

  it("keeps everything inside one organization, and audits without the documents", async () => {
    expect((await api("GET", `/api/staff/${staffId}`, undefined, otherAdminCookie)).status).toBe(404);
    expect((await api("PATCH", `/api/staff/${staffId}`, { jobTitle: "Elsewhere" }, otherAdminCookie)).status).toBe(404);
    expect((await api("PUT", `/api/staff/${staffId}/credentials/background_check`, { status: "failed" }, otherAdminCookie)).status).toBe(404);
    const elsewhere = await api("GET", "/api/staff", undefined, otherAdminCookie);
    expect(elsewhere.body.staff.map((s: any) => s.user.email)).toEqual(["ann.staff@example.test"]);
    expect((await api("GET", "/api/staff/availability", undefined, otherAdminCookie)).body.staff).toHaveLength(1);

    const audit = await api("GET", "/api/org/audit?limit=200", undefined, adminCookie);
    const actions = new Set(audit.body.entries.map((e: any) => e.action));
    for (const action of ["staff.added", "staff.profile_updated", "staff.document_added", "staff.document_removed", "staff.credential_recorded"]) {
      expect(actions.has(action)).toBe(true);
    }
    expect(JSON.stringify(audit.body.entries.filter((e: any) => e.action.startsWith("staff.document")))).not.toMatch(/12-345-6789|license\.pdf/);
  });
});
