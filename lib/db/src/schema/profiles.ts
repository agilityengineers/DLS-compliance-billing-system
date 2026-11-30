// lib/db/src/schema/profiles.ts — the person-centered profile every client
// must have on file, and the record that the client saw and approved it.
//
//   client_profile_versions   one row per version of a client's profile. A
//                             version is written as a draft, sent for review,
//                             and then either approved or sent back with what
//                             should change; a revision is a NEW row, so every
//                             version anyone was shown is kept as it was.
//                             Approval is good for a year (`review_due_on`).
//   client_profile_reviews    the single-use link a version is reviewed
//                             through: who it was sent to, when it lapses,
//                             and how many times its check was failed. Only
//                             the link's hash is stored, as with invitations.
//
// The profile is the agency's own: each agency on a client's team keeps one,
// geared to the services IT provides. So besides the five sections every
// profile has, a version carries a section per service — the client's
// current skills, the skills being developed, their abilities and goals in
// that service.
import { boolean, check, date, index, integer, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { organizationsTable, usersTable } from "./access";
import { clientFilesTable, clientsTable } from "./clients";

/** draft → sent → approved | changes_requested. A draft can also be withdrawn back from sent. */
export const PROFILE_STATUSES = ["draft", "sent", "changes_requested", "approved"] as const;
export type ProfileStatus = (typeof PROFILE_STATUSES)[number];

/**
 * How the approval was given: through the emailed link, in person on a staff
 * member's device, or on a signed paper copy that was then uploaded.
 */
export const PROFILE_APPROVAL_METHODS = ["link", "in_person", "paper"] as const;
export type ProfileApprovalMethod = (typeof PROFILE_APPROVAL_METHODS)[number];

/** Who reviews: the client themself, or their guardian when they have one. */
export const PROFILE_REVIEWER_ROLES = ["client", "guardian"] as const;
export type ProfileReviewerRole = (typeof PROFILE_REVIEWER_ROLES)[number];

/** The five sections every profile has; each is a list of short statements in the client's voice. */
export const PROFILE_SECTION_KEYS = ["admire", "importantTo", "hopesDreams", "supportMe", "communicate"] as const;
export type ProfileSectionKey = (typeof PROFILE_SECTION_KEYS)[number];

/** What the profile says about one service the agency provides to the client. */
export interface ProfileServiceSection {
  /** The service's name as it should read on the profile, e.g. "Job Development". */
  service: string;
  currentSkills: string[];
  developingSkills: string[];
  abilities: string[];
  goals: string[];
}

export interface ProfileContent {
  sections: Record<ProfileSectionKey, string[]>;
  services: ProfileServiceSection[];
  /** Show the client's photo from the face sheet. */
  includePhoto: boolean;
  /** List the client's team (case manager, other agencies) on the profile. */
  includeTeam: boolean;
}

/** One team member as the profile lists them. */
export interface ProfileTeamMember {
  role: string;
  name: string;
  organization: string | null;
  serviceType: string | null;
  phone: string | null;
  email: string | null;
}

/**
 * What the reviewer was shown besides the content: the client's name and the
 * team as they stood when the version was sent. Kept with the version so the
 * approved record does not change when a contact is edited later.
 */
export interface ProfileSnapshot {
  clientName: string;
  team: ProfileTeamMember[];
}

const timestamps = {
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
};

export const clientProfileVersionsTable = pgTable(
  "client_profile_versions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizationsTable.id, { onDelete: "cascade" }),
    clientId: uuid("client_id")
      .notNull()
      .references(() => clientsTable.id, { onDelete: "cascade" }),
    /** 1, 2, 3 … per client. */
    versionNumber: integer("version_number").notNull(),
    status: text("status").$type<ProfileStatus>().notNull().default("draft"),
    content: jsonb("content").$type<ProfileContent>().notNull(),
    /** Set when the version is sent or approved; null while it is still a draft. */
    snapshot: jsonb("snapshot").$type<ProfileSnapshot>(),
    createdByUserId: uuid("created_by_user_id").references(() => usersTable.id, { onDelete: "set null" }),

    // ── sent for review ────────────────────────────────────────────────────
    sentAt: timestamp("sent_at", { withTimezone: true }),
    sentByUserId: uuid("sent_by_user_id").references(() => usersTable.id, { onDelete: "set null" }),
    /** Who it went to, for the timeline: a name and whether they are the client or the guardian. */
    sentToName: text("sent_to_name"),
    sentToRole: text("sent_to_role").$type<ProfileReviewerRole>(),

    // ── the answer ─────────────────────────────────────────────────────────
    respondedAt: timestamp("responded_at", { withTimezone: true }),
    /** What the reviewer asked to have changed (status changes_requested). */
    changeRequest: text("change_request"),
    approvalMethod: text("approval_method").$type<ProfileApprovalMethod>(),
    /** The name the approver typed (or, on paper, the name on the signature line). */
    approvedByName: text("approved_by_name"),
    approvedByRole: text("approved_by_role").$type<ProfileReviewerRole>(),
    /** A guardian approved and confirmed the client has seen the profile too. */
    clientAcknowledged: boolean("client_acknowledged"),
    /** For an in-person or paper approval: the staff member who took it. */
    witnessedByUserId: uuid("witnessed_by_user_id").references(() => usersTable.id, { onDelete: "set null" }),
    /** The signed paper copy, when that is how approval was given. */
    signedFileId: uuid("signed_file_id").references(() => clientFilesTable.id, { onDelete: "set null" }),
    approvalIp: text("approval_ip"),
    approvalUserAgent: text("approval_user_agent"),
    /** sha256 of the content and snapshot as approved, so a later edit of the row would show. */
    approvedContentHash: text("approved_content_hash"),
    /** A year after approval: the client approves their profile again each year. */
    reviewDueOn: date("review_due_on"),
    ...timestamps,
  },
  (t) => [
    uniqueIndex("uq_client_profile_versions_number").on(t.clientId, t.versionNumber),
    index("idx_client_profile_versions_org_status").on(t.orgId, t.status),
    check("client_profile_versions_status_check", sql`${t.status} in ('draft', 'sent', 'changes_requested', 'approved')`),
    check(
      "client_profile_versions_method_check",
      sql`${t.approvalMethod} is null or ${t.approvalMethod} in ('link', 'in_person', 'paper')`
    ),
    // An approval is a named act: it says who approved and how.
    check(
      "client_profile_versions_approval_check",
      sql`${t.status} <> 'approved' or (${t.approvedByName} is not null and ${t.approvalMethod} is not null and ${t.respondedAt} is not null)`
    ),
  ]
);

export const clientProfileReviewsTable = pgTable(
  "client_profile_reviews",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    versionId: uuid("version_id")
      .notNull()
      .references(() => clientProfileVersionsTable.id, { onDelete: "cascade" }),
    /** sha256 of the token in the link; the token itself is never stored. */
    tokenHash: text("token_hash").notNull().unique(),
    recipientName: text("recipient_name").notNull(),
    recipientEmail: text("recipient_email").notNull(),
    recipientRole: text("recipient_role").$type<ProfileReviewerRole>().notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    /** The first time the link was opened and its check passed. */
    openedAt: timestamp("opened_at", { withTimezone: true }),
    /** Wrong answers to the date-of-birth check; the link locks once there have been too many. */
    failedChecks: integer("failed_checks").notNull().default(0),
    /** Set when the reviewer answers, or when the agency withdraws or replaces the link. */
    closedAt: timestamp("closed_at", { withTimezone: true }),
    createdByUserId: uuid("created_by_user_id").references(() => usersTable.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("idx_client_profile_reviews_version").on(t.versionId)]
);

export type ClientProfileVersionRow = typeof clientProfileVersionsTable.$inferSelect;
export type ClientProfileReviewRow = typeof clientProfileReviewsTable.$inferSelect;
