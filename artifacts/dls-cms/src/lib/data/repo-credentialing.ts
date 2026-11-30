// lib/data/repo-credentialing.ts — the requirements registry and staff
// credential evidence.
//
// Same contract as the other repos: never let the UI touch a data client
// directly.
//
// WHERE THE REGISTRY LIVES. There is one registry per deployment, and which
// one this file reads follows how people sign in, not the demo-data switch:
//
//   real sign-in  — the API server (artifacts/api-server/src/routes/
//                   credentialing.ts), which persists to the `requirements`
//                   table. An Admin's toggle survives a reload, is what every
//                   other signed-in Admin sees, and is the copy the reminder
//                   job reads. This holds even while client, visit and billing
//                   records are still the synthetic dataset: the practice
//                   staff are evaluated against the agency's real rules.
//   demo sign-in  — the in-memory store, which resets on restart. Kept for
//                   design reviews that run without the API server.
//
// There is no silent fallback to the shipped defaults, and none to the demo
// store's copy of them: if the registry cannot be read, the caller is told,
// because quietly serving default policy to an agency that has edited theirs
// would mean billing decisions made against rules they never set.
import "server-only";

import { isDemoMode } from "@/lib/demo/mode";
import { isApiAuth } from "@/lib/auth/mode";
import { apiFetch } from "@/lib/api/client";
import { getDemoStore, type AuditContext } from "@/lib/data/demo/store";
import {
  ApiError,
  listRequirements as apiListRequirements,
  listStaffCredentials as apiListStaffCredentials,
  updateRequirement as apiUpdateRequirement,
  type Requirement as ApiRequirement
} from "@workspace/api-client-react";
import type { Requirement, StaffCredentialRecord, VerificationStatus } from "@workspace/credentialing";

/** The API's wire shape is the registry shape; narrow the open-ended fields. */
function fromApi(r: ApiRequirement): Requirement {
  return {
    ...r,
    source: r.source as Requirement["source"],
    verificationStatus: r.verificationStatus as VerificationStatus
  };
}

/**
 * Credential evidence for the organization's real accounts, from the API.
 * Empty without real sign-in or when the API cannot be reached: an account
 * then simply shows nothing on file, never someone else's evidence.
 */
async function listAccountCredentials(): Promise<StaffCredentialRecord[]> {
  if (!isApiAuth()) return [];
  try {
    return (await apiFetch<{ credentials: StaffCredentialRecord[] }>("/staff/credentials")).credentials;
  } catch {
    return [];
  }
}

/**
 * True only for the password-free design-review build: demo data AND demo
 * sign-in. Every other combination has an API server behind it, and the
 * registry there is the persisted one.
 */
function usesDemoRegistry(): boolean {
  return isDemoMode() && !isApiAuth();
}

/**
 * What the API said went wrong, in its own words where it gave any. The
 * registry routes answer `{ error: "…" }`; the session and role gates in
 * front of them answer `{ error: { message: "…" } }`.
 */
function apiFailureReason(e: unknown): string | null {
  if (!(e instanceof ApiError)) return null;
  const error = (e.data as { error?: unknown } | null)?.error;
  if (typeof error === "string" && error.trim()) return error.trim();
  const message = (error as { message?: unknown } | null | undefined)?.message;
  if (typeof message === "string" && message.trim()) return message.trim();
  return `The server answered ${e.status}.`;
}

/**
 * The registry could not be read. Thrown rather than answered with defaults:
 * every screen that evaluates staff against the registry stops and says so.
 */
export class RegistryUnavailableError extends Error {
  constructor(cause: unknown, reason = apiFailureReason(cause) ?? "The server could not be reached.") {
    super(
      `The credentialing requirements could not be loaded. ${reason} ` +
        "Nothing that depends on them is shown, because guessing at the rules could clear or block a claim wrongly. Reload to try again.",
      { cause }
    );
    this.name = "RegistryUnavailableError";
  }
}

