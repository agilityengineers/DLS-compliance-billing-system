// components/admin/staff/staff-detail.tsx — one staff member: who they are,
// when they can work, and the paperwork the agency has to keep current.
//
// The driving section is the part that used to be chased by hand: the
// driver's license and the auto insurance card are uploaded here with their
// expiry dates, and from then on the portal knows when to ask for the next
// one. Uploading a document against a requirement IS recording that
// requirement's evidence, so the checklist at the bottom, the staff list and
// claim readiness all change with it.
"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { evaluateAndSummarize, type CredentialState, type Requirement } from "@workspace/credentialing";
import { ROLE_LABELS } from "@workspace/features";
import { orgApi, staffApi, type StaffAvailability, type StaffCredentialEvidence, type StaffDocument, type StaffMember } from "@/lib/api/admin";
import { errorMessage } from "@/lib/api/client";
import { invalidateDirectory } from "@/lib/auth/directory";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { YesNoQuestion } from "@/components/admin/clients/guardian-fields";
import { daysUntil, formatBytes, formatDate, selectClass } from "@/components/admin/clients/format";
import { AvailabilityEditor, availabilityProblem, emptyAvailability } from "./availability-editor";

/** The requirements the driving section owns; everything else goes under licenses and certificates. */
const DRIVING: { requirementId: string; label: string; numberLabel: string; help: string }[] = [
  { requirementId: "drivers_license", label: "Driver's license", numberLabel: "License number", help: "A photo or scan of the front of the license." },
  { requirementId: "auto_insurance", label: "Auto insurance", numberLabel: "Policy number", help: "The current insurance card for the vehicle they drive clients in." },
];
const DRIVING_IDS = new Set(DRIVING.map((d) => d.requirementId));

type BadgeVariant = "success" | "warning" | "destructive" | "muted" | "default";

const STATUS_BADGE: Record<CredentialState["status"], { label: string; variant: BadgeVariant }> = {
  verified: { label: "Current", variant: "success" },
  expiring: { label: "Renewal due", variant: "warning" },
  expired: { label: "Expired", variant: "destructive" },
  in_progress: { label: "In progress", variant: "default" },
  not_started: { label: "Not on file", variant: "muted" },
  failed: { label: "Failed", variant: "destructive" },
  waived: { label: "Waived", variant: "muted" },
};

/** "expires 04/01/2027 (in 12 days)" / "expired 04/01/2026 (40 days ago)". */
function expiryPhrase(expiresOn: string | null, today: string): string | null {
  if (!expiresOn) return null;
  const days = daysUntil(expiresOn, today) ?? 0;
  if (days < 0) return `expired ${formatDate(expiresOn)} (${-days} day${days === -1 ? "" : "s"} ago)`;
  if (days === 0) return `expires today, ${formatDate(expiresOn)}`;
  return `expires ${formatDate(expiresOn)} (in ${days} day${days === 1 ? "" : "s"})`;
}

function Section({ title, children, id }: { title: string; children: React.ReactNode; id?: string }) {
  return (
    <section className="rounded-card border border-border bg-card" aria-labelledby={id}>
      <h2 id={id} className="border-b border-border px-4 py-3 font-medium">{title}</h2>
      {children}
    </section>
  );
}

function DocumentList({ staffId, documents, today, busy, onRemove }: { staffId: string; documents: StaffDocument[]; today: string; busy: boolean; onRemove: (d: StaffDocument) => void }) {
  if (documents.length === 0) return <p className="text-sm text-muted-foreground">Nothing uploaded yet.</p>;
  return (
    <ul className="divide-y divide-border rounded-md border border-border text-sm">
      {documents.map((d) => {
        const days = daysUntil(d.expiresOn, today);
        return (
          <li key={d.id} className="flex flex-wrap items-center justify-between gap-3 px-3 py-2">
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <a className="font-medium text-plum hover:underline" href={staffApi.documentUrl(staffId, d.id)}>{d.label}</a>
                {days !== null && days < 0 && <Badge variant="destructive">Expired</Badge>}
              </div>
              <div className="flex flex-wrap gap-x-4 text-muted-foreground">
                <span>{d.fileName} · {formatBytes(d.sizeBytes)}</span>
                {d.documentNumber && <span>No. {d.documentNumber}</span>}
                {d.issuedOn && <span>Issued {formatDate(d.issuedOn)}</span>}
                {d.expiresOn && <span>{expiryPhrase(d.expiresOn, today)}</span>}
                <span>Uploaded {formatDate(d.createdAt.slice(0, 10))}</span>
              </div>
            </div>
            <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => onRemove(d)}>Remove</Button>
          </li>
        );
      })}
    </ul>
  );
}

