// app/admin/clients/new/page.tsx — intake form with live age + diagnosis count
// and the face-sheet photo, which is uploaded once the record exists.
//
// Intake asks the two questions every chart needs answered — does the client
// have a guardian, and a rep payee — and, on a yes, who that is. It also takes
// the care team: the case manager and the other agencies serving the client,
// as many as there are — and the services the client is starting with, each
// with its start date and hours or units. All of it is saved with the record
// in one write.
"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import {
  AUTHORIZATION_SERVICE_LABELS,
  CARE_TEAM_CONTACT_KINDS,
  CLIENT_CONTACT_KIND_LABELS,
  clientsApi,
  type ClientAuthorizationInput,
  type ClientContactInput,
} from "@/lib/api/admin";
import { ServiceForm, emptyService, serviceAmount } from "@/components/admin/clients/client-authorizations-tab";
import { formatDate } from "@/components/admin/clients/format";
import { errorMessage } from "@/lib/api/client";
import { PHOTO_ACCEPT, PhotoFrame, photoProblem } from "@/components/admin/clients/client-photo";
import { DiagnosisEntry, type DiagnosisDraft, type DiagnosisEntryHandle } from "@/components/admin/clients/diagnosis-entry";
import { ContactForm, emptyContact } from "@/components/admin/clients/client-contacts-tab";
import {
  GuardianFields,
  RepPayeeFields,
  emptyGuardian,
  emptyRepPayee,
  hasGuardian,
  hasRepPayee,
  type GuardianDraft,
  type RepPayeeDraft,
} from "@/components/admin/clients/guardian-fields";
import { createClientRecord } from "../actions";

type Dx = DiagnosisDraft;

/** What an inquiry hands to the intake when it is being converted. */
export interface IntakePrefill {
  lead_id: string;
  first_name: string;
  last_name: string;
  email: string;
  phone: string;
}

/** Fields in a two-column grid, as the rest of the intake is laid out. */
const INTAKE_GRID = "grid gap-4 sm:grid-cols-2";