/** Registry rows, in display order. Throws RegistryUnavailableError when they cannot be read. */
export async function listRequirements(): Promise<Requirement[]> {
  if (usesDemoRegistry()) return [...getDemoStore().data.requirements];
  let rows: ApiRequirement[];
  try {
    rows = await apiListRequirements();
  } catch (e) {
    throw new RegistryUnavailableError(e);
  }
  // Anything but a list is not a registry (a proxy's error page, say), and
  // must not be mistaken for an empty one: no rows would mean nothing gates.
  if (!Array.isArray(rows)) {
    throw new RegistryUnavailableError(rows, "The server's answer was not a list of requirements.");
  }
  return rows.map(fromApi);
}

/** Credential evidence. Pass a staff id to narrow; omit for the whole roster. */
export async function listStaffCredentials(staffId?: string): Promise<StaffCredentialRecord[]> {
  if (isDemoMode()) {
    // The practice staff's evidence lives in the demo store; the evidence for
    // the organization's REAL accounts (documents uploaded, checks recorded)
    // lives in the API. Both are read, the same merge the staff list does.
    const rows = [...getDemoStore().data.staffCredentials, ...(await listAccountCredentials())];
    return staffId ? rows.filter((r) => r.staff_id === staffId) : rows;
  }
  const rows = await apiListStaffCredentials(staffId ? { staffId } : undefined);
  return rows.map((r) => ({
    ...r,
    status: r.status as StaffCredentialRecord["status"]
  }));
}

export interface RequirementPatch {
  required?: boolean;
  gating?: boolean;
  verificationStatus?: VerificationStatus;
  verifiedOn?: string | null;
  verifiedBy?: string | null;
  verificationNote?: string | null;
}

/**
 * Change one requirement's policy switches or its verification record.
 *
 * `required` and `gating` decide what every staff checklist contains and what
 * blocks activation and billing; the verification fields record who checked
 * the requirement's legal basis. Both are audited.
 */
export async function updateRequirement(
  requirementId: string,
  patch: RequirementPatch,
  ctx: AuditContext
): Promise<{ ok: boolean; error?: string }> {
  // A sign-off without a signer or a date is not a sign-off. Checked here, by
  // the API, and by a CHECK constraint — the UI should never be the only guard.
  if (patch.verificationStatus === "confirmed" && (!patch.verifiedOn || !patch.verifiedBy)) {
    return { ok: false, error: "Confirming a requirement needs both who verified it and the date." };
  }

  if (usesDemoRegistry()) {
    const store = getDemoStore();
    const row = store.data.requirements.find((r) => r.id === requirementId);
    if (!row) return { ok: false, error: "Requirement not found." };
    const before = {
      required: row.required, gating: row.gating, verificationStatus: row.verificationStatus
    };
    if (patch.required !== undefined) row.required = patch.required;
    if (patch.gating !== undefined) row.gating = patch.gating;
    // An item that is not required cannot gate anything — keep the pair
    // coherent rather than leaving a gating row nobody has to hold.
    if (!row.required) row.gating = false;
    if (patch.verificationStatus !== undefined) row.verificationStatus = patch.verificationStatus;
    if (patch.verifiedOn !== undefined) row.verifiedOn = patch.verifiedOn;
    if (patch.verifiedBy !== undefined) row.verifiedBy = patch.verifiedBy;
    if (patch.verificationNote !== undefined) row.verificationNote = patch.verificationNote;
    store.audit("requirements", "UPDATE", requirementId, before, {
      required: row.required, gating: row.gating, verificationStatus: row.verificationStatus
    }, ctx);
    return { ok: true };
  }

  // The API attributes and audits the change from the session cookie, so the
  // demo store's audit context has nothing to add here.
  try {
    await apiUpdateRequirement(requirementId, patch);
    return { ok: true };
  } catch (e) {
    return {
      ok: false,
      error: apiFailureReason(e) ?? "Could not reach the server, so the requirement was not changed. Try again."
    };
  }
}