/** One upload: the file, what it is, its number and its dates. */
function DocumentUpload({
  idPrefix,
  label,
  fixedLabel,
  requirementId,
  requirementChoices,
  numberLabel = "Number",
  requireExpiry = false,
  busy,
  maxBytes,
  onUpload,
}: {
  idPrefix: string;
  label: string;
  /** The document's name when the section decides it ("Driver's license"). */
  fixedLabel?: string;
  requirementId?: string;
  /** For the general uploader: which requirement, if any, the document proves. */
  requirementChoices?: Requirement[];
  numberLabel?: string;
  requireExpiry?: boolean;
  busy: boolean;
  maxBytes: number;
  onUpload: (file: File, meta: { label: string; requirementId?: string; documentNumber: string; issuedOn: string; expiresOn: string }) => Promise<boolean>;
}) {
  const fileInput = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<File | null>(null);
  const [proves, setProves] = useState(requirementId ?? "");
  const [name, setName] = useState(fixedLabel ?? "");
  const [documentNumber, setDocumentNumber] = useState("");
  const [issuedOn, setIssuedOn] = useState("");
  const [expiresOn, setExpiresOn] = useState("");
  const [problem, setProblem] = useState<string | null>(null);

  const chosen = requirementChoices?.find((r) => r.id === proves);
  const docLabel = fixedLabel ?? (name.trim() || chosen?.label || "");

  async function submit() {
    setProblem(null);
    if (!file) return setProblem("Choose the file to upload.");
    if (file.size > maxBytes) return setProblem(`That file is larger than ${formatBytes(maxBytes)}.`);
    if (!docLabel) return setProblem("Say what the document is.");
    if (requireExpiry && !expiresOn) return setProblem("Enter the expiry date, so the portal knows when to ask for the next one.");
    if (issuedOn && expiresOn && expiresOn < issuedOn) return setProblem("The expiry date is before the issue date.");
    const ok = await onUpload(file, { label: docLabel, requirementId: proves || undefined, documentNumber, issuedOn, expiresOn });
    if (!ok) return;
    setFile(null);
    setDocumentNumber("");
    setIssuedOn("");
    setExpiresOn("");
    if (!fixedLabel) setName("");
    if (fileInput.current) fileInput.current.value = "";
  }

  return (
    <div role="group" aria-label={label} className="space-y-3 rounded-md border border-border bg-muted/30 p-4">
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        {requirementChoices && (
          <>
            <div className="space-y-1.5">
              <Label htmlFor={`${idPrefix}-proves`}>What it is</Label>
              <select id={`${idPrefix}-proves`} className={selectClass} value={proves} onChange={(e) => setProves(e.target.value)}>
                <option value="">Other document</option>
                {requirementChoices.map((r) => (
                  <option key={r.id} value={r.id}>{r.label}</option>
                ))}
              </select>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor={`${idPrefix}-name`}>Name on the list</Label>
              <Input id={`${idPrefix}-name`} value={name} onChange={(e) => setName(e.target.value)} placeholder={chosen?.label ?? "RN license, CPR card…"} />
            </div>
          </>
        )}
        <div className="space-y-1.5"><Label htmlFor={`${idPrefix}-number`}>{numberLabel}</Label><Input id={`${idPrefix}-number`} value={documentNumber} onChange={(e) => setDocumentNumber(e.target.value)} /></div>
        <div className="space-y-1.5"><Label htmlFor={`${idPrefix}-issued`}>Issued on</Label><Input id={`${idPrefix}-issued`} type="date" value={issuedOn} onChange={(e) => setIssuedOn(e.target.value)} /></div>
        <div className="space-y-1.5">
          <Label htmlFor={`${idPrefix}-expires`}>Expires on{requireExpiry ? "" : " (if it does)"}</Label>
          <Input id={`${idPrefix}-expires`} type="date" value={expiresOn} onChange={(e) => setExpiresOn(e.target.value)} />
        </div>
        <div className="space-y-1.5 sm:col-span-2">
          <Label htmlFor={`${idPrefix}-file`}>File</Label>
          <input
            ref={fileInput}
            id={`${idPrefix}-file`}
            type="file"
            accept=".pdf,.png,.jpg,.jpeg,.webp,.heic,.doc,.docx,application/pdf,image/*"
            className="block w-full text-sm file:mr-3 file:rounded-btn file:border file:border-border file:bg-card file:px-3 file:py-1.5 file:text-sm"
            onChange={(e) => setFile(e.target.files?.[0] ?? null)}
          />
        </div>
      </div>
      {problem && <p className="text-sm text-destructive" role="alert">{problem}</p>}
      <Button type="button" size="sm" disabled={busy} onClick={() => void submit()}>{busy ? "Uploading…" : label}</Button>
    </div>
  );
}

