// artifacts/api-server/src/__tests__/profiles.test.ts — the person-centered
// profile and its approval, over HTTP against a real PostgreSQL
// (TEST_DATABASE_URL).
//
// The points that matter: a version that has been sent is never edited, so
// what a person approved (or objected to) stays on file; the review link
// opens nothing without the client's date of birth and closes itself after
// too many wrong ones; a guardian reviews when there is one; approval lasts a
// year; and the email carries nothing about the client.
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

describe.skipIf(!TEST_URL)("person-centered profiles", () => {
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
  let fieldCookie: string;
  let clientId: string;
  let guardianClientId: string;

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
    fieldCookie = await createAndSignIn(orgId, "fay.field@durablelifeskills.com", "Field_Staff");

    // The provider makes the capability available, then each Admin turns it on
    // and grants it: schedulers write profiles, field staff read them.
    for (const key of ["clients.profile", "clients.contacts", "clients.authorizations"]) {
      expect((await api("PUT", `/api/platform/features/${key}`, { enabled: true }, superCookie)).status).toBe(200);
      for (const cookie of [adminCookie, otherAdminCookie]) {
        const roles = key === "clients.profile" ? { Scheduler: true, Field_Staff: true } : { Scheduler: true };
        expect((await api("PUT", `/api/org/features/${key}`, { enabled: true, roles }, cookie)).status).toBe(200);
      }
    }

    const client = await api(
      "POST",
      "/api/clients",
      {
        firstName: "Ivy",
        lastName: "Profile",
        dateOfBirth: "1999-04-02",
        email: "ivy@example.test",
        guardianshipStatus: "Not applicable",
        contacts: [{ kind: "case_manager", organization: "Envision", name: "Jordan Lee", serviceType: "Case management", phoneWork: "970-555-0140" }],
        services: [{ service: "Job_Development", startDate: "2026-08-03", endDate: "2027-07-31", approvedUnits: 40, unitBasis: "hour" }],
      },
      adminCookie
    );
    expect(client.status).toBe(201);
    clientId = client.body.client.id;
    const guarded = await api(
      "POST",
      "/api/clients",
      { firstName: "Will", lastName: "Guarded", dateOfBirth: "2003-09-15", guardianshipStatus: "Guardian", guardianName: "Dana Guarded", guardianPhone: "970-555-0180", guardianEmail: "dana@example.test" },
      adminCookie
    );
    guardianClientId = guarded.body.client.id;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await handle.pool.end();
  });


  const content = {
    sections: {
      admire: ["My patience with kids", "I don't hold a grudge"],
      importantTo: ["Spending time with my friends", "Writing down my tasks"],
      hopesDreams: ["Take childhood certification courses", "Travel to Hawaii"],
      supportMe: ["Positive feedback", "Open, honest communication"],
      communicate: ["When I am frustrated I tend to walk off", "When I'm happy I talk a lot"],
    },
    services: [
      {
        service: "Job Development",
        currentSkills: ["Greets customers warmly"],
        developingSkills: ["Filling in an application on my own"],
        abilities: ["Remembers routines after two tries"],
        goals: ["A part-time job at a daycare"],
      },
    ],
    includePhoto: true,
    includeTeam: true,
  };

  /** The token inside the most recent review email to an address. */
  function tokenSentTo(address: string): string {
    const mail = [...transport.sent].reverse().find((m) => m.to === address && m.message.kind === "profile.review_requested");
    const match = mail?.message.text.match(/profile-review\?token=([A-Za-z0-9_-]+)/);
    expect(match).toBeTruthy();
    return match![1]!;
  }

  let versionId: string;

  it("starts with nothing on file, and offers the client's services and reviewer", async () => {
    const res = await api("GET", `/api/clients/${clientId}/profile`, undefined, schedulerCookie);
    expect(res.status).toBe(200);
    expect(res.body.versions).toHaveLength(0);
    expect(res.body.services).toEqual(["Job_Development"]);
    expect(res.body.reviewer).toEqual({ role: "client", name: "Ivy Profile", email: "ivy@example.test" });
    expect(res.body.team).toHaveLength(1);
    const guarded = await api("GET", `/api/clients/${guardianClientId}/profile`, undefined, adminCookie);
    expect(guarded.body.reviewer).toEqual({ role: "guardian", name: "Dana Guarded", email: "dana@example.test" });
    expect((await api("GET", "/api/client-profiles/summary", undefined, adminCookie)).body.profiles).toHaveLength(0);
  });

  it("writes a draft, saves it, and allows only one open version at a time", async () => {
    const started = await api("POST", `/api/clients/${clientId}/profile/versions`, {}, schedulerCookie);
    expect(started.status).toBe(201);
    versionId = started.body.version.id;
    expect(started.body.version).toMatchObject({ versionNumber: 1, status: "draft" });
    expect(started.body.version.content.sections.admire).toEqual([]);

    const saved = await api("PATCH", `/api/clients/${clientId}/profile/versions/${versionId}`, { content }, schedulerCookie);
    expect(saved.status).toBe(200);
    expect(saved.body.version.content.services[0].goals).toEqual(["A part-time job at a daycare"]);

    const second = await api("POST", `/api/clients/${clientId}/profile/versions`, {}, adminCookie);
    expect(second.status).toBe(409);
    expect(second.body.error.code).toBe("PROFILE_VERSION_OPEN");
    // A statement that is blank, or a section that is missing, is refused whole.
    expect((await api("PATCH", `/api/clients/${clientId}/profile/versions/${versionId}`, { content: { ...content, sections: { ...content.sections, admire: [""] } } }, adminCookie)).status).toBe(400);
    expect((await api("PATCH", `/api/clients/${clientId}/profile/versions/${versionId}`, { content: { ...content, sections: {} } }, adminCookie)).status).toBe(400);
  });

  it("keeps the profile to the office: field staff, who have no client records, can neither read nor write it here", async () => {
    expect((await api("GET", `/api/clients/${clientId}/profile`, undefined, fieldCookie)).status).toBe(403);
    expect((await api("PATCH", `/api/clients/${clientId}/profile/versions/${versionId}`, { content }, fieldCookie)).status).toBe(403);
    expect((await api("POST", `/api/clients/${clientId}/profile/versions/${versionId}/approve-in-person`, { approvedByName: "Ivy Profile", approvedByRole: "client" }, fieldCookie)).status).toBe(403);
  });

  it("sends the review link in an email that says nothing about the client, and locks the version", async () => {
    const sent = await api("POST", `/api/clients/${clientId}/profile/versions/${versionId}/send`, { recipientName: "Ivy Profile", recipientEmail: "Ivy@Example.test", recipientRole: "client" }, schedulerCookie);
    expect(sent.status).toBe(200);
    expect(sent.body.version).toMatchObject({ status: "sent", sentToName: "Ivy Profile", sentToRole: "client" });
    expect(sent.body.version.snapshot).toMatchObject({ clientName: "Ivy Profile" });
    expect(sent.body.version.snapshot.team[0]).toMatchObject({ name: "Jordan Lee", organization: "Envision", role: "Case manager" });
    // The memory transport delivers, so the link is not handed back to the sender.
    expect(sent.body.reviewLink).toBeNull();

    const mail = transport.sent.find((m) => m.to === "ivy@example.test" && m.message.kind === "profile.review_requested")!;
    expect(mail.message.phi).toBe(false);
    expect(mail.message.text).not.toMatch(/patience|daycare|1999|Jordan/);
    expect(mail.message.text).toContain("https://portal.example.test/profile-review?token=");

    const edit = await api("PATCH", `/api/clients/${clientId}/profile/versions/${versionId}`, { content }, adminCookie);
    expect(edit.status).toBe(409);
    expect(edit.body.error.code).toBe("PROFILE_VERSION_LOCKED");
    expect((await api("DELETE", `/api/clients/${clientId}/profile/versions/${versionId}`, undefined, adminCookie)).status).toBe(409);
  });

  it("opens nothing without the date of birth, and closes the link after too many wrong ones", async () => {
    const token = tokenSentTo("ivy@example.test");
    const unasked = await api("POST", "/api/profile-review/open", { token });
    expect(unasked.status).toBe(200);
    expect(unasked.body).toEqual({ needsCheck: true, agencyName: expect.any(String), recipientName: "Ivy Profile" });

    for (let i = 0; i < 4; i += 1) {
      const wrong = await api("POST", "/api/profile-review/open", { token, dateOfBirth: "2000-01-01" });
      expect(wrong.status).toBe(403);
      expect(wrong.body.error.code).toBe("REVIEW_CHECK_FAILED");
    }
    const fifth = await api("POST", "/api/profile-review/open", { token, dateOfBirth: "2000-01-01" });
    expect(fifth.body.error.code).toBe("REVIEW_LINK_LOCKED");
    // Even the right answer no longer opens it.
    const late = await api("POST", "/api/profile-review/open", { token, dateOfBirth: "1999-04-02" });
    expect(late.status).toBe(410);
    expect((await api("POST", "/api/profile-review/open", { token: "not-a-real-token-at-all" })).status).toBe(404);
  });

  it("lets the reviewer read the profile through a fresh link and ask for changes, which ends that version", async () => {
    const resent = await api("POST", `/api/clients/${clientId}/profile/versions/${versionId}/send`, { recipientName: "Ivy Profile", recipientEmail: "ivy@example.test", recipientRole: "client" }, adminCookie);
    expect(resent.status).toBe(200);
    const token = tokenSentTo("ivy@example.test");

    const opened = await api("POST", "/api/profile-review/open", { token, dateOfBirth: "1999-04-02" });
    expect(opened.status).toBe(200);
    expect(opened.body).toMatchObject({ needsCheck: false, clientName: "Ivy Profile", recipientRole: "client", versionNumber: 1 });
    expect(opened.body.content.sections.hopesDreams).toContain("Travel to Hawaii");
    expect(opened.body.team[0].name).toBe("Jordan Lee");

    expect((await api("POST", "/api/profile-review/respond", { token, dateOfBirth: "1999-04-02", decision: "request_changes" })).status).toBe(400);
    expect((await api("POST", "/api/profile-review/respond", { token, dateOfBirth: "1990-01-01", decision: "approve", signatureName: "Ivy Profile" })).status).toBe(403);
    const before = transport.sent.length;
    const asked = await api("POST", "/api/profile-review/respond", { token, dateOfBirth: "1999-04-02", decision: "request_changes", changeRequest: "Please add that I love cooking." });
    expect(asked.status).toBe(200);
    expect(asked.body.status).toBe("changes_requested");
    // The link is spent, and whoever sent it hears about it without the client being named.
    expect((await api("POST", "/api/profile-review/open", { token, dateOfBirth: "1999-04-02" })).status).toBe(410);
    const notice = transport.sent.slice(before).find((m) => m.message.kind === "profile.review_answered")!;
    expect(notice.to).toBe("lisa.staff@durablelifeskills.com");
    expect(notice.message.text).not.toMatch(/Ivy|cooking/);

    const state = await api("GET", `/api/clients/${clientId}/profile`, undefined, adminCookie);
    expect(state.body.versions[0]).toMatchObject({ status: "changes_requested", changeRequest: "Please add that I love cooking." });
  });

  it("revises as a new version, keeps the old one as it was, and records an approval through the link for a year", async () => {
    const revision = await api("POST", `/api/clients/${clientId}/profile/versions`, {}, schedulerCookie);
    expect(revision.status).toBe(201);
    expect(revision.body.version).toMatchObject({ versionNumber: 2, status: "draft" });
    // It starts from what the last version said.
    expect(revision.body.version.content.sections.admire).toEqual(content.sections.admire);
    const v2 = revision.body.version.id as string;
    const revised = { ...content, sections: { ...content.sections, hopesDreams: [...content.sections.hopesDreams, "Cooking"] } };
    expect((await api("PATCH", `/api/clients/${clientId}/profile/versions/${v2}`, { content: revised }, schedulerCookie)).status).toBe(200);
    expect((await api("POST", `/api/clients/${clientId}/profile/versions/${v2}/send`, { recipientName: "Ivy Profile", recipientEmail: "ivy@example.test", recipientRole: "client" }, schedulerCookie)).status).toBe(200);

    const token = tokenSentTo("ivy@example.test");
    expect((await api("POST", "/api/profile-review/respond", { token, dateOfBirth: "1999-04-02", decision: "approve" })).status).toBe(400);
    const approved = await api("POST", "/api/profile-review/respond", { token, dateOfBirth: "1999-04-02", decision: "approve", signatureName: "Ivy Profile" });
    expect(approved.status).toBe(200);
    // A second answer to the same link is refused.
    expect((await api("POST", "/api/profile-review/respond", { token, dateOfBirth: "1999-04-02", decision: "request_changes", changeRequest: "Wait" })).status).toBe(410);

    const state = await api("GET", `/api/clients/${clientId}/profile`, undefined, adminCookie);
    const [latest, first] = state.body.versions;
    expect(latest).toMatchObject({ versionNumber: 2, status: "approved", approvalMethod: "link", approvedByName: "Ivy Profile", approvedByRole: "client", clientAcknowledged: null });
    expect(latest.reviewDueOn).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(Date.parse(latest.reviewDueOn) - Date.now()).toBeGreaterThan(360 * 86_400_000);
    expect(first).toMatchObject({ versionNumber: 1, status: "changes_requested" });
    expect(first.content.sections.hopesDreams).not.toContain("Cooking");

    const summary = await api("GET", "/api/client-profiles/summary", undefined, schedulerCookie);
    const mine = summary.body.profiles.find((p: any) => p.clientId === clientId);
    expect(mine.latest).toMatchObject({ versionNumber: 2, status: "approved" });
    expect(mine.approved.reviewDueOn).toBe(latest.reviewDueOn);
  });

  it("takes a guardian's approval in person, with the client's acknowledgement, and a signed paper copy", async () => {
    const started = await api("POST", `/api/clients/${guardianClientId}/profile/versions`, { content }, adminCookie);
    const v1 = started.body.version.id as string;
    // Withdrawn after sending, the version is a draft again and its link is dead.
    await api("POST", `/api/clients/${guardianClientId}/profile/versions/${v1}/send`, { recipientName: "Dana Guarded", recipientEmail: "dana@example.test", recipientRole: "guardian" }, adminCookie);
    const token = tokenSentTo("dana@example.test");
    const withdrawn = await api("POST", `/api/clients/${guardianClientId}/profile/versions/${v1}/withdraw`, {}, adminCookie);
    expect(withdrawn.body.version.status).toBe("draft");
    expect((await api("POST", "/api/profile-review/open", { token, dateOfBirth: "2003-09-15" })).status).toBe(410);

    const inPerson = await api("POST", `/api/clients/${guardianClientId}/profile/versions/${v1}/approve-in-person`, { approvedByName: "Dana Guarded", approvedByRole: "guardian", clientAcknowledged: true }, schedulerCookie);
    expect(inPerson.status).toBe(200);
    expect(inPerson.body.version).toMatchObject({ status: "approved", approvalMethod: "in_person", approvedByRole: "guardian", clientAcknowledged: true });
    expect((await api("POST", `/api/clients/${guardianClientId}/profile/versions/${v1}/approve-in-person`, { approvedByName: "Dana Guarded", approvedByRole: "guardian" }, adminCookie)).status).toBe(409);

    // Next year's version, approved on paper.
    const next = await api("POST", `/api/clients/${guardianClientId}/profile/versions`, {}, adminCookie);
    const v2 = next.body.version.id as string;
    const paper = await upload(
      `/api/clients/${guardianClientId}/profile/versions/${v2}/approve-paper?${query({ fileName: "signed.pdf", approvedByName: "Dana Guarded", approvedByRole: "guardian", clientAcknowledged: "true" })}`,
      PDF,
      "application/pdf",
      adminCookie
    );
    expect(paper.status).toBe(200);
    expect(paper.body.version).toMatchObject({ versionNumber: 2, status: "approved", approvalMethod: "paper", clientAcknowledged: true });
    expect(paper.body.version.signedFileId).toEqual(expect.any(String));
    const copy = await fetch(`${base}/api/clients/${guardianClientId}/profile/versions/${v2}/signed-copy`, { headers: { cookie: schedulerCookie } });
    expect(copy.status).toBe(200);
    expect(new Uint8Array(await copy.arrayBuffer())).toEqual(PDF);
    expect((await upload(`/api/clients/${guardianClientId}/profile/versions/${v2}/approve-paper?${query({ fileName: "x.html", approvedByName: "Dana", approvedByRole: "guardian" })}`, PDF, "text/html", adminCookie)).status).toBe(400);
  });

  it("stays inside the organization and behind its switch, and audits each step without the profile's words", async () => {
    expect((await api("GET", `/api/clients/${clientId}/profile`, undefined, otherAdminCookie)).status).toBe(404);
    expect((await api("POST", `/api/clients/${clientId}/profile/versions`, {}, otherAdminCookie)).status).toBe(404);
    expect((await api("GET", "/api/client-profiles/summary", undefined, otherAdminCookie)).body.profiles).toHaveLength(0);

    expect((await api("PUT", "/api/platform/features/clients.profile", { enabled: false }, superCookie)).status).toBe(200);
    try {
      expect((await api("GET", `/api/clients/${clientId}/profile`, undefined, adminCookie)).status).toBe(403);
      expect((await api("GET", `/api/clients/${clientId}`, undefined, adminCookie)).status).toBe(200);
    } finally {
      await api("PUT", "/api/platform/features/clients.profile", { enabled: true }, superCookie);
    }

    const audit = await api("GET", "/api/org/audit?limit=300", undefined, adminCookie);
    const entries = audit.body.entries.filter((e: any) => String(e.action).startsWith("client.profile"));
    const actions = new Set(entries.map((e: any) => e.action));
    for (const action of ["client.profile_draft_started", "client.profile_draft_saved", "client.profile_sent", "client.profile_review_locked", "client.profile_changes_requested", "client.profile_approved", "client.profile_withdrawn"]) {
      expect(actions.has(action)).toBe(true);
    }
    expect(JSON.stringify(entries)).not.toMatch(/patience|daycare|cooking|Hawaii/i);
  });
});
