// lib/data/repo-core.ts — users, clients, physician orders, visits, schedule.
// Every function branches: demo store (in-memory, rule-enforcing) vs Supabase
// (RLS + DB triggers enforce the same rules). UI never touches either directly.
import "server-only";

import { isDemoMode } from "@/lib/demo/mode";
import { isApiAuth } from "@/lib/auth/mode";
import { apiFetch, errorMessage } from "@/lib/api/client";
import { listAccountDirectory } from "@/lib/auth/directory";
import { invalidateClients, listClientRecords } from "@/lib/data/clients-api";
import type { ClientIntakeExtras } from "@/lib/api/admin";
import { agencyAddDays, agencyDayRangeUtc, agencyToUtcIso, utcIsoToAgencyDate } from "@workspace/time";
import { getDemoStore, type AuditContext } from "@/lib/data/demo/store";
import { createDataClient, createServiceClient } from "@/lib/supabase/server";
import type {
  Client, PhysicianOrder, RecurringVisitTemplate, Role, StaffUser, TrainingRecord,
  Visit, VisitStatus, VisitType, VisitWithNames
} from "@/lib/supabase/types";

function age(dob: string): number {
  const b = new Date(dob);
  const now = new Date();
  let a = now.getFullYear() - b.getFullYear();
  const m = now.getMonth() - b.getMonth();
  if (m < 0 || (m === 0 && now.getDate() < b.getDate())) a--;
  return a;
}

/** A real client record may not have a date of birth yet; no date, no age. */
function ageOf(dob: string | null | undefined): number | undefined {
  if (!dob) return undefined;
  const n = age(dob);
  return Number.isFinite(n) ? n : undefined;
}

/** Postgres `point` arrives as {x,y} — normalize to {lat,lng}. */
export function normalizeGps(p: unknown): { lat: number; lng: number } | null {
  if (!p || typeof p !== "object") return null;
  const o = p as { lat?: number; lng?: number; x?: number; y?: number };
  const lat = o.lat ?? o.x;
  const lng = o.lng ?? o.y;
  return lat != null && lng != null ? { lat, lng } : null;
}

function mapClientRow(row: Record<string, unknown>): Client {
  return { ...(row as unknown as Client), residence_gps: normalizeGps(row.residence_gps) };
}

// ═══ users ═══════════════════════════════════════════════════════════════

/**
 * Everyone who can appear in a staff list: the organization's REAL accounts
 * (from the API) first, then the synthetic demo staff that have no account
 * yet. A demo entry whose email now belongs to a real account is hidden.
 */
export async function listUsers(): Promise<StaffUser[]> {
  const accounts = await listAccountDirectory();
  let staff: StaffUser[];
  if (isDemoMode()) {
    staff = [...getDemoStore().data.users];
  } else {
    const { data, error } = await createDataClient().from("users").select("*").order("full_name");
    if (error) throw new Error(error.message);
    staff = (data ?? []) as StaffUser[];
  }
  const taken = new Set(accounts.map((a) => a.email.toLowerCase()));
  return [...accounts, ...staff.filter((u) => !taken.has(u.email.toLowerCase()))];
}

export async function getUser(id: string): Promise<StaffUser | null> {
  const account = (await listAccountDirectory()).find((u) => u.id === id);
  if (account) return account;
  if (isDemoMode()) return getDemoStore().data.users.find((u) => u.id === id) ?? null;
  const { data } = await createDataClient().from("users").select("*").eq("id", id).maybeSingle();
  return (data as StaffUser) ?? null;
}

export async function listFieldStaff(): Promise<StaffUser[]> {
  const users = await listUsers();
  return users.filter((u) => u.role === "Field_Staff" && u.status === "Active");
}