/** Recording a requirement by hand: a background check, a TB screening, a course finished elsewhere. */
function RecordCredential({
  state,
  existing,
  today,
  busy,
  onSave,
  onCancel,
}: {
  state: CredentialState;
  existing: StaffCredentialEvidence | undefined;
  today: string;
  busy: boolean;
  onSave: (input: { status: StaffCredentialEvidence["status"]; completedOn: string; expiresOn: string; note: string; waiveReason: string }) => void;
  onCancel: () => void;
}) {
  const [status, setStatus] = useState<StaffCredentialEvidence["status"]>(existing?.status ?? "verified");
  const [completedOn, setCompletedOn] = useState(existing?.completed_on ?? today);
  const [expiresOn, setExpiresOn] = useState(existing?.expires_on ?? "");
  const [note, setNote] = useState(existing?.note ?? "");
  const [waiveReason, setWaiveReason] = useState(existing?.waive_reason ?? "");
  const id = `record-${state.requirement.id}`;
  return (
    <div role="group" aria-label={`Record ${state.requirement.label}`} className="mt-2 space-y-3 rounded-md border border-border bg-muted/30 p-3">
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <div className="space-y-1.5">
          <Label htmlFor={`${id}-status`}>Status</Label>
          <select id={`${id}-status`} className={selectClass} value={status} onChange={(e) => setStatus(e.target.value as StaffCredentialEvidence["status"])}>
            <option value="verified">On file / completed</option>
            <option value="in_progress">In progress</option>
            <option value="failed">Failed</option>
            <option value="waived">Waived</option>
            <option value="not_started">Nothing on file (remove the record)</option>
          </select>
        </div>
        {status !== "not_started" && status !== "waived" && (
          <>
            <div className="space-y-1.5"><Label htmlFor={`${id}-completed`}>Completed on</Label><Input id={`${id}-completed`} type="date" value={completedOn} onChange={(e) => setCompletedOn(e.target.value)} /></div>
            <div className="space-y-1.5">
              <Label htmlFor={`${id}-expires`}>Expires on{state.requirement.renewsMonths ? ` (renews every ${state.requirement.renewsMonths} months)` : " (if it does)"}</Label>
              <Input id={`${id}-expires`} type="date" value={expiresOn} onChange={(e) => setExpiresOn(e.target.value)} />
            </div>
          </>
        )}
        {status === "waived" && (
          <div className="space-y-1.5 sm:col-span-2">
            <Label htmlFor={`${id}-reason`}>Why it is waived</Label>
            <Input id={`${id}-reason`} value={waiveReason} onChange={(e) => setWaiveReason(e.target.value)} />
          </div>
        )}
        {status !== "not_started" && (
          <div className="space-y-1.5 sm:col-span-2 lg:col-span-4"><Label htmlFor={`${id}-note`}>Note</Label><Input id={`${id}-note`} value={note} onChange={(e) => setNote(e.target.value)} /></div>
        )}
      </div>
      <div className="flex gap-2">
        <Button
          type="button"
          size="sm"
          disabled={busy || (status === "waived" && !waiveReason.trim())}
          onClick={() => onSave({ status, completedOn: status === "waived" ? "" : completedOn, expiresOn: status === "waived" ? "" : expiresOn, note, waiveReason })}
        >
          {busy ? "Saving…" : "Save"}
        </Button>
        <Button type="button" size="sm" variant="ghost" onClick={onCancel}>Cancel</Button>
      </div>
    </div>
  );
}

