// Person-centered profiles — the mandatory "about me" document in every
// client's file, and the proof that the client saw and approved it.
//
// Staff side (signed in, behind `clients.profile` on top of `clients.core`):
//
//   GET  /client-profiles/summary                        where every client's profile stands
//   GET  /clients/:id/profile                            every version, newest first
//   POST /clients/:id/profile/versions                   start a draft (or a revision)
//   PATCH|DELETE /clients/:id/profile/versions/:vid      edit or discard a draft
//   POST …/:vid/send                                     email the review link
//   POST …/:vid/withdraw                                 take a sent version back to draft
//   POST …/:vid/approve-in-person                        approval given on a staff device
//   POST …/:vid/approve-paper                            a signed paper copy, uploaded
//   POST …/:vid/request-changes                          changes asked for in conversation
//
// Reviewer side (no account; the emailed link is the key):
//
//   POST /profile-review/open                            read the profile
//   POST /profile-review/respond                         approve it, or ask for changes
//
// The token travels in the request body, never in a URL the server sees, so
// it cannot land in a log. Before anything from the profile is shown the
// reviewer gives the client's date of birth: a link forwarded or sent to the
// wrong address opens nothing. A handful of wrong answers closes the link.
//
// A version is never edited once it has been sent. Asking for changes ends
// that version; the revision is a new one. So what a person approved, and
// what they were shown when they asked for changes, both stay on file.
import { createHash } from "node:crypto";
import { Router, raw, type IRouter } from "express";
import { and, asc, desc, eq, inArray, isNull } from "drizzle-orm";
import { z } from "zod/v4";
import {
  CLIENT_FILE_CONTENT_TYPES,
  CLIENT_FILE_MAX_BYTES,
  PROFILE_REVIEWER_ROLES,
  PROFILE_SECTION_KEYS,
  clientAuthorizationsTable,
  clientContactsTable,
  clientFilesTable,
  clientPhotosTable,
  clientProfileReviewsTable,
  clientProfileVersionsTable,
  clientsTable,
  organizationsTable,
  usersTable,
  type ClientProfileVersionRow,
  type ClientRow,
  type Db,
  type DbOrTx,
  type ProfileContent,
  type ProfileSnapshot,
  type ProfileTeamMember,
} from "@workspace/db";
import { agencyAddDays, agencyTodayIso } from "@workspace/time";
import { recordAudit, type AuditEntry } from "../lib/audit";
import type { AppConfig } from "../lib/config";
import { HttpError, badRequest, conflict, notFound } from "../lib/errors";
import { profileAnsweredEmail, profileReviewEmail, type Mailer } from "../lib/mail";
import { generateToken, hashToken } from "../lib/session";
import { requireAuth, requireAuthContext, requireFeature, requireOrgId, requireRole, type AuthContext } from "../middlewares/auth";

/** How long a review link works. Families often take a few days over a profile. */
export const PROFILE_REVIEW_TTL_DAYS = 30;
/** Wrong dates of birth before a link closes itself. */
export const PROFILE_REVIEW_MAX_FAILED_CHECKS = 5;
/** Approval is good for a year; then the client approves the profile again. */
const REVIEW_INTERVAL_DAYS = 365;

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD.");
/** One statement on the profile: a short line in the client's voice. */
const Statement = z.string().trim().min(1).max(400);
const Statements = z.array(Statement).max(30);

const ContentBody = z.object({
  sections: z.object(Object.fromEntries(PROFILE_SECTION_KEYS.map((k) => [k, Statements])) as Record<(typeof PROFILE_SECTION_KEYS)[number], typeof Statements>),
  services: z
    .array(
      z.object({
        service: z.string().trim().min(1).max(80),
        currentSkills: Statements,
        developingSkills: Statements,
        abilities: Statements,
        goals: Statements,
      })
    )
    .max(12),
  includePhoto: z.boolean(),
  includeTeam: z.boolean(),
});

const SendBody = z.object({
  recipientName: z.string().trim().min(1).max(160),
  recipientEmail: z.email().max(254),
  recipientRole: z.enum(PROFILE_REVIEWER_ROLES),
});

const InPersonBody = z.object({
  approvedByName: z.string().trim().min(1).max(160),
  approvedByRole: z.enum(PROFILE_REVIEWER_ROLES),
  /** A guardian approved and the client has seen the profile too. */
  clientAcknowledged: z.boolean().optional(),
});

