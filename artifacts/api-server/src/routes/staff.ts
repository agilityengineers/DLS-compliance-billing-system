// Staff — adding a person to the agency and keeping what the agency must
// know about them. Admin only, behind `staff.credentials`.
//
//   POST /staff                              the account, the profile and the
//                                            invitation, in one step
//   GET  /staff, /staff/:id                  everyone, or one person, with the
//                                            profile, the documents on file
//                                            and the credential evidence
//   PATCH /staff/:id                         hire date, job title, phone,
//                                            availability, the Relias answers,
//                                            and the username
//   POST|GET|DELETE /staff/:id/documents…    driver's license, auto insurance
//                                            card, licenses, certificates
//   PUT  /staff/:id/credentials/:reqId       evidence recorded by hand (a
//                                            background check, a TB screening)
//   GET  /staff/availability                 who can work when, for whoever
//                                            schedules (schedule.board)
//   GET  /staff/credentials                  the organization's credential
//                                            evidence, for any signed-in member
//
// A document filed against a credentialing requirement IS that requirement's
// evidence: storing it writes the staff_credentials row the engine reads, with
// the document's expiry date. That one date then drives the staff screen,
// claim readiness and the renewal reminders, so there is nothing to keep in
// step by hand.
//
// Audit entries name what changed, never the contents of a document.
import { Router, raw, type IRouter } from "express";
import { and, asc, desc, eq, inArray } from "drizzle-orm";
import { z } from "zod/v4";
import {
  CREDENTIAL_STATUSES,
  STAFF_DOCUMENT_CONTENT_TYPES,
  STAFF_DOCUMENT_MAX_BYTES,
  WEEK_DAYS,
  requirementsTable,
  staffCredentialsTable,
  staffDocumentsTable,
  staffProfilesTable,
  usersTable,
  type Db,
  type DbOrTx,
  type StaffAvailability,
  type StaffCredentialRow,
  type StaffDocumentRow,
  type StaffProfileRow,
  type User,
} from "@workspace/db";
import { agencyTodayIso } from "@workspace/time";
import { recordAudit } from "../lib/audit";
import type { AppConfig } from "../lib/config";
import { badRequest, notFound } from "../lib/errors";
import { sendInvite } from "../lib/invites";
import type { Mailer } from "../lib/mail";
import { createUserAccount, findUserById, toPublicUser, updateUserAccount } from "../lib/users";
import { actorOf, requireAuth, requireAuthContext, requireFeature, requireOrgId, requireRole } from "../middlewares/auth";

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD.");
const optionalDate = z.union([z.literal(""), isoDate]).optional();
const optionalText = (max: number) => z.string().trim().max(max).optional();
const clockTime = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Use HH:MM.");

const DayAvailabilityBody = z
  .object({ available: z.boolean(), start: z.union([z.literal(""), clockTime]), end: z.union([z.literal(""), clockTime]) })
  .refine((d) => !d.available || !d.start || !d.end || d.end > d.start, "The end of the day must be after its start.");

const AvailabilityBody = z.object({
  days: z.partialRecord(z.enum(WEEK_DAYS), DayAvailabilityBody),
  notes: z.string().trim().max(1000).default(""),
});

/** What the agency records about the person, on top of the account. */
const ProfileFields = z.object({
  hireDate: optionalDate,
  jobTitle: optionalText(120),
  phone: optionalText(40),
  /** null = not asked yet. */
  hadPriorRelias: z.boolean().nullable().optional(),
  priorReliasEmployer: optionalText(200),
  reliasTransferredOn: optionalDate,
  availability: AvailabilityBody.nullable().optional(),
});

const StaffBody = ProfileFields.extend({
  fullName: z.string().trim().min(1).max(120),
  /** What the person signs in with. Required here: staff do not sign in with their email. */
  username: z.string().trim().min(1).max(64),
  /** Where the invitation and the renewal reminders go. */
  email: z.email(),
  role: z.enum(["Admin", "Scheduler", "Field_Staff"]).default("Field_Staff"),
});

const StaffPatch = ProfileFields.extend({
  fullName: z.string().trim().min(1).max(120).optional(),
  username: z.string().trim().min(1).max(64).optional(),
});

