// app/admin/clients/actions.ts — client intake server action (repo-backed).
"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { requireFeature } from "@/lib/auth/session";
import { createClientRecord as repoCreateClient } from "@/lib/data/repo-core";
import type { ClientIntakeExtras } from "@/lib/api/admin";

const ClientSchema = z.object({
  first_name: z.string().min(1),
  middle_name: z.string().max(120).optional(),
  last_name: z.string().min(1),
  email: z.string().regex(/^$|^[^\s@]+@[^\s@]+\.[^\s@]+$/, "Enter a valid email address.").optional(),
  phone: z.string().max(40).optional(),
  phone_cell: z.string().max(40).optional(),
  gender: z.enum(["", "Male", "Female", "Other", "Unknown"]).optional(),
  admission_date: z.string().regex(/^$|^\d{4}-\d{2}-\d{2}$/).optional(),
  address1: z.string().max(200).optional(),
  city: z.string().max(120).optional(),
  state: z.string().max(2).optional(),
  zip: z.string().max(10).optional(),
  medicaid_id: z.string().min(1),
  date_of_birth: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  insurance_provider: z.string().optional(),
  service_plan_start: z.string().optional(),
  service_plan_end: z.string().optional(),
  authorized_scc_hours_per_week: z.coerce.number().min(0),
  authorized_nmt_trips_per_week: z.coerce.number().int().min(0),
  case_manager_name: z.string().optional(),
  ccb_name: z.string().optional(),
  ccb_phone: z.string().max(40).optional(),
  ccb_email: z.string().regex(/^$|^[^\s@]+@[^\s@]+\.[^\s@]+$/, "Enter a valid email address for the Case Management Agency.").optional(),
  ccb_address1: z.string().max(200).optional(),
  ccb_city: z.string().max(120).optional(),
  ccb_state: z.string().max(2).optional(),
  ccb_zip: z.string().max(10).optional(),
  active_diagnoses: z.array(z.object({ code: z.string(), description: z.string() })),
  /** The inquiry this client comes from (Leads → Convert to client). */
  source_lead_id: z.string().uuid().optional(),
  /**
   * The guardian, the rep payee and the care team, in the API's own field
   * names. Passed through as they are: the API validates them and decides
   * whether the caller may add contacts.
   */
  extras: z.record(z.string(), z.unknown()).optional()
});

export async function createClientRecord(input: unknown): Promise<{ ok: boolean; error?: string; id?: string }> {
  const ctx = await requireFeature("clients.core", "Admin", "Scheduler");
  const parsed = ClientSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: parsed.error.issues.map((i) => i.message).join("; ") };
  const d = parsed.data;

  const res = await repoCreateClient(
    {
      first_name: d.first_name,
      middle_name: d.middle_name || null,
      last_name: d.last_name,
      email: d.email || null,
      phone: d.phone || null,
      phone_cell: d.phone_cell || null,
      gender: d.gender || null,
      admission_date: d.admission_date || null,
      address1: d.address1 || null,
      city: d.city || null,
      state: d.state || null,
      zip: d.zip || null,
      medicaid_id: d.medicaid_id,
      date_of_birth: d.date_of_birth,
      active_diagnoses: d.active_diagnoses,
      insurance_provider: d.insurance_provider || null,
      service_plan_start: d.service_plan_start || null,
      service_plan_end: d.service_plan_end || null,
      authorized_scc_hours_per_week: d.authorized_scc_hours_per_week,
      authorized_nmt_trips_per_week: d.authorized_nmt_trips_per_week,
      authorized_jc_hours_per_week: 0,
      authorized_dh_hours_per_week: 0,
      authorized_ei_hours_per_week: 0,
      case_manager_name: d.case_manager_name || null,
      ccb_name: d.ccb_name || null,
      ccb_phone: d.ccb_phone || null,
      ccb_email: d.ccb_email || null,
      ccb_address1: d.ccb_address1 || null,
      ccb_city: d.ccb_city || null,
      ccb_state: d.ccb_state || null,
      ccb_zip: d.ccb_zip || null,
      residence_gps: null
    },
    ctx.auditCtx,
    { sourceLeadId: d.source_lead_id, extras: d.extras as ClientIntakeExtras | undefined }
  );
  if (res.ok) {
    revalidatePath("/admin/clients");
    if (d.source_lead_id) revalidatePath("/admin/leads");
  }
  return res;
}
