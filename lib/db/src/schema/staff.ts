// lib/db/src/schema/staff.ts — what the agency keeps about a staff member
// beyond the account itself.
//
//   staff_profiles   one row per account, made when the person is added (or
//                    the first time an older account's profile is saved):
//                    hire date, job title, phone, the weekly availability the
//                    scheduler plans around, and whether they did Relias
//                    training at a previous employer — with that employer's
//                    name, so the agency can ask Relias to transfer it
//   staff_documents  the paperwork on file for the person: driver's license,
//                    auto insurance card, professional licenses and
//                    certificates. Stored in the database, like client files.
//                    A document filed against a credentialing requirement is
//                    that requirement's evidence: its expiry date is what the
//                    staff screen, claim readiness and the renewal reminders
//                    all read (staff_credentials holds the resulting row)
import { boolean, check, customType, date, index, integer, jsonb, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { organizationsTable, usersTable } from "./access";
import { requirementsTable } from "./requirements";

export const WEEK_DAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const;
export type WeekDay = (typeof WEEK_DAYS)[number];

/** One day of the week a person can work: whether at all, and between which times (HH:MM, 24-hour). */
export interface DayAvailability {
  available: boolean;
  start: string;
  end: string;
}

export interface StaffAvailability {
  days: Partial<Record<WeekDay, DayAvailability>>;
  /** Anything the grid cannot say: "no Sundays in summer", "can flex Tuesdays". */
  notes: string;
}

/** The largest document the staff folder accepts. */
export const STAFF_DOCUMENT_MAX_BYTES = 10 * 1024 * 1024;

/** What the staff folder accepts: documents and photographs of documents. */
export const STAFF_DOCUMENT_CONTENT_TYPES = [
  "application/pdf",
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/heic",
  "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
] as const;

const bytea = customType<{ data: Buffer; driverData: Buffer }>({
  dataType() {
    return "bytea";
  },
});

const timestamps = {
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
};

export const staffProfilesTable = pgTable(
  "staff_profiles",
  {
    userId: uuid("user_id")
      .primaryKey()
      .references(() => usersTable.id, { onDelete: "cascade" }),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizationsTable.id, { onDelete: "cascade" }),
    hireDate: date("hire_date"),
    jobTitle: text("job_title"),
    phone: text("phone"),
    /** Null until someone has asked; then yes or no. */
    hadPriorRelias: boolean("had_prior_relias"),
    /** The employer whose Relias account holds the earlier training, for the transfer request. */
    priorReliasEmployer: text("prior_relias_employer"),
    /** The day Relias confirmed the earlier training was moved across; null while that is still to do. */
    reliasTransferredOn: date("relias_transferred_on"),
    availability: jsonb("availability").$type<StaffAvailability>(),
    ...timestamps,
  },
  (t) => [index("idx_staff_profiles_org").on(t.orgId)]
);

export const staffDocumentsTable = pgTable(
  "staff_documents",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizationsTable.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => usersTable.id, { onDelete: "cascade" }),
    /**
     * The credentialing requirement this document is evidence for
     * ("drivers_license", "auto_insurance", "professional_license" …); null
     * for paperwork that proves nothing in the registry.
     */
    requirementId: text("requirement_id").references(() => requirementsTable.id, { onDelete: "set null" }),
    /** What the document is, as shown in the list: "Driver's license", "RN license", "CPR card". */
    label: text("label").notNull(),
    /** The license, policy or certificate number, when it has one. */
    documentNumber: text("document_number"),
    issuedOn: date("issued_on"),
    /** A passed date is what makes the document due for renewal. */
    expiresOn: date("expires_on"),
    fileName: text("file_name").notNull(),
    contentType: text("content_type").notNull(),
    sizeBytes: integer("size_bytes").notNull(),
    content: bytea("content").notNull(),
    notes: text("notes"),
    uploadedByUserId: uuid("uploaded_by_user_id").references(() => usersTable.id, { onDelete: "set null" }),
    ...timestamps,
  },
  (t) => [
    index("idx_staff_documents_user").on(t.userId),
    index("idx_staff_documents_org_expires").on(t.orgId, t.expiresOn),
    check("staff_documents_size_check", sql`${t.sizeBytes} > 0 and ${t.sizeBytes} <= ${sql.raw(String(STAFF_DOCUMENT_MAX_BYTES))}`),
    check("staff_documents_dates_check", sql`${t.expiresOn} is null or ${t.issuedOn} is null or ${t.expiresOn} >= ${t.issuedOn}`),
  ]
);

export type StaffProfileRow = typeof staffProfilesTable.$inferSelect;
export type StaffDocumentRow = typeof staffDocumentsTable.$inferSelect;