const DocumentMeta = z.object({
  fileName: z.string().trim().min(1).max(200),
  label: z.string().trim().min(1).max(120),
  requirementId: optionalText(80),
  documentNumber: optionalText(80),
  issuedOn: optionalDate,
  expiresOn: optionalDate,
  notes: optionalText(2000),
});

const CredentialBody = z
  .object({
    status: z.enum(CREDENTIAL_STATUSES),
    completedOn: optionalDate,
    expiresOn: optionalDate,
    note: optionalText(1000),
    waiveReason: optionalText(500),
  })
  .refine((c) => c.status !== "waived" || (c.waiveReason ?? "").length > 0, "A waiver needs a reason.");

const blankToNull = (v: string | undefined): string | null => (v === undefined || v === "" ? null : v);
const patchText = (v: string | undefined): string | null | undefined => (v === undefined ? undefined : v === "" ? null : v);

function definedOnly<T extends Record<string, unknown>>(values: T): Partial<T> {
  return Object.fromEntries(Object.entries(values).filter(([, v]) => v !== undefined)) as Partial<T>;
}

export function toProfileJson(p: StaffProfileRow) {
  return {
    hireDate: p.hireDate,
    jobTitle: p.jobTitle,
    phone: p.phone,
    hadPriorRelias: p.hadPriorRelias,
    priorReliasEmployer: p.priorReliasEmployer,
    reliasTransferredOn: p.reliasTransferredOn,
    availability: p.availability,
    updatedAt: p.updatedAt.toISOString(),
  };
}

/** The document's record without its bytes; those come from /content. */
export function toDocumentJson(d: Omit<StaffDocumentRow, "content">) {
  return {
    id: d.id,
    userId: d.userId,
    requirementId: d.requirementId,
    label: d.label,
    documentNumber: d.documentNumber,
    issuedOn: d.issuedOn,
    expiresOn: d.expiresOn,
    fileName: d.fileName,
    contentType: d.contentType,
    sizeBytes: d.sizeBytes,
    notes: d.notes,
    createdAt: d.createdAt.toISOString(),
  };
}

/** The engine's own shape (snake_case), so the staff screen can hand it straight to the evaluation. */
export function toCredentialJson(c: StaffCredentialRow) {
  return {
    staff_id: c.staffId,
    requirement_id: c.requirementId,
    status: c.status,
    completed_on: c.completedOn,
    expires_on: c.expiresOn,
    note: c.note,
    waived_by: c.waivedBy,
    waive_reason: c.waiveReason,
  };
}

const documentColumns = {
  id: staffDocumentsTable.id,
  orgId: staffDocumentsTable.orgId,
  userId: staffDocumentsTable.userId,
  requirementId: staffDocumentsTable.requirementId,
  label: staffDocumentsTable.label,
  documentNumber: staffDocumentsTable.documentNumber,
  issuedOn: staffDocumentsTable.issuedOn,
  expiresOn: staffDocumentsTable.expiresOn,
  fileName: staffDocumentsTable.fileName,
  contentType: staffDocumentsTable.contentType,
  sizeBytes: staffDocumentsTable.sizeBytes,
  notes: staffDocumentsTable.notes,
  uploadedByUserId: staffDocumentsTable.uploadedByUserId,
  createdAt: staffDocumentsTable.createdAt,
  updatedAt: staffDocumentsTable.updatedAt,
};

function profileValues(body: z.infer<typeof ProfileFields>, mode: "create" | "patch") {
  const text = mode === "create" ? blankToNull : patchText;
  const unsent = mode === "create" ? null : undefined;
  // "No earlier Relias training" leaves no employer to transfer it from.
  const noPriorRelias = body.hadPriorRelias === false;
  return {
    hireDate: text(body.hireDate),
    jobTitle: text(body.jobTitle),
    phone: text(body.phone),
    hadPriorRelias: body.hadPriorRelias === undefined ? unsent : body.hadPriorRelias,
    priorReliasEmployer: noPriorRelias ? null : text(body.priorReliasEmployer),
    reliasTransferredOn: noPriorRelias ? null : text(body.reliasTransferredOn),
    availability: body.availability === undefined ? unsent : (body.availability as StaffAvailability | null),
  };
}