export async function createUser(
  input: { email: string; full_name: string; role: Role },
  ctx: AuditContext
): Promise<{ ok: boolean; error?: string }> {
  if (isDemoMode()) {
    const store = getDemoStore();
    if (store.data.users.some((u) => u.email === input.email)) {
      return { ok: false, error: "A user with that email already exists." };
    }
    const user: StaffUser = {
      id: crypto.randomUUID(), email: input.email, full_name: input.full_name,
      role: input.role, status: "Active",
      license_number: null, license_expiration_date: null, training_completed: []
    };
    store.data.users.push(user);
    store.audit("users", "INSERT", user.id, null, { ...user }, ctx);
    return { ok: true };
  }
  const appUrl = process.env.NEXT_PUBLIC_APP_URL ?? "";
  const { data: invited, error: inviteError } =
    await createServiceClient().auth.admin.inviteUserByEmail(input.email, {
      redirectTo: `${appUrl}/auth/callback?next=/auth/reset`,
      data: { full_name: input.full_name },
    });
  if (inviteError || !invited?.user) {
    return {
      ok: false,
      error: inviteError?.message?.includes("already been registered")
        ? "An account with that email already exists in Supabase Auth."
        : `Invite failed: ${inviteError?.message ?? "no user returned"}`,
    };
  }
  const { error } = await createDataClient().from("users").insert({
    id: invited.user.id, email: input.email, full_name: input.full_name,
    role: input.role, status: "Active"
  });
  if (error) return { ok: false, error: error.message };
  return { ok: true };
}

export async function updateUser(
  id: string,
  patch: Partial<Pick<StaffUser, "full_name" | "role" | "status" | "license_number" | "license_expiration_date" | "training_completed">>,
  ctx: AuditContext
): Promise<{ ok: boolean; error?: string }> {
  if (isDemoMode()) {
    const store = getDemoStore();
    const user = store.data.users.find((u) => u.id === id);
    if (!user) return { ok: false, error: "User not found." };
    const old = { ...user };
    Object.assign(user, patch);
    store.audit("users", "UPDATE", id, old, { ...user }, ctx);
    return { ok: true };
  }
  const { error } = await createDataClient().from("users").update(patch).eq("id", id);
  return error ? { ok: false, error: error.message } : { ok: true };
}

/** Staff & credentials → "Record renewal": replaces/extends a credential. */
export async function recordCredentialRenewal(
  userId: string,
  renewal: { kind: "license"; expiration_date: string } | { kind: "training"; record: TrainingRecord },
  ctx: AuditContext
): Promise<{ ok: boolean; error?: string }> {
  const user = await getUser(userId);
  if (!user) return { ok: false, error: "User not found." };
  if (renewal.kind === "license") {
    return updateUser(userId, { license_expiration_date: renewal.expiration_date }, ctx);
  }
  const training = [
    ...user.training_completed.filter((t) => t.course !== renewal.record.course),
    renewal.record
  ];
  return updateUser(userId, { training_completed: training }, ctx);
}

// ═══ clients ═════════════════════════════════════════════════════════════

/** PostgREST returns at most 1000 rows per request; page through larger sets. */
const CLIENT_PAGE_SIZE = 1000;