const PaperMeta = z.object({
  fileName: z.string().trim().min(1).max(200),
  approvedByName: z.string().trim().min(1).max(160),
  approvedByRole: z.enum(PROFILE_REVIEWER_ROLES),
  clientAcknowledged: z.enum(["true", "false"]).optional(),
  /** The date on the signature, when it is not today. */
  signedOn: z.union([z.literal(""), isoDate]).optional(),
});

const ChangesBody = z.object({ changeRequest: z.string().trim().min(1).max(4000) });

const OpenBody = z.object({ token: z.string().min(10).max(200), dateOfBirth: z.union([z.literal(""), isoDate]).optional() });
const RespondBody = OpenBody.extend({
  decision: z.enum(["approve", "request_changes"]),
  /** The reviewer's name, typed as their signature. */
  signatureName: z.string().trim().max(160).optional(),
  clientAcknowledged: z.boolean().optional(),
  changeRequest: z.string().trim().max(4000).optional(),
});

export const emptyProfileContent = (): ProfileContent => ({
  sections: { admire: [], importantTo: [], hopesDreams: [], supportMe: [], communicate: [] },
  services: [],
  includePhoto: true,
  includeTeam: false,
});

export function toVersionJson(v: ClientProfileVersionRow) {
  return {
    id: v.id,
    clientId: v.clientId,
    versionNumber: v.versionNumber,
    status: v.status,
    content: v.content,
    snapshot: v.snapshot,
    sentAt: v.sentAt ? v.sentAt.toISOString() : null,
    sentToName: v.sentToName,
    sentToRole: v.sentToRole,
    respondedAt: v.respondedAt ? v.respondedAt.toISOString() : null,
    changeRequest: v.changeRequest,
    approvalMethod: v.approvalMethod,
    approvedByName: v.approvedByName,
    approvedByRole: v.approvedByRole,
    clientAcknowledged: v.clientAcknowledged,
    signedFileId: v.signedFileId,
    reviewDueOn: v.reviewDueOn,
    createdAt: v.createdAt.toISOString(),
    updatedAt: v.updatedAt.toISOString(),
  };
}

/** The fingerprint of what was approved: the content and what was shown with it. */
export function approvedHash(content: ProfileContent, snapshot: ProfileSnapshot): string {
  return createHash("sha256").update(JSON.stringify({ content, snapshot })).digest("hex");
}

const CONTACT_ROLE_LABELS: Record<string, string> = { case_manager: "Case manager", external_provider: "Provider" };

const blankToNull = (v: string | undefined): string | null => (v === undefined || v === "" ? null : v);