function requirePriorEmployer(hadPriorRelias: boolean | null | undefined, employer: string | null | undefined) {
  if (hadPriorRelias === true && !employer) {
    throw badRequest("Name the employer the earlier Relias training was with, so the agency can ask Relias to transfer it.");
  }
}

/** A safe file name for a Content-Disposition header: ASCII, no quotes or path. */
function dispositionName(name: string): string {
  const cleaned = name.replace(/[\\/]/g, "_").replace(/["\r\n]/g, "").replace(/[^\x20-\x7e]/g, "_").trim();
  return cleaned || "document";
}

/**
 * Make a requirement's credential row say what the documents on file say.
 * The document that lasts longest governs (one with no expiry lasts
 * indefinitely). With no document left, a row that existed only because of a
 * document goes too; a waiver or a recorded failure is someone's decision and
 * stays.
 */
async function syncCredentialFromDocuments(db: DbOrTx, userId: string, requirementId: string): Promise<void> {
  const docs = await db
    .select({ issuedOn: staffDocumentsTable.issuedOn, expiresOn: staffDocumentsTable.expiresOn, createdAt: staffDocumentsTable.createdAt })
    .from(staffDocumentsTable)
    .where(and(eq(staffDocumentsTable.userId, userId), eq(staffDocumentsTable.requirementId, requirementId)));
  const where = and(eq(staffCredentialsTable.staffId, userId), eq(staffCredentialsTable.requirementId, requirementId));
  if (docs.length === 0) {
    await db.delete(staffCredentialsTable).where(and(where, eq(staffCredentialsTable.status, "verified")));
    return;
  }
  const lastsLongest = docs.reduce((best, d) => {
    if (best.expiresOn === null) return best;
    if (d.expiresOn === null) return d;
    return d.expiresOn > best.expiresOn ? d : best;
  });
  const values = {
    status: "verified" as const,
    completedOn: lastsLongest.issuedOn ?? agencyTodayIso(undefined, lastsLongest.createdAt),
    expiresOn: lastsLongest.expiresOn,
    waivedBy: null,
    waiveReason: null,
    waivedAt: null,
    updatedAt: new Date(),
  };
  await db
    .insert(staffCredentialsTable)
    .values({ staffId: userId, requirementId, ...values })
    .onConflictDoUpdate({ target: [staffCredentialsTable.staffId, staffCredentialsTable.requirementId], set: values });
}

export function staffRouter(db: Db, config: AppConfig, deps: { mailer: Mailer }): IRouter {
  const router: IRouter = Router();

  // Who can work when — for whoever builds the schedule, so it sits ahead of
  // the Admin gate below and rides the schedule's own switch. Names, titles
  // and availability only: nothing else about the person.
  router.get("/staff/availability", requireAuth, requireFeature("schedule.board"), async (_req, res) => {
    const orgId = requireOrgId(res);
    const rows = await db
      .select({
        id: usersTable.id,
        fullName: usersTable.fullName,
        role: usersTable.role,
        jobTitle: staffProfilesTable.jobTitle,
        availability: staffProfilesTable.availability,
      })
      .from(usersTable)
      .leftJoin(staffProfilesTable, eq(staffProfilesTable.userId, usersTable.id))
      .where(and(eq(usersTable.orgId, orgId), eq(usersTable.status, "Active")))
      .orderBy(asc(usersTable.fullName));
    res.json({ staff: rows });
  });

  // The credential evidence on file for this organization's accounts, for the
  // screens that evaluate it (claim readiness reads it for whoever is looking
  // at billing). Statuses and dates only, and only the caller's organization.
  router.get("/staff/credentials", requireAuth, async (_req, res) => {
    const orgId = requireOrgId(res);
    const rows = await db
      .select({ credential: staffCredentialsTable })
      .from(staffCredentialsTable)
      .innerJoin(usersTable, eq(usersTable.id, staffCredentialsTable.staffId))
      .where(eq(usersTable.orgId, orgId));
    res.json({ credentials: rows.map((r) => toCredentialJson(r.credential)) });
  });

  router.use("/staff", requireAuth, requireFeature("staff.credentials"), requireRole("Admin"));

  /** An account in the caller's organization, or 404. */
  async function loadStaff(orgId: string, id: string): Promise<User> {
    if (!z.uuid().safeParse(id).success) throw notFound("Staff member not found.");
    const user = await findUserById(db, id);
    if (!user || user.orgId !== orgId) throw notFound("Staff member not found.");
    return user;
  }

  async function staffJson(users: User[]) {
    const ids = users.map((u) => u.id);
    if (ids.length === 0) return [];
    const [profiles, documents, credentials] = await Promise.all([
      db.select().from(staffProfilesTable).where(inArray(staffProfilesTable.userId, ids)),
      db.select(documentColumns).from(staffDocumentsTable).where(inArray(staffDocumentsTable.userId, ids)).orderBy(desc(staffDocumentsTable.createdAt)),
      db.select().from(staffCredentialsTable).where(inArray(staffCredentialsTable.staffId, ids)),
    ]);
    const profileOf = new Map(profiles.map((p) => [p.userId, p]));
    return users.map((u) => {
      const profile = profileOf.get(u.id);
      return {
        user: toPublicUser(u),
        profile: profile ? toProfileJson(profile) : null,
        documents: documents.filter((d) => d.userId === u.id).map(toDocumentJson),
        credentials: credentials.filter((c) => c.staffId === u.id).map(toCredentialJson),
      };
    });
  }

  router.get("/staff", async (_req, res) => {
    const orgId = requireOrgId(res);
    const users = await db.select().from(usersTable).where(eq(usersTable.orgId, orgId)).orderBy(asc(usersTable.fullName));
    res.json({ staff: await staffJson(users), documentMaxBytes: STAFF_DOCUMENT_MAX_BYTES, documentContentTypes: STAFF_DOCUMENT_CONTENT_TYPES });
  });

  router.post("/staff", async (req, res) => {
    const auth = requireAuthContext(res);
    const orgId = requireOrgId(res);
    const body = StaffBody.parse(req.body);
    const values = profileValues(body, "create");
    requirePriorEmployer(values.hadPriorRelias, values.priorReliasEmployer);

    // The account and the profile land together: a person is never added
    // with half of what was typed.
    const created = await db.transaction(async (tx) => {
      const result = await createUserAccount(tx, actorOf(req, auth), {
        orgId,
        email: body.email,
        username: body.username,
        fullName: body.fullName,
        role: body.role,
      });
      await tx.insert(staffProfilesTable).values({ userId: result.user.id, orgId, ...values });
      return result;
    });

    // The invitation is the normal way in; the one-time password stays in the
    // response for a deployment with no mail provider, as for any account.
    const user = await findUserById(db, created.user.id);
    const invite = user
      ? await sendInvite(db, deps.mailer, config, { user, orgName: auth.org?.name ?? "your organization", createdBy: auth.realUser.id })
      : null;
    await recordAudit(db, {
      orgId,
      actorUserId: auth.realUser.id,
      impersonatingUserId: auth.impersonating ? auth.effectiveUser.id : null,
      action: "staff.added",
      targetType: "user",
      targetId: created.user.id,
      details: { role: body.role, priorRelias: values.hadPriorRelias, inviteStatus: invite?.status ?? null },
      ip: req.ip ?? null,
    });
    const [staff] = user ? await staffJson([user]) : [];
    res.status(201).json({ staff, temporaryPassword: created.temporaryPassword, invite });
  });

  router.get("/staff/:id", async (req, res) => {
    const orgId = requireOrgId(res);
    const user = await loadStaff(orgId, String(req.params.id));
    const [staff] = await staffJson([user]);
    res.json({ staff, documentMaxBytes: STAFF_DOCUMENT_MAX_BYTES, documentContentTypes: STAFF_DOCUMENT_CONTENT_TYPES });
  });

  router.patch("/staff/:id", async (req, res) => {
    const auth = requireAuthContext(res);
    const orgId = requireOrgId(res);
    const user = await loadStaff(orgId, String(req.params.id));
    const body = StaffPatch.parse(req.body);
    const { fullName, username, ...profileBody } = body;
    const values = definedOnly(profileValues(profileBody, "patch"));

    if (fullName !== undefined || username !== undefined) {
      await updateUserAccount(db, actorOf(req, auth), orgId, user.id, definedOnly({ fullName, username }));
    }
    if (Object.keys(values).length > 0) {
      const [current] = await db.select().from(staffProfilesTable).where(eq(staffProfilesTable.userId, user.id)).limit(1);
      const after = { ...current, ...values };
      requirePriorEmployer(after.hadPriorRelias, after.priorReliasEmployer);
      // An account made before profiles existed gets its row the first time one is saved.
      await db
        .insert(staffProfilesTable)
        .values({ userId: user.id, orgId, ...values })
        .onConflictDoUpdate({ target: staffProfilesTable.userId, set: { ...values, updatedAt: new Date() } });
      await recordAudit(db, {
        orgId,
        actorUserId: auth.realUser.id,
        impersonatingUserId: auth.impersonating ? auth.effectiveUser.id : null,
        action: "staff.profile_updated",
        targetType: "user",
        targetId: user.id,
        details: { fields: Object.keys(values) },
        ip: req.ip ?? null,
      });
    }
    const fresh = await loadStaff(orgId, user.id);
    const [staff] = await staffJson([fresh]);
    res.json({ staff });
  });

  // ── documents ────────────────────────────────────────────────────────
  // The upload: the file's bytes as the request body, its record in the query
  // string, its type in Content-Type — the same arrangement as client files.
  const rawUpload = raw({ type: () => true, limit: STAFF_DOCUMENT_MAX_BYTES });

  router.post("/staff/:id/documents", rawUpload, async (req, res) => {
    const auth = requireAuthContext(res);
    const orgId = requireOrgId(res);
    const user = await loadStaff(orgId, String(req.params.id));
    const meta = DocumentMeta.parse(req.query);
    const contentType = (req.headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase();
    if (!(STAFF_DOCUMENT_CONTENT_TYPES as readonly string[]).includes(contentType)) {
      throw badRequest("That kind of file is not accepted here. Upload a PDF, a photo or scan, or a Word document.");
    }
    const content = Buffer.isBuffer(req.body) ? (req.body as Buffer) : Buffer.alloc(0);
    if (content.length === 0) throw badRequest("The upload was empty.");
    if (meta.issuedOn && meta.expiresOn && meta.expiresOn < meta.issuedOn) throw badRequest("The expiry date must not be before the issue date.");
    const requirementId = blankToNull(meta.requirementId);
    if (requirementId) {
      const [requirement] = await db.select({ id: requirementsTable.id }).from(requirementsTable).where(eq(requirementsTable.id, requirementId)).limit(1);
      if (!requirement) throw badRequest("That requirement is not in the registry.");
    }

    const row = await db.transaction(async (tx) => {
      const [inserted] = await tx
        .insert(staffDocumentsTable)
        .values({
          orgId,
          userId: user.id,
          requirementId,
          label: meta.label,
          documentNumber: blankToNull(meta.documentNumber),
          issuedOn: blankToNull(meta.issuedOn),
          expiresOn: blankToNull(meta.expiresOn),
          fileName: meta.fileName,
          contentType,
          sizeBytes: content.length,
          content,
          notes: blankToNull(meta.notes),
          uploadedByUserId: auth.realUser.id,
        })
        .returning(documentColumns);
      if (requirementId) await syncCredentialFromDocuments(tx, user.id, requirementId);
      return inserted!;
    });
    await recordAudit(db, {
      orgId,
      actorUserId: auth.realUser.id,
      impersonatingUserId: auth.impersonating ? auth.effectiveUser.id : null,
      action: "staff.document_added",
      targetType: "user",
      targetId: user.id,
      details: { documentId: row.id, requirementId, expiresOn: row.expiresOn, sizeBytes: row.sizeBytes },
      ip: req.ip ?? null,
    });
    const [staff] = await staffJson([user]);
    res.status(201).json({ document: toDocumentJson(row), staff });
  });

  router.get("/staff/:id/documents/:documentId/content", async (req, res) => {
    const orgId = requireOrgId(res);
    const user = await loadStaff(orgId, String(req.params.id));
    if (!z.uuid().safeParse(req.params.documentId).success) throw notFound("Document not found.");
    const [row] = await db
      .select()
      .from(staffDocumentsTable)
      .where(and(eq(staffDocumentsTable.userId, user.id), eq(staffDocumentsTable.id, String(req.params.documentId))))
      .limit(1);
    if (!row) throw notFound("Document not found.");
    // Always a download, never rendered in the portal's own origin.
    res.setHeader("Content-Type", row.contentType);
    res.setHeader("Content-Length", String(row.sizeBytes));
    res.setHeader("Content-Disposition", `attachment; filename="${dispositionName(row.fileName)}"`);
    res.setHeader("Content-Security-Policy", "sandbox");
    res.send(row.content);
  });

  router.delete("/staff/:id/documents/:documentId", async (req, res) => {
    const auth = requireAuthContext(res);
    const orgId = requireOrgId(res);
    const user = await loadStaff(orgId, String(req.params.id));
    if (!z.uuid().safeParse(req.params.documentId).success) throw notFound("Document not found.");
    const row = await db.transaction(async (tx) => {
      const [deleted] = await tx
        .delete(staffDocumentsTable)
        .where(and(eq(staffDocumentsTable.userId, user.id), eq(staffDocumentsTable.id, String(req.params.documentId))))
        .returning({ id: staffDocumentsTable.id, requirementId: staffDocumentsTable.requirementId });
      if (deleted?.requirementId) await syncCredentialFromDocuments(tx, user.id, deleted.requirementId);
      return deleted;
    });
    if (!row) throw notFound("Document not found.");
    await recordAudit(db, {
      orgId,
      actorUserId: auth.realUser.id,
      impersonatingUserId: auth.impersonating ? auth.effectiveUser.id : null,
      action: "staff.document_removed",
      targetType: "user",
      targetId: user.id,
      details: { documentId: row.id, requirementId: row.requirementId },
      ip: req.ip ?? null,
    });
    const [staff] = await staffJson([user]);
    res.json({ ok: true, staff });
  });

  // ── evidence recorded by hand ────────────────────────────────────────
  // For what has no upload behind it here: a cleared background check, a TB
  // screening, a course finished elsewhere. "not_started" removes the record.
  router.put("/staff/:id/credentials/:requirementId", async (req, res) => {
    const auth = requireAuthContext(res);
    const orgId = requireOrgId(res);
    const user = await loadStaff(orgId, String(req.params.id));
    const requirementId = String(req.params.requirementId);
    const body = CredentialBody.parse(req.body);
    const [requirement] = await db.select({ id: requirementsTable.id }).from(requirementsTable).where(eq(requirementsTable.id, requirementId)).limit(1);
    if (!requirement) throw notFound("Requirement not found.");
    const completedOn = blankToNull(body.completedOn);
    const expiresOn = blankToNull(body.expiresOn);
    if (completedOn && expiresOn && expiresOn < completedOn) throw badRequest("The expiry date must not be before the completion date.");

    const where = and(eq(staffCredentialsTable.staffId, user.id), eq(staffCredentialsTable.requirementId, requirementId));
    if (body.status === "not_started") {
      await db.delete(staffCredentialsTable).where(where);
    } else {
      const waived = body.status === "waived";
      const values = {
        status: body.status,
        completedOn,
        expiresOn,
        note: blankToNull(body.note),
        waivedBy: waived ? auth.realUser.id : null,
        waiveReason: waived ? blankToNull(body.waiveReason) : null,
        waivedAt: waived ? new Date() : null,
        updatedAt: new Date(),
      };
      await db
        .insert(staffCredentialsTable)
        .values({ staffId: user.id, requirementId, ...values })
        .onConflictDoUpdate({ target: [staffCredentialsTable.staffId, staffCredentialsTable.requirementId], set: values });
    }
    await recordAudit(db, {
      orgId,
      actorUserId: auth.realUser.id,
      impersonatingUserId: auth.impersonating ? auth.effectiveUser.id : null,
      action: "staff.credential_recorded",
      targetType: "user",
      targetId: user.id,
      details: { requirementId, status: body.status, expiresOn },
      ip: req.ip ?? null,
    });
    const [staff] = await staffJson([user]);
    res.json({ staff });
  });

  return router;
}