export function NewClientForm({
  prefill,
  photoEnabled = false,
  detailsEnabled = false,
  careTeamEnabled = false,
  servicesEnabled = false,
  today = "",
}: {
  prefill?: IntakePrefill;
  photoEnabled?: boolean;
  /** Guardian and rep payee are stored by the API, so they are asked only with real sign-in. */
  detailsEnabled?: boolean;
  /** The care team rides clients.contacts. */
  careTeamEnabled?: boolean;
  /** The services ride clients.authorizations; without it intake asks for the weekly figures instead. */
  servicesEnabled?: boolean;
  /** The agency's today (YYYY-MM-DD), the default start date for a service. */
  today?: string;
} = {}) {
  const router = useRouter();
  const [form, setForm] = useState({
    first_name: prefill?.first_name ?? "", middle_name: "", last_name: prefill?.last_name ?? "",
    email: prefill?.email ?? "", phone: prefill?.phone ?? "", phone_cell: "",
    gender: "", admission_date: "", address1: "", city: "", state: "", zip: "",
    medicaid_id: "", date_of_birth: "",
    insurance_provider: "", service_plan_start: "", service_plan_end: "",
    authorized_scc_hours_per_week: 0, authorized_nmt_trips_per_week: 0,
    case_manager_name: "", ccb_name: "",
    ccb_phone: "", ccb_email: "", ccb_address1: "", ccb_city: "", ccb_state: "", ccb_zip: ""
  });
  const [guardian, setGuardian] = useState<GuardianDraft>(emptyGuardian);
  const [repPayee, setRepPayee] = useState<RepPayeeDraft>(emptyRepPayee);
  const [team, setTeam] = useState<ClientContactInput[]>([]);
  /** Which team member's form is open: a new one, an existing one by position, or none. */
  const [teamEditing, setTeamEditing] = useState<"new" | number | null>(null);
  const [teamFormKey, setTeamFormKey] = useState(0);
  const [services, setServices] = useState<ClientAuthorizationInput[]>([]);
  const [serviceEditing, setServiceEditing] = useState<"new" | number | null>(null);
  const [serviceFormKey, setServiceFormKey] = useState(0);
  const [diagnoses, setDiagnoses] = useState<Dx[]>([]);
  const dxEntry = useRef<DiagnosisEntryHandle>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [photo, setPhoto] = useState<File | null>(null);
  const [photoError, setPhotoError] = useState<string | null>(null);
  /** Set when the client was created but the photo did not save: where to go on from here. */
  const [createdAt, setCreatedAt] = useState<string | null>(null);
  const photoInput = useRef<HTMLInputElement>(null);

  // A local preview of the picked photo, released when it changes or the form goes away.
  const preview = useMemo(() => (photo ? URL.createObjectURL(photo) : null), [photo]);
  useEffect(() => () => {
    if (preview) URL.revokeObjectURL(preview);
  }, [preview]);

  const age = useMemo(() => {
    if (!form.date_of_birth) return null;
    const dob = new Date(form.date_of_birth);
    if (Number.isNaN(dob.getTime())) return null;
    const now = new Date();
    let a = now.getFullYear() - dob.getFullYear();
    if (now < new Date(now.getFullYear(), dob.getMonth(), dob.getDate())) a -= 1;
    return a >= 0 ? a : null;
  }, [form.date_of_birth]);

  const set = (k: keyof typeof form) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) =>
    setForm((f) => ({ ...f, [k]: e.target.value }));

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    // A diagnosis typed but never added still counts; a bad one stops the save.
    const pending = dxEntry.current?.takePending() ?? { status: "empty" as const };
    if (pending.status === "invalid") {
      setError(`Diagnosis not added: ${pending.error}`);
      return;
    }
    const allDiagnoses = pending.status === "ok" ? [...diagnoses, pending.value] : diagnoses;
    if (pending.status === "ok") setDiagnoses(allDiagnoses);
    if (teamEditing !== null) {
      setError("A care team member is still being typed in. Add them to the team or cancel before creating the client.");
      return;
    }
    if (serviceEditing !== null) {
      setError("A service is still being typed in. Add it or cancel before creating the client.");
      return;
    }
    setSaving(true);
    // Only what was answered is sent: a "No" is recorded as such, and the
    // details of a guardian or payee go only with a "Yes".
    const extras = detailsEnabled
      ? {
          ...(hasGuardian(guardian.guardianshipStatus) === "yes" ? guardian : { guardianshipStatus: guardian.guardianshipStatus }),
          ...(hasRepPayee(repPayee.repPayeeStatus) === "yes" ? repPayee : { repPayeeStatus: repPayee.repPayeeStatus }),
          ...(careTeamEnabled && team.length > 0 ? { contacts: team } : {}),
          ...(servicesEnabled && services.length > 0 ? { services } : {}),
        }
      : undefined;
    const res = await createClientRecord({ ...form, active_diagnoses: allDiagnoses, source_lead_id: prefill?.lead_id, extras });
    if (!res.ok) { setSaving(false); setError(res.error ?? "Failed to save."); return; }
    const next = prefill ? `/admin/leads/${prefill.lead_id}` : res.id ? `/admin/clients/${res.id}` : "/admin/clients";
    // The photo needs the record to hang on, so it goes up second. If it
    // fails the client still exists: say so rather than lose the intake.
    if (photo && res.id) {
      try {
        await clientsApi.photo.upload(res.id, photo);
      } catch (e) {
        setSaving(false);
        setCreatedAt(`/admin/clients/${res.id}`);
        setError(`The client was created, but the photo did not save: ${errorMessage(e)} You can add it from the client's record.`);
        return;
      }
    }
    setSaving(false);
    router.push(next);
  }

  return (
    <div className="max-w-3xl space-y-6">
      <h1 className="text-xl font-semibold">New client intake</h1>
      {prefill && (
        <p className="rounded-md bg-plum-soft p-3 text-sm text-plum">
          Converting the inquiry from <strong>{prefill.first_name} {prefill.last_name}</strong>. Saving creates the client record and marks the inquiry as converted.
        </p>
      )}
      <form onSubmit={onSubmit} className="space-y-5">
        {photoEnabled && (
          <fieldset className="flex flex-wrap items-center gap-4 rounded-lg border border-border p-4">
            <legend className="px-1 text-sm font-medium">Client photo</legend>
            <PhotoFrame
              src={preview}
              initials={`${form.first_name.charAt(0)}${form.last_name.charAt(0)}`.toUpperCase() || "?"}
              size="md"
            />
            <div className="space-y-1.5">
              <p className="text-xs text-muted-foreground">Shown on the client&apos;s face sheet so staff can recognise them. JPEG, PNG or WebP, up to 5 MB. Optional.</p>
              <input
                ref={photoInput}
                type="file"
                accept={PHOTO_ACCEPT}
                className="sr-only"
                aria-label="Client photo"
                onChange={(e) => {
                  const file = e.target.files?.[0] ?? null;
                  e.target.value = "";
                  if (!file) return;
                  const problem = photoProblem(file);
                  setPhotoError(problem);
                  if (!problem) setPhoto(file);
                }}
              />
              <div className="flex gap-2">
                <Button type="button" size="sm" variant="outline" onClick={() => photoInput.current?.click()}>
                  {photo ? "Choose a different photo" : "Upload photo"}
                </Button>
                {photo && <Button type="button" size="sm" variant="ghost" onClick={() => setPhoto(null)}>Remove</Button>}
              </div>
              {photoError && <p className="text-xs text-destructive" role="alert">{photoError}</p>}
            </div>
          </fieldset>
        )}

        <div className="grid grid-cols-2 gap-4">
          <div className="space-y-1.5"><Label>First name</Label><Input required value={form.first_name} onChange={set("first_name")} /></div>
          <div className="space-y-1.5"><Label>Last name</Label><Input required value={form.last_name} onChange={set("last_name")} /></div>
          <div className="space-y-1.5"><Label>Middle name</Label><Input value={form.middle_name} onChange={set("middle_name")} /></div>
          <div className="space-y-1.5">
            <Label>Gender</Label>
            <select className="h-10 w-full rounded-btn border border-border bg-card px-2 text-sm" value={form.gender} onChange={set("gender")}>
              <option value="">Not recorded</option>
              <option value="Male">Male</option>
              <option value="Female">Female</option>
              <option value="Other">Other</option>
              <option value="Unknown">Unknown</option>
            </select>
          </div>
          <div className="space-y-1.5"><Label>Email</Label><Input type="email" value={form.email} onChange={set("email")} /></div>
          <div className="space-y-1.5"><Label>Phone (home)</Label><Input type="tel" value={form.phone} onChange={set("phone")} /></div>
          <div className="space-y-1.5"><Label>Phone (cell)</Label><Input type="tel" value={form.phone_cell} onChange={set("phone_cell")} /></div>
          <div className="space-y-1.5"><Label>Admission date</Label><Input type="date" value={form.admission_date} onChange={set("admission_date")} /></div>
          <div className="space-y-1.5"><Label>Medicaid ID</Label><Input required value={form.medicaid_id} onChange={set("medicaid_id")} /></div>
          <div className="space-y-1.5">
            <Label>Date of birth</Label>
            <Input type="date" required value={form.date_of_birth} onChange={set("date_of_birth")} />
            {age !== null && <p className="text-xs text-muted-foreground">Calculated age: <strong>{age}</strong></p>}
          </div>
          <div className="space-y-1.5 col-span-2"><Label>Address</Label><Input value={form.address1} onChange={set("address1")} /></div>
          <div className="space-y-1.5"><Label>City</Label><Input value={form.city} onChange={set("city")} /></div>
          <div className="grid grid-cols-2 gap-4">
            <div className="space-y-1.5"><Label>State</Label><Input maxLength={2} placeholder="CO" value={form.state} onChange={set("state")} /></div>
            <div className="space-y-1.5"><Label>ZIP</Label><Input maxLength={10} value={form.zip} onChange={set("zip")} /></div>
          </div>
          <div className="space-y-1.5"><Label>Insurance provider</Label><Input value={form.insurance_provider} onChange={set("insurance_provider")} /></div>
          <div />
          <div className="space-y-1.5"><Label>Service plan start</Label><Input type="date" value={form.service_plan_start} onChange={set("service_plan_start")} /></div>
          <div className="space-y-1.5"><Label>Service plan end</Label><Input type="date" value={form.service_plan_end} onChange={set("service_plan_end")} /></div>
          {!servicesEnabled && (
            <>
              <div className="space-y-1.5"><Label>Authorized SCC hrs/week</Label><Input type="number" min={0} step={0.25} value={form.authorized_scc_hours_per_week} onChange={set("authorized_scc_hours_per_week")} /></div>
              <div className="space-y-1.5"><Label>Authorized NMT trips/week</Label><Input type="number" min={0} value={form.authorized_nmt_trips_per_week} onChange={set("authorized_nmt_trips_per_week")} /></div>
            </>
          )}
          <div className="space-y-1.5"><Label>Case manager</Label><Input value={form.case_manager_name} onChange={set("case_manager_name")} /></div>
          <div className="space-y-1.5"><Label>Case Management Agency (CCB)</Label><Input value={form.ccb_name} onChange={set("ccb_name")} /></div>
          <div className="space-y-1.5"><Label>CCB phone</Label><Input type="tel" value={form.ccb_phone} onChange={set("ccb_phone")} /></div>
          <div className="space-y-1.5"><Label>CCB email</Label><Input type="email" value={form.ccb_email} onChange={set("ccb_email")} /></div>
          <div className="space-y-1.5 col-span-2"><Label>CCB address</Label><Input value={form.ccb_address1} onChange={set("ccb_address1")} /></div>
          <div className="space-y-1.5"><Label>CCB city</Label><Input value={form.ccb_city} onChange={set("ccb_city")} /></div>
          <div className="grid grid-cols-2 gap-4">
            <div className="space-y-1.5"><Label>CCB state</Label><Input maxLength={2} placeholder="CO" value={form.ccb_state} onChange={set("ccb_state")} /></div>
            <div className="space-y-1.5"><Label>CCB ZIP</Label><Input maxLength={10} value={form.ccb_zip} onChange={set("ccb_zip")} /></div>
          </div>
        </div>

        {detailsEnabled && (
          <>
            <fieldset className="rounded-lg border border-border p-4">
              <legend className="px-1 text-sm font-medium">Guardian</legend>
              <GuardianFields
                idPrefix="intake"
                requireAnswer
                gridClass={INTAKE_GRID}
                firstName={form.first_name.trim()}
                value={guardian}
                onChange={(field, value) => setGuardian((g) => ({ ...g, [field]: value }))}
              />
              {hasGuardian(guardian.guardianshipStatus) === "yes" && (
                <p className="mt-3 text-xs text-muted-foreground">The guardianship papers are uploaded from the client&apos;s record once it exists.</p>
              )}
            </fieldset>

            <fieldset className="rounded-lg border border-border p-4">
              <legend className="px-1 text-sm font-medium">Rep payee</legend>
              <RepPayeeFields
                idPrefix="intake"
                requireAnswer
                gridClass={INTAKE_GRID}
                firstName={form.first_name.trim()}
                value={repPayee}
                onChange={(field, value) => setRepPayee((r) => ({ ...r, [field]: value }))}
              />
              {hasRepPayee(repPayee.repPayeeStatus) === "yes" && (
                <p className="mt-3 text-xs text-muted-foreground">The rep payee paperwork is uploaded from the client&apos;s record once it exists.</p>
              )}
            </fieldset>
          </>
        )}

        {servicesEnabled && (
          <fieldset className="space-y-3 rounded-lg border border-border p-4">
            <legend className="px-1 text-sm font-medium">
              Services <Badge variant="muted">{services.length}</Badge>
            </legend>
            <p className="text-sm text-muted-foreground">
              What {form.first_name.trim() || "the client"} is starting with — SCC, transportation, job development and so on — each with the date it
              starts and the hours or units approved. A service that joins the plan later is added from the client&apos;s record.
            </p>
            {serviceEditing === null && (
              <div className="flex flex-wrap gap-2">
                <Button type="button" size="sm" variant="outline" onClick={() => { setServiceFormKey((k) => k + 1); setServiceEditing("new"); }}>
                  Add service
                </Button>
              </div>
            )}
            {serviceEditing === "new" && (
              <ServiceForm
                key={`new-${serviceFormKey}`}
                nested
                simple
                idPrefix="intake-service"
                submitLabel="Add service"
                initial={{
                  ...emptyService(form.service_plan_start || form.admission_date || today),
                  endDate: form.service_plan_end,
                }}
                busy={false}
                onCancel={() => setServiceEditing(null)}
                onSubmit={(service) => {
                  setServices((list) => [...list, service]);
                  setServiceEditing(null);
                }}
              />
            )}
            <ul className="divide-y divide-border rounded-md border border-border text-sm">
              {services.map((s, i) =>
                serviceEditing === i ? (
                  <li key={i} className="p-2">
                    <ServiceForm
                      nested
                      simple
                      idPrefix="intake-service"
                      submitLabel="Save service"
                      initial={s}
                      busy={false}
                      onCancel={() => setServiceEditing(null)}
                      onSubmit={(service) => {
                        setServices((list) => list.map((x, j) => (j === i ? service : x)));
                        setServiceEditing(null);
                      }}
                    />
                  </li>
                ) : (
                  <li key={i} className="flex flex-wrap items-start justify-between gap-3 px-3 py-2">
                    <div className="min-w-0 space-y-0.5">
                      <div className="font-medium">{AUTHORIZATION_SERVICE_LABELS[s.service]}</div>
                      <div className="flex flex-wrap gap-x-4 text-muted-foreground">
                        <span>Starts {formatDate(s.startDate)} · ends {formatDate(s.endDate)}</span>
                        <span>{serviceAmount(s)}</span>
                        {s.authNumber && <span>Auth {s.authNumber}</span>}
                      </div>
                    </div>
                    <div className="flex shrink-0 gap-1">
                      <Button type="button" size="sm" variant="ghost" disabled={serviceEditing !== null} onClick={() => setServiceEditing(i)}>Edit</Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        disabled={serviceEditing !== null}
                        aria-label={`Remove ${AUTHORIZATION_SERVICE_LABELS[s.service]}`}
                        onClick={() => setServices((list) => list.filter((_, j) => j !== i))}
                      >
                        Remove
                      </Button>
                    </div>
                  </li>
                )
              )}
              {services.length === 0 && serviceEditing === null && <li className="px-3 py-3 text-muted-foreground">No services added yet.</li>}
            </ul>
          </fieldset>
        )}

        {careTeamEnabled && (
          <fieldset className="space-y-3 rounded-lg border border-border p-4">
            <legend className="px-1 text-sm font-medium">
              Care team <Badge variant="muted">{team.length}</Badge>
            </legend>
            <p className="text-sm text-muted-foreground">
              The other agencies on {form.first_name.trim() || "the client"}&apos;s team: the case manager and anyone else providing a service. Add as many as there are.
            </p>
            {teamEditing === null && (
              <div className="flex flex-wrap gap-2">
                <Button type="button" size="sm" variant="outline" onClick={() => { setTeamFormKey((k) => k + 1); setTeamEditing("new"); }}>
                  Add team member
                </Button>
              </div>
            )}
            {teamEditing === "new" && (
              <ContactForm
                key={`new-${teamFormKey}`}
                nested
                idPrefix="intake-team"
                submitLabel="Add to team"
                kinds={CARE_TEAM_CONTACT_KINDS}
                initial={emptyContact(team.some((m) => m.kind === "case_manager") ? "external_provider" : "case_manager")}
                busy={false}
                onCancel={() => setTeamEditing(null)}
                onSubmit={(member) => {
                  setTeam((list) => [...list, member]);
                  setTeamEditing(null);
                }}
              />
            )}
            <ul className="divide-y divide-border rounded-md border border-border text-sm">
              {team.map((m, i) =>
                teamEditing === i ? (
                  <li key={i} className="p-2">
                    <ContactForm
                      nested
                      idPrefix="intake-team"
                      submitLabel="Save team member"
                      kinds={CARE_TEAM_CONTACT_KINDS}
                      initial={m}
                      busy={false}
                      onCancel={() => setTeamEditing(null)}
                      onSubmit={(member) => {
                        setTeam((list) => list.map((x, j) => (j === i ? member : x)));
                        setTeamEditing(null);
                      }}
                    />
                  </li>
                ) : (
                  <li key={i} className="flex flex-wrap items-start justify-between gap-3 px-3 py-2">
                    <div className="min-w-0 space-y-0.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-medium">{m.name}</span>
                        <Badge variant="muted">{CLIENT_CONTACT_KIND_LABELS[m.kind]}</Badge>
                        {m.organization && <span className="text-muted-foreground">{m.organization}</span>}
                      </div>
                      <div className="flex flex-wrap gap-x-4 text-muted-foreground">
                        {m.serviceType && <span>{m.serviceType}</span>}
                        {m.phoneWork && <span>Work {m.phoneWork}</span>}
                        {m.phoneCell && <span>Cell {m.phoneCell}</span>}
                        {m.email && <span>{m.email}</span>}
                        {(m.address1 || m.city) && <span>{[m.address1, m.city, m.state, m.zip].filter(Boolean).join(", ")}</span>}
                      </div>
                    </div>
                    <div className="flex shrink-0 gap-1">
                      <Button type="button" size="sm" variant="ghost" disabled={teamEditing !== null} onClick={() => setTeamEditing(i)}>Edit</Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        disabled={teamEditing !== null}
                        aria-label={`Remove ${m.name}`}
                        onClick={() => setTeam((list) => list.filter((_, j) => j !== i))}
                      >
                        Remove
                      </Button>
                    </div>
                  </li>
                )
              )}
              {team.length === 0 && teamEditing === null && <li className="px-3 py-3 text-muted-foreground">No team members added yet.</li>}
            </ul>
          </fieldset>
        )}

        <fieldset className="space-y-3 rounded-lg border border-border p-4">
          <legend className="px-1 text-sm font-medium">
            Active diagnoses <Badge variant="muted">{diagnoses.length}</Badge>
          </legend>
          <DiagnosisEntry ref={dxEntry} existing={diagnoses} onAdd={(d) => setDiagnoses((list) => [...list, d])} />
          <ul className="divide-y divide-border rounded-md border border-border text-sm">
            {diagnoses.map((d, i) => (
              <li key={`${d.code}-${i}`} className="flex items-center justify-between gap-2 px-3 py-2">
                <span>
                  <span className="font-medium tabular-nums">{d.code}</span>
                  {d.description && <span className="text-muted-foreground"> — {d.description}</span>}
                </span>
                <Button type="button" size="sm" variant="ghost"
                  aria-label={`Remove ${d.code}`}
                  onClick={() => setDiagnoses((arr) => arr.filter((_, j) => j !== i))}>
                  Remove
                </Button>
              </li>
            ))}
            {diagnoses.length === 0 && <li className="px-3 py-3 text-muted-foreground">No diagnoses added yet.</li>}
          </ul>
        </fieldset>

        {error && <p className="text-sm text-destructive" role="alert">{error}</p>}
        <div className="flex gap-3">
          {createdAt ? (
            <Button type="button" onClick={() => router.push(createdAt)}>Go to the client</Button>
          ) : (
            <>
              <Button type="submit" disabled={saving}>{saving ? "Saving…" : "Create client"}</Button>
              <Button type="button" variant="ghost" onClick={() => router.back()}>Cancel</Button>
            </>
          )}
        </div>
      </form>
    </div>
  );
}