export async function listClients(
  search?: string,
  /** Row cap. Omit → 200 (screen listings). `null` → every client, paged. */
  opts: { limit?: number | null } = {}
): Promise<Client[]> {
  const cap = opts.limit === undefined ? 200 : opts.limit;
  if (isDemoMode()) {
    // Real records first (the API's `clients` table, incl. converted leads),
    // then the synthetic demo clients — the same merge the staff list does.
    // A demo client that has already been copied into the database as a
    // practice record shows once — as that record, which has a working page.
    // Every demo client is flagged practice data (sample_key = its own id).
    const records = await listClientRecords();
    const copied = new Set(records.map((r) => r.sample_key).filter(Boolean));
    const demo = getDemoStore().data.clients
      .filter((c) => !copied.has(c.id))
      .map((c) => ({ ...c, sample_key: c.id }));
    let rows = [...records, ...demo].map((c) => ({ ...c, calculated_age: ageOf(c.date_of_birth) }));
    if (search) {
      const q = search.toLowerCase();
      rows = rows.filter((c) =>
        c.first_name.toLowerCase().includes(q) ||
        c.last_name.toLowerCase().includes(q) ||
        c.medicaid_id.toLowerCase().includes(q)
      );
    }
    return rows.sort((a, b) => a.last_name.localeCompare(b.last_name)).slice(0, cap ?? undefined);
  }
  // The search term is interpolated into a PostgREST filter expression, where
  // commas/parentheses/quotes are syntax. Names and Medicaid IDs never need them.
  const safeSearch = search?.replace(/[,()"\\%]/g, " ").trim();
  const rows: Record<string, unknown>[] = [];
  for (let offset = 0; ; ) {
    const pageSize = cap === null ? CLIENT_PAGE_SIZE : Math.min(CLIENT_PAGE_SIZE, cap - rows.length);
    if (pageSize <= 0) break;
    let query = createDataClient()
      .from("v_clients").select("*")
      .order("last_name").order("id")
      .range(offset, offset + pageSize - 1);
    if (safeSearch) {
      query = query.or(`last_name.ilike.%${safeSearch}%,first_name.ilike.%${safeSearch}%,medicaid_id.ilike.%${safeSearch}%`);
    }
    const { data, error } = await query;
    if (error) throw new Error(error.message);
    rows.push(...((data ?? []) as Record<string, unknown>[]));
    if (!data || data.length < pageSize) break;
    offset += data.length;
  }
  return rows.map(mapClientRow);
}

export async function getClient(id: string): Promise<Client | null> {
  const record = (await listClientRecords()).find((c) => c.id === id);
  if (record) return { ...record, calculated_age: ageOf(record.date_of_birth) };
  if (isDemoMode()) {
    const c = getDemoStore().data.clients.find((x) => x.id === id);
    return c ? { ...c, calculated_age: ageOf(c.date_of_birth) } : null;
  }
  const { data } = await createDataClient().from("v_clients").select("*").eq("id", id).maybeSingle();
  return data ? mapClientRow(data) : null;
}

export async function createClientRecord(
  input: Omit<Client, "id" | "calculated_age">,
  ctx: AuditContext,
  opts: {
    sourceLeadId?: string;
    /** Guardian, rep payee and care team from intake; stored only by the API. */
    extras?: ClientIntakeExtras;
  } = {}
): Promise<{ ok: boolean; id?: string; error?: string }> {
  // With real sign-in the record goes to the API's `clients` table, where it
  // survives a reload. Passing the inquiry it came from converts that inquiry
  // in the same write.
  if (isApiAuth()) {
    try {
      const res = await apiFetch<{ client: { id: string } }>("/clients", {
        method: "POST",
        json: {
          firstName: input.first_name,
          middleName: input.middle_name ?? "",
          lastName: input.last_name,
          email: input.email ?? "",
          phone: input.phone ?? "",
          phoneCell: input.phone_cell ?? "",
          gender: input.gender ?? "",
          admissionDate: input.admission_date ?? "",
          address1: input.address1 ?? "",
          city: input.city ?? "",
          state: input.state ?? "",
          zip: input.zip ?? "",
          medicaidId: input.medicaid_id,
          dateOfBirth: input.date_of_birth,
          activeDiagnoses: input.active_diagnoses,
          insuranceProvider: input.insurance_provider ?? "",
          servicePlanStart: input.service_plan_start ?? "",
          servicePlanEnd: input.service_plan_end ?? "",
          authorizedSccHoursPerWeek: input.authorized_scc_hours_per_week,
          authorizedNmtTripsPerWeek: input.authorized_nmt_trips_per_week,
          authorizedJcHoursPerWeek: input.authorized_jc_hours_per_week,
          authorizedDhHoursPerWeek: input.authorized_dh_hours_per_week,
          authorizedEiHoursPerWeek: input.authorized_ei_hours_per_week,
          caseManagerName: input.case_manager_name ?? "",
          ccbName: input.ccb_name ?? "",
          ccbPhone: input.ccb_phone ?? "",
          ccbEmail: input.ccb_email ?? "",
          ccbAddress1: input.ccb_address1 ?? "",
          ccbCity: input.ccb_city ?? "",
          ccbState: input.ccb_state ?? "",
          ccbZip: input.ccb_zip ?? "",
          residenceLat: input.residence_gps?.lat ?? null,
          residenceLng: input.residence_gps?.lng ?? null,
          sourceLeadId: opts.sourceLeadId,
          ...opts.extras,
        },
      });
      invalidateClients();
      return { ok: true, id: res.client.id };
    } catch (e) {
      return { ok: false, error: errorMessage(e) };
    }
  }
  if (isDemoMode()) {
    const store = getDemoStore();
    const client: Client = { ...input, id: crypto.randomUUID() };
    store.data.clients.push(client);
    store.audit("clients", "INSERT", client.id, null, { ...client }, ctx);
    return { ok: true, id: client.id };
  }
  // The legacy Supabase table has no columns for the agency's contact
  // details; those live only in the API's clients table.
  /* eslint-disable @typescript-eslint/no-unused-vars */
  const { residence_gps, ccb_phone, ccb_email, ccb_address1, ccb_city, ccb_state, ccb_zip, ...rest } = input;
  /* eslint-enable @typescript-eslint/no-unused-vars */
  const { data, error } = await createDataClient()
    .from("clients")
    .insert({ ...rest, residence_gps: residence_gps ? `(${residence_gps.lat},${residence_gps.lng})` : null })
    .select("id")
    .single();
  if (error) return { ok: false, error: error.message };
  return { ok: true, id: data.id as string };
}

// ═══ physician orders ═════════════════════════════════════════════════════

export async function listPhysicianOrders(clientId?: string): Promise<PhysicianOrder[]> {
  if (isDemoMode()) {
    const all = getDemoStore().data.physicianOrders;
    return clientId ? all.filter((o) => o.client_id === clientId) : [...all];
  }
  let q = createDataClient().from("physician_orders").select("*").order("effective_date", { ascending: false });
  if (clientId) q = q.eq("client_id", clientId);
  const { data, error } = await q;
  if (error) throw new Error(error.message);
  return (data ?? []) as PhysicianOrder[];
}

/** The order that makes a visit on `date` legal for this client, if any. */
export async function activeOrderForClient(clientId: string, date: string): Promise<PhysicianOrder | null> {
  const orders = await listPhysicianOrders(clientId);
  return (
    orders.find(
      (o) => o.effective_date <= date && (!o.expiration_date || o.expiration_date >= date)
    ) ?? null
  );
}

export async function createPhysicianOrder(
  input: Omit<PhysicianOrder, "id">,
  ctx: AuditContext
): Promise<{ ok: boolean; error?: string }> {
  if (isDemoMode()) {
    const store = getDemoStore();
    const order: PhysicianOrder = { ...input, id: crypto.randomUUID() };
    store.data.physicianOrders.push(order);
    store.audit("physician_orders", "INSERT", order.id, null, { ...order }, ctx);
    return { ok: true };
  }
  const { error } = await createDataClient().from("physician_orders").insert(input);
  return error ? { ok: false, error: error.message } : { ok: true };
}

// ═══ visits ═══════════════════════════════════════════════════════════════

export interface VisitFilter {
  staffId?: string;
  clientId?: string;
  from?: string; // inclusive ISO date
  to?: string;   // inclusive ISO date
  excludeCancelled?: boolean;
}

export async function listVisits(filter: VisitFilter = {}): Promise<VisitWithNames[]> {
  if (isDemoMode()) {
    const { visits, clients, users } = getDemoStore().data;
    return visits
      .filter((v) => {
        if (filter.staffId && v.staff_id !== filter.staffId) return false;
        if (filter.clientId && v.client_id !== filter.clientId) return false;
        const day = utcIsoToAgencyDate(v.scheduled_start);
        if (filter.from && day < filter.from) return false;
        if (filter.to && day > filter.to) return false;
        if (filter.excludeCancelled && v.status === "Cancelled") return false;
        return true;
      })
      .map((v) => {
        const c = clients.find((x) => x.id === v.client_id);
        const s = users.find((x) => x.id === v.staff_id);
        return {
          ...v,
          client_name: c ? `${c.first_name} ${c.last_name}` : "Client",
          staff_name: s?.full_name ?? "Staff"
        };
      })
      .sort((a, b) => a.scheduled_start.localeCompare(b.scheduled_start));
  }

  let q = createDataClient()
    .from("visits")
    .select("*, clients(first_name,last_name), staff:users!visits_staff_id_fkey(full_name)")
    .order("scheduled_start");
  if (filter.staffId) q = q.eq("staff_id", filter.staffId);
  if (filter.clientId) q = q.eq("client_id", filter.clientId);
  // Agency-local day bounds expressed as UTC instants (timestamptz column).
  if (filter.from) q = q.gte("scheduled_start", agencyDayRangeUtc(filter.from, filter.from).fromUtc);
  if (filter.to) q = q.lt("scheduled_start", agencyDayRangeUtc(filter.to, filter.to).toUtc);
  if (filter.excludeCancelled) q = q.neq("status", "Cancelled");
  const { data, error } = await q;
  if (error) throw new Error(error.message);
  return (data ?? []).map((row: Record<string, unknown>) => {
    const c = row.clients as { first_name?: string; last_name?: string } | null;
    const s = row.staff as { full_name?: string } | null;
    return {
      ...(row as unknown as Visit),
      client_name: c ? `${c.first_name} ${c.last_name}` : "Client",
      staff_name: s?.full_name ?? "Staff"
    };
  });
}

export async function getVisit(id: string): Promise<(VisitWithNames & { client: Client | null }) | null> {
  if (isDemoMode()) {
    const store = getDemoStore().data;
    const v = store.visits.find((x) => x.id === id);
    if (!v) return null;
    const c = store.clients.find((x) => x.id === v.client_id) ?? null;
    const s = store.users.find((x) => x.id === v.staff_id);
    return {
      ...v,
      client_name: c ? `${c.first_name} ${c.last_name}` : "Client",
      staff_name: s?.full_name ?? "Staff",
      client: c ? { ...c, calculated_age: age(c.date_of_birth) } : null
    };
  }
  const { data } = await createDataClient()
    .from("visits")
    .select("*, clients(*), staff:users!visits_staff_id_fkey(full_name)")
    .eq("id", id)
    .maybeSingle();
  if (!data) return null;
  const c = data.clients as Record<string, unknown> | null;
  const s = data.staff as { full_name?: string } | null;
  const client = c ? mapClientRow(c) : null;
  return {
    ...(data as unknown as Visit),
    client_name: client ? `${client.first_name} ${client.last_name}` : "Client",
    staff_name: s?.full_name ?? "Staff",
    client
  };
}

/**
 * Create/reschedule a visit. Business Rule #3 (active physician order) is
 * enforced by the DB trigger / demo-store rule — errors surface verbatim so
 * the schedule UI can show the red "cannot be saved" state.
 */
export async function saveVisit(
  visit: Omit<Visit, "id"> & { id?: string },
  ctx: AuditContext
): Promise<{ ok: boolean; id?: string; error?: string }> {
  const full: Visit = { ...visit, id: visit.id ?? crypto.randomUUID() } as Visit;
  if (isDemoMode()) {
    try {
      getDemoStore().upsertVisit(full, ctx);
      return { ok: true, id: full.id };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }
  const { error } = await createDataClient().from("visits").upsert(
    {
      id: full.id, client_id: full.client_id, staff_id: full.staff_id,
      visit_type: full.visit_type, scheduled_start: full.scheduled_start,
      scheduled_end: full.scheduled_end, physician_order_id: full.physician_order_id,
      status: full.status, cancellation_reason: full.cancellation_reason ?? null,
      template_id: full.template_id ?? null
    },
    { onConflict: "id" }
  );
  if (error) return { ok: false, error: error.message };
  return { ok: true, id: full.id };
}

export async function updateVisitStatus(
  id: string,
  status: VisitStatus,
  ctx: AuditContext,
  cancellationReason?: string
): Promise<{ ok: boolean; error?: string }> {
  if (isDemoMode()) {
    const store = getDemoStore();
    const v = store.data.visits.find((x) => x.id === id);
    if (!v) return { ok: false, error: "Visit not found." };
    const old = { ...v };
    v.status = status;
    if (cancellationReason !== undefined) v.cancellation_reason = cancellationReason;
    store.audit("visits", "UPDATE", id, old, { ...v }, ctx);
    return { ok: true };
  }
  const patch: Record<string, unknown> = { status };
  if (cancellationReason !== undefined) patch.cancellation_reason = cancellationReason;
  const { error } = await createDataClient().from("visits").update(patch).eq("id", id);
  return error ? { ok: false, error: error.message } : { ok: true };
}

// ═══ recurring visit templates ════════════════════════════════════════════

export async function listRecurringTemplates(): Promise<RecurringVisitTemplate[]> {
  if (isDemoMode()) return [...getDemoStore().data.recurringTemplates];
  const { data, error } = await createDataClient().from("recurring_visit_templates").select("*");
  if (error) throw new Error(error.message);
  return (data ?? []) as RecurringVisitTemplate[];
}

export async function saveRecurringTemplate(
  tpl: Omit<RecurringVisitTemplate, "id"> & { id?: string },
  ctx: AuditContext
): Promise<{ ok: boolean; error?: string }> {
  const full: RecurringVisitTemplate = { ...tpl, id: tpl.id ?? crypto.randomUUID() };
  if (isDemoMode()) {
    const store = getDemoStore();
    const existing = store.data.recurringTemplates.find((t) => t.id === full.id);
    if (existing) {
      const old = { ...existing };
      Object.assign(existing, full);
      store.audit("recurring_visit_templates", "UPDATE", full.id, old, { ...existing }, ctx);
    } else {
      store.data.recurringTemplates.push(full);
      store.audit("recurring_visit_templates", "INSERT", full.id, null, { ...full }, ctx);
    }
    return { ok: true };
  }
  const { error } = await createDataClient().from("recurring_visit_templates").upsert(full, { onConflict: "id" });
  return error ? { ok: false, error: error.message } : { ok: true };
}

/**
 * Generate this week's visit instances from active templates (idempotent —
 * skips slots that already have a visit for that template+date). Per-instance
 * overrides = edit the generated visit; the template stays untouched.
 */
export async function generateVisitsFromTemplates(
  weekMondayIso: string,
  ctx: AuditContext
): Promise<{ created: number; errors: string[] }> {
  const templates = (await listRecurringTemplates()).filter((t) => t.active);
  const existing = await listVisits({ from: weekMondayIso, to: addDaysIso(weekMondayIso, 6) });
  const errors: string[] = [];
  let created = 0;

  for (const t of templates) {
    // weekday: 0=Sun…6=Sat; week starts Monday.
    const offset = (t.weekday + 6) % 7;
    const date = addDaysIso(weekMondayIso, offset);
    const already = existing.some((v) => v.template_id === t.id && utcIsoToAgencyDate(v.scheduled_start) === date);
    if (already) continue;
    const res = await saveVisit(
      {
        client_id: t.client_id, staff_id: t.staff_id, visit_type: t.visit_type,
        // Template times are agency wall-clock; the column is timestamptz (UTC).
        scheduled_start: agencyToUtcIso(date, t.start_time.slice(0, 5)),
        scheduled_end: agencyToUtcIso(date, t.end_time.slice(0, 5)),
        physician_order_id: t.physician_order_id, status: "Scheduled", template_id: t.id
      },
      ctx
    );
    if (res.ok) created++;
    else errors.push(res.error ?? "unknown error");
  }
  return { created, errors };
}

function addDaysIso(iso: string, days: number): string {
  return agencyAddDays(iso, days);
}