export function StaffDetail({ id, requirements, today }: { id: string; requirements: Requirement[]; today: string }) {
  const [member, setMember] = useState<StaffMember | null>(null);
  const [maxBytes, setMaxBytes] = useState(10 * 1024 * 1024);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [recording, setRecording] = useState<string | null>(null);

  // ── the profile draft ──
  const [fullName, setFullName] = useState("");
  const [username, setUsername] = useState("");
  const [hireDate, setHireDate] = useState("");
  const [jobTitle, setJobTitle] = useState("");
  const [phone, setPhone] = useState("");
  const [priorRelias, setPriorRelias] = useState<boolean | null>(null);
  const [priorEmployer, setPriorEmployer] = useState("");
  const [transferredOn, setTransferredOn] = useState("");
  const [availability, setAvailability] = useState<StaffAvailability>(emptyAvailability);

  function adopt(m: StaffMember) {
    setMember(m);
    setFullName(m.user.fullName);
    setUsername(m.user.username ?? "");
    setHireDate(m.profile?.hireDate ?? "");
    setJobTitle(m.profile?.jobTitle ?? "");
    setPhone(m.profile?.phone ?? "");
    setPriorRelias(m.profile?.hadPriorRelias ?? null);
    setPriorEmployer(m.profile?.priorReliasEmployer ?? "");
    setTransferredOn(m.profile?.reliasTransferredOn ?? "");
    setAvailability(m.profile?.availability ?? emptyAvailability());
  }

  useEffect(() => {
    let cancelled = false;
    staffApi
      .get(id)
      .then((r) => {
        if (cancelled) return;
        adopt(r.staff);
        setMaxBytes(r.documentMaxBytes);
      })
      .catch((e) => {
        if (!cancelled) setError(errorMessage(e));
      });
    return () => {
      cancelled = true;
    };
  }, [id]);

  /** Runs one change; on success the fresh record replaces what is shown. */
  async function run(key: string, fn: () => Promise<StaffMember | null>, done?: string): Promise<boolean> {
    setBusy(key);
    setError(null);
    setNotice(null);
    try {
      const fresh = await fn();
      if (fresh) setMember(fresh);
      if (done) setNotice(done);
      return true;
    } catch (e) {
      setError(errorMessage(e));
      return false;
    } finally {
      setBusy(null);
    }
  }

  const evaluation = useMemo(() => {
    if (!member) return null;
    return evaluateAndSummarize({
      requirements,
      staff: { id: member.user.id, full_name: member.user.fullName, role: member.user.role, license_number: null, license_expiration_date: null, training_completed: [] },
      credentials: member.credentials,
      today,
    });
  }, [member, requirements, today]);

  if (error && !member) {
    return (
      <div className="space-y-3">
        <Link href="/admin/staff" className="text-sm text-plum hover:underline">← Staff &amp; credentials</Link>
        <p className="text-sm text-destructive" role="alert">{error}</p>
      </div>
    );
  }
  if (!member || !evaluation) return <p className="text-sm text-muted-foreground">Loading…</p>;

  const { user, profile } = member;
  const stateOf = (requirementId: string) => evaluation.states.find((s) => s.requirement.id === requirementId);
  const otherRequirements = requirements.filter((r) => !DRIVING_IDS.has(r.id) && r.appliesTo.includes(user.role));
  const otherDocuments = member.documents.filter((d) => !d.requirementId || !DRIVING_IDS.has(d.requirementId));

  const upload =
    (key: string) =>
    (file: File, meta: { label: string; requirementId?: string; documentNumber: string; issuedOn: string; expiresOn: string }) =>
      run(key, async () => (await staffApi.uploadDocument(user.id, file, { fileName: file.name, ...meta })).staff, `${meta.label} uploaded.`);
  const removeDocument = (d: StaffDocument) =>
    void run(`remove:${d.id}`, async () => (await staffApi.removeDocument(user.id, d.id)).staff, `${d.label} removed.`);

  async function saveProfile(e: React.FormEvent) {
    e.preventDefault();
    const problem = availabilityProblem(availability);
    if (problem) return setError(problem);
    const ok = await run(
      "profile",
      async () => {
        const res = await staffApi.update(user.id, {
          fullName,
          ...(username && username !== (user.username ?? "") ? { username } : {}),
          hireDate,
          jobTitle,
          phone,
          hadPriorRelias: priorRelias,
          priorReliasEmployer: priorRelias ? priorEmployer : "",
          reliasTransferredOn: priorRelias ? transferredOn : "",
          availability,
        });
        adopt(res.staff);
        return null;
      },
      "Profile saved."
    );
    if (ok) invalidateDirectory();
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <Link href="/admin/staff" className="text-sm text-plum hover:underline">← Staff &amp; credentials</Link>
          <h1 className="page-title">{user.fullName}</h1>
          <p className="text-sm text-muted-foreground">
            {[profile?.jobTitle, ROLE_LABELS[user.role], profile?.hireDate ? `hired ${formatDate(profile.hireDate)}` : null].filter(Boolean).join(" · ")}
          </p>
          <p className="text-sm text-muted-foreground">
            {user.username ? <>Signs in as <strong className="text-foreground">{user.username}</strong></> : "Signs in with their email (no username yet)"} · {user.email}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant={user.status === "Active" ? "success" : "muted"}>{user.status}</Badge>
          {evaluation.summary.claimBlockers.length > 0 ? (
            <Badge variant="destructive">Claims blocked</Badge>
          ) : evaluation.summary.expiring.length > 0 ? (
            <Badge variant="warning">Renewal due</Badge>
          ) : null}
          {!user.lastLoginAt && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={busy !== null}
              onClick={() =>
                void run("invite", async () => {
                  await orgApi.resendInvite(user.id);
                  return null;
                }, "Invitation sent again.")
              }
            >
              {busy === "invite" ? "Sending…" : "Resend invitation"}
            </Button>
          )}
        </div>
      </div>

      {error && <p className="text-sm text-destructive" role="alert">{error}</p>}
      {notice && <p className="rounded-btn bg-pill-success px-3 py-1.5 text-sm text-pill-success-fg" role="status">{notice}</p>}

      <form onSubmit={saveProfile} className="space-y-6">
        <Section title="Profile" id="staff-profile-heading">
          <div className="grid gap-4 p-4 sm:grid-cols-2 lg:grid-cols-3">
            <div className="space-y-1.5"><Label htmlFor="profile-fullName">Full name</Label><Input id="profile-fullName" required value={fullName} onChange={(e) => setFullName(e.target.value)} /></div>
            <div className="space-y-1.5">
              <Label htmlFor="profile-username">Username</Label>
              <Input id="profile-username" autoComplete="off" autoCapitalize="none" spellCheck={false} minLength={3} maxLength={32} value={username} onChange={(e) => setUsername(e.target.value.toLowerCase())} />
              {!user.username && <p className="text-xs text-muted-foreground">Once set, they sign in with it and their email no longer works as a sign-in.</p>}
            </div>
            <div className="space-y-1.5"><Label htmlFor="profile-hireDate">Hire date</Label><Input id="profile-hireDate" type="date" value={hireDate} onChange={(e) => setHireDate(e.target.value)} /></div>
            <div className="space-y-1.5"><Label htmlFor="profile-jobTitle">Job title</Label><Input id="profile-jobTitle" value={jobTitle} onChange={(e) => setJobTitle(e.target.value)} /></div>
            <div className="space-y-1.5"><Label htmlFor="profile-phone">Cell phone</Label><Input id="profile-phone" type="tel" value={phone} onChange={(e) => setPhone(e.target.value)} /></div>
          </div>
        </Section>

        <Section title="Relias training" id="staff-relias-heading">
          <div className="space-y-4 p-4">
            <YesNoQuestion
              name="profile-prior-relias"
              question="Have they had Relias training at a previous job?"
              value={priorRelias === null ? "" : priorRelias ? "yes" : "no"}
              onChange={(a) => setPriorRelias(a === "yes")}
            />
            {priorRelias && (
              <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
                <div className="space-y-1.5"><Label htmlFor="profile-priorEmployer">Previous employer</Label><Input id="profile-priorEmployer" required value={priorEmployer} onChange={(e) => setPriorEmployer(e.target.value)} /></div>
                <div className="space-y-1.5">
                  <Label htmlFor="profile-transferredOn">Trainings transferred on</Label>
                  <Input id="profile-transferredOn" type="date" value={transferredOn} onChange={(e) => setTransferredOn(e.target.value)} />
                </div>
                <p className="self-end text-sm">
                  {transferredOn ? (
                    <Badge variant="success">Transferred</Badge>
                  ) : (
                    <Badge variant="warning">Ask Relias to transfer their trainings</Badge>
                  )}
                </p>
              </div>
            )}
          </div>
        </Section>

        <Section title="Availability to work" id="staff-availability-heading">
          <div className="p-4">
            <AvailabilityEditor value={availability} onChange={setAvailability} idPrefix="profile-availability" />
          </div>
        </Section>

        <div><Button type="submit" disabled={busy !== null}>{busy === "profile" ? "Saving…" : "Save profile"}</Button></div>
      </form>

      <Section title="Driving" id="staff-driving-heading">
        <div className="space-y-5 p-4">
          <p className="text-sm text-muted-foreground">
            Upload each document with its expiry date. The portal then shows when a renewal is due, emails {user.fullName.split(" ")[0]} as the date approaches, and blocks claims if a required one lapses.
          </p>
          {DRIVING.map((d) => {
            const state = stateOf(d.requirementId);
            const badge = STATUS_BADGE[state?.status ?? "not_started"];
            const docs = member.documents.filter((doc) => doc.requirementId === d.requirementId);
            return (
              <div key={d.requirementId} className="space-y-2">
                <div className="flex flex-wrap items-center gap-2">
                  <h3 className="text-sm font-medium">{d.label}</h3>
                  <Badge variant={badge.variant}>{badge.label}</Badge>
                  {state?.expiresOn && <span className="text-sm text-muted-foreground">{expiryPhrase(state.expiresOn, today)}</span>}
                  {!state && <span className="text-xs text-muted-foreground">Not required for this role; kept on file all the same.</span>}
                </div>
                <DocumentList staffId={user.id} documents={docs} today={today} busy={busy !== null} onRemove={removeDocument} />
                <DocumentUpload
                  idPrefix={`upload-${d.requirementId}`}
                  label={docs.length > 0 ? `Upload the renewed ${d.label.toLowerCase()}` : `Upload ${d.label.toLowerCase()}`}
                  fixedLabel={d.label}
                  requirementId={d.requirementId}
                  numberLabel={d.numberLabel}
                  requireExpiry
                  busy={busy === `upload:${d.requirementId}`}
                  maxBytes={maxBytes}
                  onUpload={upload(`upload:${d.requirementId}`)}
                />
                <p className="text-xs text-muted-foreground">{d.help}</p>
              </div>
            );
          })}
        </div>
      </Section>

      <Section title="Licenses & certificates" id="staff-licenses-heading">
        <div className="space-y-3 p-4">
          <p className="text-sm text-muted-foreground">Professional licenses, CPR cards and any other paperwork kept for this person.</p>
          <DocumentList staffId={user.id} documents={otherDocuments} today={today} busy={busy !== null} onRemove={removeDocument} />
          <DocumentUpload
            idPrefix="upload-other"
            label="Upload document"
            requirementChoices={otherRequirements}
            busy={busy === "upload:other"}
            maxBytes={maxBytes}
            onUpload={upload("upload:other")}
          />
        </div>
      </Section>

      <Section title="Requirements checklist" id="staff-requirements-heading">
        <div className="space-y-2 p-4">
          <p className="text-sm text-muted-foreground">
            What {ROLE_LABELS[user.role]} must hold, from the <Link href="/admin/requirements" className="underline">requirements registry</Link>. Record by hand what has no upload here: a cleared background check, a TB screening, a course finished elsewhere.
          </p>
          <ul className="divide-y divide-border rounded-md border border-border text-sm">
            {evaluation.states.map((state) => {
              const badge = STATUS_BADGE[state.status];
              const existing = member.credentials.find((c) => c.requirement_id === state.requirement.id);
              return (
                <li key={state.requirement.id} className="px-3 py-2">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-medium">{state.requirement.label}</span>
                        <Badge variant={badge.variant}>{badge.label}</Badge>
                        {!state.requirement.required && <Badge variant="muted">Optional</Badge>}
                        {state.blocksClaims && <Badge variant="destructive">Blocks claims</Badge>}
                      </div>
                      <div className="text-muted-foreground">
                        {state.status === "not_started" ? state.requirement.note || "Nothing on file." : state.detail}
                        {existing?.note ? ` ${existing.note}` : ""}
                      </div>
                    </div>
                    {recording !== state.requirement.id && (
                      <Button type="button" size="sm" variant="ghost" disabled={busy !== null} onClick={() => setRecording(state.requirement.id)}>
                        {existing ? "Update" : "Record"}
                      </Button>
                    )}
                  </div>
                  {recording === state.requirement.id && (
                    <RecordCredential
                      state={state}
                      existing={existing}
                      today={today}
                      busy={busy === `record:${state.requirement.id}`}
                      onCancel={() => setRecording(null)}
                      onSave={(input) =>
                        void run(
                          `record:${state.requirement.id}`,
                          async () => (await staffApi.recordCredential(user.id, state.requirement.id, input)).staff,
                          `${state.requirement.label} recorded.`
                        ).then((ok) => {
                          if (ok) setRecording(null);
                        })
                      }
                    />
                  )}
                </li>
              );
            })}
            {evaluation.states.length === 0 && <li className="px-3 py-3 text-muted-foreground">Nothing in the registry applies to this role.</li>}
          </ul>
        </div>
      </Section>
    </div>
  );
}