export function profilesRouter(db: Db, config: AppConfig, deps: { mailer: Mailer }): IRouter {
  const router: IRouter = Router();

  function actorFor(req: { ip?: string }, auth: AuthContext, orgId: string): Omit<AuditEntry, "action" | "targetType"> {
    return { orgId, actorUserId: auth.realUser.id, impersonatingUserId: auth.impersonating ? auth.effectiveUser.id : null, ip: req.ip ?? null };
  }

  async function loadClient(orgId: string, id: string): Promise<ClientRow> {
    if (!z.uuid().safeParse(id).success) throw notFound("Client not found.");
    const [row] = await db.select().from(clientsTable).where(and(eq(clientsTable.orgId, orgId), eq(clientsTable.id, id))).limit(1);
    if (!row) throw notFound("Client not found.");
    return row;
  }

  async function loadVersion(client: ClientRow, versionId: string): Promise<ClientProfileVersionRow> {
    if (!z.uuid().safeParse(versionId).success) throw notFound("Profile version not found.");
    const [row] = await db
      .select()
      .from(clientProfileVersionsTable)
      .where(and(eq(clientProfileVersionsTable.clientId, client.id), eq(clientProfileVersionsTable.id, versionId)))
      .limit(1);
    if (!row) throw notFound("Profile version not found.");
    return row;
  }

  /** The client's team as the profile lists it: the case manager and the other agencies. */
  async function teamOf(tx: DbOrTx, clientId: string): Promise<ProfileTeamMember[]> {
    const rows = await tx
      .select()
      .from(clientContactsTable)
      .where(and(eq(clientContactsTable.clientId, clientId), inArray(clientContactsTable.kind, ["case_manager", "external_provider"])))
      .orderBy(asc(clientContactsTable.kind), asc(clientContactsTable.name));
    return rows.map((c) => ({
      role: CONTACT_ROLE_LABELS[c.kind] ?? "Team member",
      name: c.name,
      organization: c.organization ?? c.relationship,
      serviceType: c.serviceType,
      phone: c.phoneWork ?? c.phoneCell ?? c.phone,
      email: c.email,
    }));
  }

  async function snapshotOf(tx: DbOrTx, client: ClientRow, content: ProfileContent): Promise<ProfileSnapshot> {
    return {
      clientName: [client.firstName, client.lastName].filter(Boolean).join(" "),
      team: content.includeTeam ? await teamOf(tx, client.id) : [],
    };
  }

  /** Close every open link for a version: it was answered, withdrawn, or replaced by a newer link. */
  async function closeLinks(tx: DbOrTx, versionId: string): Promise<void> {
    await tx
      .update(clientProfileReviewsTable)
      .set({ closedAt: new Date() })
      .where(and(eq(clientProfileReviewsTable.versionId, versionId), isNull(clientProfileReviewsTable.closedAt)));
  }

  function approvalValues(now: Date, content: ProfileContent, snapshot: ProfileSnapshot, approvedOn = agencyTodayIso(undefined, now)) {
    return {
      status: "approved" as const,
      snapshot,
      respondedAt: now,
      changeRequest: null,
      approvedContentHash: approvedHash(content, snapshot),
      reviewDueOn: agencyAddDays(approvedOn, REVIEW_INTERVAL_DAYS),
      updatedAt: now,
    };
  }

  // ── reviewer side: no account, the link is the key ───────────────────
  /**
   * The open link a token names, with its version and client — or the reason
   * it cannot be used. The reasons are deliberately few and say nothing about
   * whose profile it was.
   */
  async function resolveReview(token: string) {
    const [row] = await db
      .select({ review: clientProfileReviewsTable, version: clientProfileVersionsTable, client: clientsTable, orgName: organizationsTable.name })
      .from(clientProfileReviewsTable)
      .innerJoin(clientProfileVersionsTable, eq(clientProfileVersionsTable.id, clientProfileReviewsTable.versionId))
      .innerJoin(clientsTable, eq(clientsTable.id, clientProfileVersionsTable.clientId))
      .innerJoin(organizationsTable, eq(organizationsTable.id, clientProfileVersionsTable.orgId))
      .where(eq(clientProfileReviewsTable.tokenHash, hashToken(token)))
      .limit(1);
    if (!row) throw new HttpError(404, "REVIEW_LINK_INVALID", "That link is not valid. Ask the agency to send a new one.");
    if (row.review.closedAt || row.version.status !== "sent") {
      throw new HttpError(410, "REVIEW_LINK_CLOSED", "This profile has already been answered, or the link was replaced. Ask the agency if you need a new one.");
    }
    if (row.review.expiresAt.getTime() < Date.now()) {
      throw new HttpError(410, "REVIEW_LINK_EXPIRED", "That link has expired. Ask the agency to send a new one.");
    }
    return row;
  }

  /**
   * The date-of-birth check. Returns false when the reviewer has not been
   * asked yet (nothing was sent); throws on a wrong answer, counting it.
   * A client with no date of birth on file cannot be checked this way, so the
   * link alone opens the profile, as an invitation link does.
   */
  async function passesCheck(row: Awaited<ReturnType<typeof resolveReview>>, dateOfBirth: string | undefined): Promise<boolean> {
    const expected = row.client.dateOfBirth;
    if (!expected) return true;
    if (!dateOfBirth) return false;
    if (dateOfBirth === expected) return true;
    const failures = row.review.failedChecks + 1;
    const locked = failures >= PROFILE_REVIEW_MAX_FAILED_CHECKS;
    await db
      .update(clientProfileReviewsTable)
      .set({ failedChecks: failures, ...(locked ? { closedAt: new Date() } : {}) })
      .where(eq(clientProfileReviewsTable.id, row.review.id));
    if (locked) {
      await recordAudit(db, {
        orgId: row.version.orgId,
        actorUserId: null,
        action: "client.profile_review_locked",
        targetType: "client",
        targetId: row.client.id,
        details: { versionId: row.version.id, failedChecks: failures },
      });
      throw new HttpError(403, "REVIEW_LINK_LOCKED", "That date of birth did not match too many times, so this link has been closed. Ask the agency to send a new one.");
    }
    throw new HttpError(403, "REVIEW_CHECK_FAILED", "That date of birth does not match our records. Check it and try again.");
  }

  router.post("/profile-review/open", async (req, res) => {
    const body = OpenBody.parse(req.body);
    const row = await resolveReview(body.token);
    if (!(await passesCheck(row, blankToNull(body.dateOfBirth) ?? undefined))) {
      // Nothing about the client yet: only that a profile is waiting, and from whom.
      res.json({ needsCheck: true, agencyName: row.orgName, recipientName: row.review.recipientName });
      return;
    }
    if (!row.review.openedAt) {
      await db.update(clientProfileReviewsTable).set({ openedAt: new Date() }).where(eq(clientProfileReviewsTable.id, row.review.id));
    }
    const content = row.version.content;
    let photo: string | null = null;
    if (content.includePhoto && row.client.photoUpdatedAt) {
      const [p] = await db.select().from(clientPhotosTable).where(eq(clientPhotosTable.clientId, row.client.id)).limit(1);
      if (p) photo = `data:${p.contentType};base64,${p.content.toString("base64")}`;
    }
    res.json({
      needsCheck: false,
      agencyName: row.orgName,
      recipientName: row.review.recipientName,
      recipientRole: row.review.recipientRole,
      clientName: row.version.snapshot?.clientName ?? `${row.client.firstName} ${row.client.lastName}`,
      clientFirstName: row.client.firstName,
      versionNumber: row.version.versionNumber,
      content,
      team: row.version.snapshot?.team ?? [],
      photo,
    });
  });

  router.post("/profile-review/respond", async (req, res) => {
    const body = RespondBody.parse(req.body);
    const row = await resolveReview(body.token);
    if (!(await passesCheck(row, blankToNull(body.dateOfBirth) ?? undefined))) {
      throw new HttpError(403, "REVIEW_CHECK_FAILED", "Enter the date of birth to answer.");
    }
    const approve = body.decision === "approve";
    const signatureName = (body.signatureName ?? "").trim();
    const changeRequest = (body.changeRequest ?? "").trim();
    if (approve && !signatureName) throw badRequest("Type your name to approve the profile.");
    if (!approve && !changeRequest) throw badRequest("Say what you would like changed.");

    const now = new Date();
    const snapshot = row.version.snapshot ?? { clientName: `${row.client.firstName} ${row.client.lastName}`, team: [] };
    const updated = await db.transaction(async (tx) => {
      // "Still sent" is part of the write: two answers to one link cannot both land.
      const [version] = await tx
        .update(clientProfileVersionsTable)
        .set(
          approve
            ? {
                ...approvalValues(now, row.version.content, snapshot),
                approvalMethod: "link",
                approvedByName: signatureName,
                approvedByRole: row.review.recipientRole,
                clientAcknowledged: row.review.recipientRole === "guardian" ? body.clientAcknowledged ?? false : null,
                approvalIp: req.ip ?? null,
                approvalUserAgent: (req.get("user-agent") ?? "").slice(0, 400) || null,
              }
            : { status: "changes_requested", respondedAt: now, changeRequest, updatedAt: now }
        )
        .where(and(eq(clientProfileVersionsTable.id, row.version.id), eq(clientProfileVersionsTable.status, "sent")))
        .returning();
      if (!version) throw new HttpError(410, "REVIEW_LINK_CLOSED", "This profile has already been answered.");
      await closeLinks(tx, version.id);
      return version;
    });

    await recordAudit(db, {
      orgId: updated.orgId,
      actorUserId: null,
      action: approve ? "client.profile_approved" : "client.profile_changes_requested",
      targetType: "client",
      targetId: updated.clientId,
      details: { versionId: updated.id, versionNumber: updated.versionNumber, method: "link", by: row.review.recipientRole },
      ip: req.ip ?? null,
    });
    // Tell whoever sent it, without saying whose profile it is.
    if (updated.sentByUserId) {
      const [sender] = await db.select().from(usersTable).where(eq(usersTable.id, updated.sentByUserId)).limit(1);
      if (sender && sender.status === "Active") {
        await deps.mailer.send(
          profileAnsweredEmail({ fullName: sender.fullName, orgName: row.orgName, approved: approve, link: deps.mailer.link(`/admin/clients/${updated.clientId}?tab=profile`) }),
          { to: sender.email, userId: sender.id, orgId: updated.orgId }
        );
      }
    }
    res.json({ ok: true, status: updated.status });
  });

  // ── staff side ───────────────────────────────────────────────────────
  const staffGate = [requireAuth, requireFeature("clients.core"), requireFeature("clients.profile")];
  // Reading a profile is for anyone who has client records and this
  // capability; writing one, sending it and recording an approval are office
  // work. (Field staff have no client records today, so a field-app view of
  // the approved profile would be a route of its own.)
  const writeGate = [...staffGate, requireRole("Admin", "Scheduler")];

  // Where every client's profile stands: the roster's "missing profile" flag
  // and the list of profiles waiting on someone are both read from this.
  router.get("/client-profiles/summary", ...staffGate, async (_req, res) => {
    const orgId = requireOrgId(res);
    const rows = await db
      .select({
        id: clientProfileVersionsTable.id,
        clientId: clientProfileVersionsTable.clientId,
        versionNumber: clientProfileVersionsTable.versionNumber,
        status: clientProfileVersionsTable.status,
        sentAt: clientProfileVersionsTable.sentAt,
        sentToName: clientProfileVersionsTable.sentToName,
        respondedAt: clientProfileVersionsTable.respondedAt,
        reviewDueOn: clientProfileVersionsTable.reviewDueOn,
      })
      .from(clientProfileVersionsTable)
      .where(eq(clientProfileVersionsTable.orgId, orgId))
      .orderBy(asc(clientProfileVersionsTable.clientId), desc(clientProfileVersionsTable.versionNumber));
    const byClient = new Map<string, { latest: (typeof rows)[number]; approved: (typeof rows)[number] | null }>();
    for (const row of rows) {
      const entry = byClient.get(row.clientId);
      if (!entry) byClient.set(row.clientId, { latest: row, approved: row.status === "approved" ? row : null });
      else if (!entry.approved && row.status === "approved") entry.approved = row;
    }
    const json = (r: (typeof rows)[number]) => ({
      id: r.id,
      versionNumber: r.versionNumber,
      status: r.status,
      sentAt: r.sentAt ? r.sentAt.toISOString() : null,
      sentToName: r.sentToName,
      respondedAt: r.respondedAt ? r.respondedAt.toISOString() : null,
      reviewDueOn: r.reviewDueOn,
    });
    res.json({
      profiles: [...byClient.entries()].map(([clientId, e]) => ({ clientId, latest: json(e.latest), approved: e.approved ? json(e.approved) : null })),
    });
  });

  router.get("/clients/:id/profile", ...staffGate, async (req, res) => {
    const auth = requireAuthContext(res);
    const orgId = requireOrgId(res);
    const client = await loadClient(orgId, String(req.params.id));
    const versions = await db
      .select()
      .from(clientProfileVersionsTable)
      .where(eq(clientProfileVersionsTable.clientId, client.id))
      .orderBy(desc(clientProfileVersionsTable.versionNumber));
    // The services the agency provides this client, to start the per-service sections from.
    const services = auth.effectiveKeys.has("clients.authorizations")
      ? await db
          .selectDistinct({ service: clientAuthorizationsTable.service })
          .from(clientAuthorizationsTable)
          .where(and(eq(clientAuthorizationsTable.clientId, client.id), inArray(clientAuthorizationsTable.status, ["active", "pending"])))
      : [];
    const hasGuardian = client.guardianshipStatus === "Guardian" || client.guardianshipStatus === "Court appointed";
    res.json({
      versions: versions.map(toVersionJson),
      team: await teamOf(db, client.id),
      services: services.map((s) => s.service),
      // Who reviews: the guardian when there is one, otherwise the client.
      reviewer: hasGuardian
        ? { role: "guardian" as const, name: client.guardianName, email: client.guardianEmail }
        : { role: "client" as const, name: `${client.firstName} ${client.lastName}`, email: client.email },
      hasDateOfBirth: client.dateOfBirth !== null,
      reviewLinkDays: PROFILE_REVIEW_TTL_DAYS,
    });
  });

  router.post("/clients/:id/profile/versions", ...writeGate, async (req, res) => {
    const auth = requireAuthContext(res);
    const orgId = requireOrgId(res);
    const client = await loadClient(orgId, String(req.params.id));
    const given = req.body && Object.hasOwn(req.body, "content") ? ContentBody.parse(req.body.content) : null;
    const created = await db.transaction(async (tx) => {
      // The client row is locked so two people starting a draft at once get one draft and one refusal.
      await tx.select({ id: clientsTable.id }).from(clientsTable).where(eq(clientsTable.id, client.id)).for("update");
      const versions = await tx
        .select()
        .from(clientProfileVersionsTable)
        .where(eq(clientProfileVersionsTable.clientId, client.id))
        .orderBy(desc(clientProfileVersionsTable.versionNumber));
      const open = versions.find((v) => v.status === "draft" || v.status === "sent");
      if (open) {
        throw conflict(
          "PROFILE_VERSION_OPEN",
          open.status === "draft" ? "There is already a draft. Finish or discard it first." : "A version is out for review. Withdraw it before starting another."
        );
      }
      const [row] = await tx
        .insert(clientProfileVersionsTable)
        .values({
          orgId,
          clientId: client.id,
          versionNumber: (versions[0]?.versionNumber ?? 0) + 1,
          status: "draft",
          // A revision starts from what the last version said.
          content: given ?? versions[0]?.content ?? emptyProfileContent(),
          createdByUserId: auth.realUser.id,
        })
        .returning();
      return row!;
    });
    await recordAudit(db, { ...actorFor(req, auth, orgId), action: "client.profile_draft_started", targetType: "client", targetId: client.id, details: { versionId: created.id, versionNumber: created.versionNumber } });
    res.status(201).json({ version: toVersionJson(created) });
  });

  router.patch("/clients/:id/profile/versions/:versionId", ...writeGate, async (req, res) => {
    const auth = requireAuthContext(res);
    const orgId = requireOrgId(res);
    const client = await loadClient(orgId, String(req.params.id));
    const version = await loadVersion(client, String(req.params.versionId));
    const content = ContentBody.parse(req.body?.content);
    const [updated] = await db
      .update(clientProfileVersionsTable)
      .set({ content, updatedAt: new Date() })
      .where(and(eq(clientProfileVersionsTable.id, version.id), eq(clientProfileVersionsTable.status, "draft")))
      .returning();
    if (!updated) throw conflict("PROFILE_VERSION_LOCKED", "Only a draft can be edited. Withdraw the version or start a revision.");
    await recordAudit(db, { ...actorFor(req, auth, orgId), action: "client.profile_draft_saved", targetType: "client", targetId: client.id, details: { versionId: version.id, versionNumber: version.versionNumber } });
    res.json({ version: toVersionJson(updated) });
  });

  router.delete("/clients/:id/profile/versions/:versionId", ...writeGate, async (req, res) => {
    const auth = requireAuthContext(res);
    const orgId = requireOrgId(res);
    const client = await loadClient(orgId, String(req.params.id));
    const version = await loadVersion(client, String(req.params.versionId));
    // Only a draft nobody was ever shown can go; anything a reviewer saw is part of the record.
    const [deleted] = await db
      .delete(clientProfileVersionsTable)
      .where(and(eq(clientProfileVersionsTable.id, version.id), eq(clientProfileVersionsTable.status, "draft"), isNull(clientProfileVersionsTable.sentAt)))
      .returning({ id: clientProfileVersionsTable.id });
    if (!deleted) throw conflict("PROFILE_VERSION_LOCKED", "Only a draft that was never sent can be discarded.");
    await recordAudit(db, { ...actorFor(req, auth, orgId), action: "client.profile_draft_discarded", targetType: "client", targetId: client.id, details: { versionId: version.id, versionNumber: version.versionNumber } });
    res.json({ ok: true });
  });

  router.post("/clients/:id/profile/versions/:versionId/send", ...writeGate, async (req, res) => {
    const auth = requireAuthContext(res);
    const orgId = requireOrgId(res);
    const client = await loadClient(orgId, String(req.params.id));
    const version = await loadVersion(client, String(req.params.versionId));
    const body = SendBody.parse(req.body);
    if (version.status !== "draft" && version.status !== "sent") {
      throw conflict("PROFILE_VERSION_LOCKED", "This version has already been answered. Start a revision to send it again.");
    }
    const token = generateToken();
    const now = new Date();
    const expiresAt = new Date(now.getTime() + PROFILE_REVIEW_TTL_DAYS * 86_400_000);
    const updated = await db.transaction(async (tx) => {
      // Sending again (a lost email, a different address) replaces the earlier link.
      await closeLinks(tx, version.id);
      const snapshot = version.status === "sent" && version.snapshot ? version.snapshot : await snapshotOf(tx, client, version.content);
      const [row] = await tx
        .update(clientProfileVersionsTable)
        .set({
          status: "sent",
          snapshot,
          sentAt: now,
          sentByUserId: auth.realUser.id,
          sentToName: body.recipientName,
          sentToRole: body.recipientRole,
          updatedAt: now,
        })
        .where(and(eq(clientProfileVersionsTable.id, version.id), inArray(clientProfileVersionsTable.status, ["draft", "sent"])))
        .returning();
      if (!row) throw conflict("PROFILE_VERSION_LOCKED", "This version has already been answered.");
      await tx.insert(clientProfileReviewsTable).values({
        versionId: version.id,
        tokenHash: hashToken(token),
        recipientName: body.recipientName,
        recipientEmail: body.recipientEmail.toLowerCase(),
        recipientRole: body.recipientRole,
        expiresAt,
        createdByUserId: auth.realUser.id,
      });
      return row;
    });
    const link = deps.mailer.link(`/profile-review?token=${token}`);
    const mail = await deps.mailer.send(
      profileReviewEmail({ recipientName: body.recipientName, orgName: auth.org?.name ?? "the agency", link, expiresAt }),
      { to: body.recipientEmail.toLowerCase(), orgId }
    );
    await recordAudit(db, {
      ...actorFor(req, auth, orgId),
      action: "client.profile_sent",
      targetType: "client",
      targetId: client.id,
      details: { versionId: version.id, versionNumber: version.versionNumber, to: body.recipientRole, mailStatus: mail.status },
    });
    res.json({
      version: toVersionJson(updated),
      mailStatus: mail.status,
      expiresAt: expiresAt.toISOString(),
      // When the message did not go out by email, the person who sent it gets
      // the link to pass on themselves; otherwise it is never shown.
      reviewLink: mail.status === "sent" ? null : link,
    });
  });

  router.post("/clients/:id/profile/versions/:versionId/withdraw", ...writeGate, async (req, res) => {
    const auth = requireAuthContext(res);
    const orgId = requireOrgId(res);
    const client = await loadClient(orgId, String(req.params.id));
    const version = await loadVersion(client, String(req.params.versionId));
    const updated = await db.transaction(async (tx) => {
      const [row] = await tx
        .update(clientProfileVersionsTable)
        .set({ status: "draft", updatedAt: new Date() })
        .where(and(eq(clientProfileVersionsTable.id, version.id), eq(clientProfileVersionsTable.status, "sent")))
        .returning();
      if (!row) throw conflict("PROFILE_VERSION_LOCKED", "Only a version that is out for review can be withdrawn.");
      await closeLinks(tx, version.id);
      return row;
    });
    await recordAudit(db, { ...actorFor(req, auth, orgId), action: "client.profile_withdrawn", targetType: "client", targetId: client.id, details: { versionId: version.id, versionNumber: version.versionNumber } });
    res.json({ version: toVersionJson(updated) });
  });

  router.post("/clients/:id/profile/versions/:versionId/approve-in-person", ...writeGate, async (req, res) => {
    const auth = requireAuthContext(res);
    const orgId = requireOrgId(res);
    const client = await loadClient(orgId, String(req.params.id));
    const version = await loadVersion(client, String(req.params.versionId));
    const body = InPersonBody.parse(req.body);
    const now = new Date();
    const updated = await db.transaction(async (tx) => {
      const snapshot = version.snapshot ?? (await snapshotOf(tx, client, version.content));
      const [row] = await tx
        .update(clientProfileVersionsTable)
        .set({
          ...approvalValues(now, version.content, snapshot),
          approvalMethod: "in_person",
          approvedByName: body.approvedByName,
          approvedByRole: body.approvedByRole,
          clientAcknowledged: body.approvedByRole === "guardian" ? body.clientAcknowledged ?? false : null,
          witnessedByUserId: auth.realUser.id,
          approvalIp: req.ip ?? null,
        })
        .where(and(eq(clientProfileVersionsTable.id, version.id), inArray(clientProfileVersionsTable.status, ["draft", "sent"])))
        .returning();
      if (!row) throw conflict("PROFILE_VERSION_LOCKED", "This version has already been answered.");
      await closeLinks(tx, version.id);
      return row;
    });
    await recordAudit(db, {
      ...actorFor(req, auth, orgId),
      action: "client.profile_approved",
      targetType: "client",
      targetId: client.id,
      details: { versionId: version.id, versionNumber: version.versionNumber, method: "in_person", by: body.approvedByRole },
    });
    res.json({ version: toVersionJson(updated) });
  });

  // A signed paper copy: the scan's bytes as the body, who signed in the
  // query string. The scan is filed with the client's other paperwork under
  // "Person-centered profile".
  const rawUpload = raw({ type: () => true, limit: CLIENT_FILE_MAX_BYTES });
  router.post("/clients/:id/profile/versions/:versionId/approve-paper", ...writeGate, rawUpload, async (req, res) => {
    const auth = requireAuthContext(res);
    const orgId = requireOrgId(res);
    const client = await loadClient(orgId, String(req.params.id));
    const version = await loadVersion(client, String(req.params.versionId));
    const meta = PaperMeta.parse(req.query);
    const contentType = (req.headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase();
    if (!(CLIENT_FILE_CONTENT_TYPES as readonly string[]).includes(contentType)) {
      throw badRequest("That kind of file is not accepted here. Upload a PDF or a photo of the signed profile.");
    }
    const bytes = Buffer.isBuffer(req.body) ? (req.body as Buffer) : Buffer.alloc(0);
    if (bytes.length === 0) throw badRequest("The upload was empty.");
    const now = new Date();
    const signedOn = blankToNull(meta.signedOn) ?? agencyTodayIso(undefined, now);
    if (signedOn > agencyTodayIso(undefined, now)) throw badRequest("The signature date cannot be in the future.");
    const updated = await db.transaction(async (tx) => {
      const snapshot = version.snapshot ?? (await snapshotOf(tx, client, version.content));
      const [file] = await tx
        .insert(clientFilesTable)
        .values({
          orgId,
          clientId: client.id,
          category: "Person-centered profile",
          fileName: meta.fileName,
          contentType,
          sizeBytes: bytes.length,
          content: bytes,
          startDate: signedOn,
          endDate: agencyAddDays(signedOn, REVIEW_INTERVAL_DAYS),
          notes: `Signed copy of profile version ${version.versionNumber}.`,
          uploadedByUserId: auth.realUser.id,
        })
        .returning({ id: clientFilesTable.id });
      const [row] = await tx
        .update(clientProfileVersionsTable)
        .set({
          ...approvalValues(now, version.content, snapshot, signedOn),
          approvalMethod: "paper",
          approvedByName: meta.approvedByName,
          approvedByRole: meta.approvedByRole,
          clientAcknowledged: meta.approvedByRole === "guardian" ? meta.clientAcknowledged === "true" : null,
          witnessedByUserId: auth.realUser.id,
          signedFileId: file!.id,
        })
        .where(and(eq(clientProfileVersionsTable.id, version.id), inArray(clientProfileVersionsTable.status, ["draft", "sent"])))
        .returning();
      if (!row) throw conflict("PROFILE_VERSION_LOCKED", "This version has already been answered.");
      await closeLinks(tx, version.id);
      return row;
    });
    await recordAudit(db, {
      ...actorFor(req, auth, orgId),
      action: "client.profile_approved",
      targetType: "client",
      targetId: client.id,
      details: { versionId: version.id, versionNumber: version.versionNumber, method: "paper", by: meta.approvedByRole, fileId: updated.signedFileId },
    });
    res.json({ version: toVersionJson(updated) });
  });

  // The signed copy, for whoever may see the profile (the Files tab has its own switch).
  router.get("/clients/:id/profile/versions/:versionId/signed-copy", ...staffGate, async (req, res) => {
    const orgId = requireOrgId(res);
    const client = await loadClient(orgId, String(req.params.id));
    const version = await loadVersion(client, String(req.params.versionId));
    const [file] = version.signedFileId
      ? await db.select().from(clientFilesTable).where(and(eq(clientFilesTable.id, version.signedFileId), eq(clientFilesTable.clientId, client.id))).limit(1)
      : [];
    if (!file) throw notFound("There is no signed copy for this version.");
    const safeName = file.fileName.replace(/[\\/]/g, "_").replace(/["\r\n]/g, "").replace(/[^\x20-\x7e]/g, "_").trim() || "signed-profile";
    res.setHeader("Content-Type", file.contentType);
    res.setHeader("Content-Length", String(file.sizeBytes));
    res.setHeader("Content-Disposition", `attachment; filename="${safeName}"`);
    res.setHeader("Content-Security-Policy", "sandbox");
    res.send(file.content);
  });

  router.post("/clients/:id/profile/versions/:versionId/request-changes", ...writeGate, async (req, res) => {
    const auth = requireAuthContext(res);
    const orgId = requireOrgId(res);
    const client = await loadClient(orgId, String(req.params.id));
    const version = await loadVersion(client, String(req.params.versionId));
    const body = ChangesBody.parse(req.body);
    const now = new Date();
    const updated = await db.transaction(async (tx) => {
      const snapshot = version.snapshot ?? (await snapshotOf(tx, client, version.content));
      const [row] = await tx
        .update(clientProfileVersionsTable)
        .set({ status: "changes_requested", snapshot, respondedAt: now, changeRequest: body.changeRequest, updatedAt: now })
        .where(and(eq(clientProfileVersionsTable.id, version.id), inArray(clientProfileVersionsTable.status, ["draft", "sent"])))
        .returning();
      if (!row) throw conflict("PROFILE_VERSION_LOCKED", "This version has already been answered.");
      await closeLinks(tx, version.id);
      return row;
    });
    await recordAudit(db, {
      ...actorFor(req, auth, orgId),
      action: "client.profile_changes_requested",
      targetType: "client",
      targetId: client.id,
      details: { versionId: version.id, versionNumber: version.versionNumber, method: "recorded_by_staff" },
    });
    res.json({ version: toVersionJson(updated) });
  });

  return router;
}
