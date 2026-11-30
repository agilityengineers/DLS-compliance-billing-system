// components/admin/clients/profile/client-profile-tab.tsx — the client's
// person-centered profile: write it, show it to the client (or their guardian),
// take their approval or their changes, and keep every version.
//
// The flow is draft → sent → approved, or → changes requested and then a
// revision as a NEW version. A version that has been sent cannot be edited, so
// what a person approved, and what they objected to, both stay as they were.
// Approval can arrive three ways: through the emailed link, in person on this
// device, or on a signed paper copy that is then uploaded.
"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import {
  AUTHORIZATION_SERVICE_LABELS,
  PROFILE_SECTION_KEYS,
  PROFILE_SECTION_TITLES,
  PROFILE_SERVICE_FIELDS,
  PROFILE_SERVICE_FIELD_TITLES,
  clientsApi,
  profilesApi,
  type ClientProfileResponse,
  type ClientRecord,
  type ProfileContent,
  type ProfileReviewerRole,
  type ProfileSectionKey,
  type ProfileServiceField,
  type ProfileVersion,
} from "@/lib/api/admin";
import { errorMessage } from "@/lib/api/client";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { clientName, formatDate, selectClass } from "../format";
import { ProfileDocument } from "./profile-document";
import { profileStanding } from "./standing";

// ── the editor's working copy ──────────────────────────────────────────────
// Each list is edited as plain text, one statement per line, the way it will
// read on the profile.
interface ServiceDraft {
  service: string;
  currentSkills: string;
  developingSkills: string;
  abilities: string;
  goals: string;
}
interface Draft {
  sections: Record<ProfileSectionKey, string>;
  services: ServiceDraft[];
  includePhoto: boolean;
  includeTeam: boolean;
}

const toText = (items: string[]) => items.join("\n");
/** One statement per line; a leading dash or bullet typed out of habit is dropped. */
const toItems = (text: string) =>
  text
    .split("\n")
    .map((line) => line.replace(/^\s*[-•*]\s*/, "").trim())
    .filter(Boolean);

function draftOf(content: ProfileContent): Draft {
  return {
    sections: Object.fromEntries(PROFILE_SECTION_KEYS.map((k) => [k, toText(content.sections[k] ?? [])])) as Record<ProfileSectionKey, string>,
    services: content.services.map((s) => ({
      service: s.service,
      currentSkills: toText(s.currentSkills),
      developingSkills: toText(s.developingSkills),
      abilities: toText(s.abilities),
      goals: toText(s.goals),
    })),
    includePhoto: content.includePhoto,
    includeTeam: content.includeTeam,
  };
}

function contentOf(draft: Draft): ProfileContent {
  return {
    sections: Object.fromEntries(PROFILE_SECTION_KEYS.map((k) => [k, toItems(draft.sections[k])])) as Record<ProfileSectionKey, string[]>,
    services: draft.services
      .map((s) => ({
        service: s.service.trim(),
        currentSkills: toItems(s.currentSkills),
        developingSkills: toItems(s.developingSkills),
        abilities: toItems(s.abilities),
        goals: toItems(s.goals),
      }))
      // A service section with no name and nothing in it was never filled in.
      .filter((s) => s.service || PROFILE_SERVICE_FIELDS.some((f) => s[f].length > 0))
      .map((s) => ({ ...s, service: s.service || "Service" })),
    includePhoto: draft.includePhoto,
    includeTeam: draft.includeTeam,
  };
}

const SECTION_HINTS: Record<ProfileSectionKey, string> = {
  admire: "My patience with kids\nI'm kind, caring and fun\nI don't hold a grudge",
  importantTo: "Spending time with my friends\nHelping out at church\nWriting down my tasks",
  hopesDreams: "Take childhood certification courses\nTravel to Hawaii",
  supportMe: "Positive feedback and compliments\nOpen, honest communication",
  communicate: "When I am frustrated I tend to walk off\nWhen I'm sad I sometimes cry and need a hug",
};

const SERVICE_HINTS: Record<ProfileServiceField, string> = {
  currentSkills: "Greets customers warmly\nFollows a written checklist",
  developingSkills: "Filling in an application on my own",
  abilities: "Remembers a routine after two tries",
  goals: "A part-time job working with children",
};

const STATUS_BADGE: Record<ProfileVersion["status"], { label: string; variant: "success" | "warning" | "destructive" | "muted" }> = {
  draft: { label: "Draft", variant: "muted" },
  sent: { label: "Out for review", variant: "warning" },
  changes_requested: { label: "Changes requested", variant: "destructive" },
  approved: { label: "Approved", variant: "success" },
};

const METHOD_LABEL = { link: "through the emailed link", in_person: "in person", paper: "on a signed paper copy" } as const;
const ROLE_LABEL: Record<ProfileReviewerRole, string> = { client: "the client", guardian: "guardian" };

const day = (iso: string | null) => (iso ? formatDate(iso.slice(0, 10)) : "");

/** Who approved, how and when: the line under an approved profile. */
function approvalLine(v: ProfileVersion): string {
  if (v.status !== "approved") return "";
  const who = `${v.approvedByName ?? "Someone"}${v.approvedByRole === "guardian" ? " (guardian)" : ""}`;
  const seen = v.approvedByRole === "guardian" ? (v.clientAcknowledged ? "; the client has seen it too" : "") : "";
  return `Approved by ${who} ${v.approvalMethod ? METHOD_LABEL[v.approvalMethod] : ""} on ${day(v.respondedAt)}${seen}. Next review due ${formatDate(v.reviewDueOn)}.`;
}

type Panel = "email" | "in_person" | "paper" | "changes" | null;

export function ClientProfileTab({
  client,
  today,
  agencyName,
  canWrite,
}: {
  client: ClientRecord;
  today: string;
  agencyName: string;
  /** Office roles write and send profiles; anyone else with the capability reads them. */
  canWrite: boolean;
}) {
  const [data, setData] = useState<ClientProfileResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  /** The version on screen; null follows the latest. */
  const [viewing, setViewing] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [dirty, setDirty] = useState(false);
  const [panel, setPanel] = useState<Panel>(null);
  const [reviewLink, setReviewLink] = useState<string | null>(null);

  // ── the approval forms ──
  const [recipientName, setRecipientName] = useState("");
  const [recipientEmail, setRecipientEmail] = useState("");
  const [reviewerRole, setReviewerRole] = useState<ProfileReviewerRole>("client");
  const [signerName, setSignerName] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [clientSaw, setClientSaw] = useState(false);
  const [signedOn, setSignedOn] = useState(today);
  const [changeText, setChangeText] = useState("");
  const paperInput = useRef<HTMLInputElement>(null);

  const name = clientName(client);
  const first = client.firstName;

  function adopt(next: ClientProfileResponse) {
    setData(next);
    const latest = next.versions[0];
    setDraft(latest?.status === "draft" ? draftOf(latest.content) : null);
    setDirty(false);
    setReviewerRole(next.reviewer.role);
    setRecipientName((n) => n || next.reviewer.name || "");
    setRecipientEmail((e) => e || next.reviewer.email || "");
    setSignerName((n) => n || next.reviewer.name || "");
  }

  useEffect(() => {
    let cancelled = false;
    profilesApi
      .get(client.id)
      .then((r) => {
        if (!cancelled) adopt(r);
      })
      .catch((e) => {
        if (!cancelled) setError(errorMessage(e));
      });
    return () => {
      cancelled = true;
    };
    // The reviewer follows the record: a guardian added a moment ago should be offered here.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client.id, client.guardianshipStatus, client.guardianEmail, client.email]);

  /** Runs one step, then re-reads the profile so the screen shows what is on file. */
  async function run(key: string, fn: () => Promise<void>, done?: string): Promise<boolean> {
    setBusy(key);
    setError(null);
    setNotice(null);
    try {
      await fn();
      adopt(await profilesApi.get(client.id));
      setViewing(null);
      if (done) setNotice(done);
      return true;
    } catch (e) {
      setError(errorMessage(e));
      return false;
    } finally {
      setBusy(null);
    }
  }

  const versions = data?.versions ?? [];
  const latest = versions[0] ?? null;
  const approved = versions.find((v) => v.status === "approved") ?? null;
  const shown = versions.find((v) => v.id === viewing) ?? latest;
  const standing = useMemo(() => profileStanding(latest, approved, today), [latest, approved, today]);
  const photoSrc = client.photoUpdatedAt ? clientsApi.photo.url(client.id, client.photoUpdatedAt) : null;

  if (error && !data) return <p className="text-sm text-destructive" role="alert">{error}</p>;
  if (!data) return <p className="text-sm text-muted-foreground">Loading the profile…</p>;

  const editing = canWrite && latest?.status === "draft" && draft !== null && shown?.id === latest.id;
  const open = latest && (latest.status === "draft" || latest.status === "sent");
  const isGuardianReview = reviewerRole === "guardian";

  /** Saves the draft if it has unsaved edits; the approval steps all start with this. */
  async function saveIfDirty() {
    if (latest?.status === "draft" && draft && dirty) await profilesApi.save(client.id, latest.id, contentOf(draft));
  }

  const setSection = (key: ProfileSectionKey, value: string) => {
    setDirty(true);
    setDraft((d) => (d ? { ...d, sections: { ...d.sections, [key]: value } } : d));
  };
  const setService = (index: number, patch: Partial<ServiceDraft>) => {
    setDirty(true);
    setDraft((d) => (d ? { ...d, services: d.services.map((s, i) => (i === index ? { ...s, ...patch } : s)) } : d));
  };
  const addService = (service = "") => {
    setDirty(true);
    setDraft((d) => (d ? { ...d, services: [...d.services, { service, currentSkills: "", developingSkills: "", abilities: "", goals: "" }] } : d));
  };
  /** The services on the client's plan that the profile has no section for yet. */
  const offered = data.services
    .map((s) => AUTHORIZATION_SERVICE_LABELS[s] ?? s)
    .filter((label) => label !== "Other" && !(draft?.services ?? []).some((s) => s.service.trim().toLowerCase() === label.toLowerCase()));

  const document = shown && (
    <ProfileDocument
      clientName={editing ? name : shown.snapshot?.clientName ?? name}
      agencyName={agencyName}
      photoSrc={photoSrc}
      content={editing && draft ? contentOf(draft) : shown.content}
      team={shown.snapshot?.team ?? data.team}
      footer={
        shown.status === "approved"
          ? `Version ${shown.versionNumber}. ${approvalLine(shown)}`
          : shown.status === "sent"
            ? `Version ${shown.versionNumber}. Sent to ${shown.sentToName ?? "the reviewer"} on ${day(shown.sentAt)}; not yet approved.`
            : shown.status === "changes_requested"
              ? `Version ${shown.versionNumber}. Not approved: changes were requested on ${day(shown.respondedAt)}.`
              : `Version ${shown.versionNumber}. Draft, not yet approved.`
      }
    />
  );

  return (
    <div className="space-y-5">
      {/* ── where it stands ── */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-card border border-border bg-card px-4 py-3">
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <Badge variant={standing.variant}>{standing.label}</Badge>
          <span>{standing.detail}</span>
          {standing.missing && <span className="text-muted-foreground">A current, approved profile is required in the client&apos;s file.</span>}
        </div>
        <div className="flex flex-wrap gap-2">
          {shown && <Button type="button" size="sm" variant="outline" onClick={() => window.print()}>Print</Button>}
          {canWrite && !open && (
            <Button
              type="button"
              size="sm"
              disabled={busy !== null}
              onClick={() => void run("start", async () => void (await profilesApi.start(client.id)), latest ? "A new version was started from the last one." : undefined)}
            >
              {busy === "start" ? "Starting…" : !latest ? "Start the profile" : latest.status === "changes_requested" ? "Start the revision" : "Start this year's version"}
            </Button>
          )}
        </div>
      </div>

      {error && <p className="text-sm text-destructive" role="alert">{error}</p>}
      {notice && <p className="rounded-btn bg-pill-success px-3 py-1.5 text-sm text-pill-success-fg" role="status">{notice}</p>}
      {reviewLink && (
        <div className="space-y-1 rounded-card border border-pill-warning-fg/30 bg-pill-warning p-3 text-sm text-pill-warning-fg" role="status">
          <p className="font-medium">Email is not set up on this portal, so the link was not sent.</p>
          <p>Give this link to {recipientName || "the reviewer"} yourself. It is shown only now:</p>
          <code className="block break-all rounded-btn bg-white px-2 py-1 text-xs text-foreground">{reviewLink.startsWith("http") ? reviewLink : `${window.location.origin}${reviewLink}`}</code>
          <button type="button" className="text-xs underline" onClick={() => setReviewLink(null)}>Done</button>
        </div>
      )}

      {!latest && (
        <div className="rounded-card border border-dashed border-border px-4 py-8 text-center text-sm text-muted-foreground">
          <p>No person-centered profile yet. Every client needs one on file, written for the services {agencyName} provides them and approved by {data.reviewer.role === "guardian" ? "their guardian" : "the client"}.</p>
          {!canWrite && <p className="mt-2">An Admin or Scheduler starts it.</p>}
        </div>
      )}

      {/* ── what they asked to change ── */}
      {shown?.status === "changes_requested" && (
        <div className="rounded-card border border-pill-danger-fg/30 bg-pill-danger p-4 text-sm text-pill-danger-fg">
          <p className="font-medium">Changes requested on {day(shown.respondedAt)}{shown.sentToName ? ` by ${shown.sentToName}` : ""}</p>
          <p className="mt-1 whitespace-pre-wrap">{shown.changeRequest}</p>
          {shown.id === latest?.id && canWrite && <p className="mt-2 text-xs">Start the revision to write a new version; this one stays on file as it was.</p>}
        </div>
      )}

      {/* ── the editor ── */}
      {editing && draft && latest && (
        <form
          className="space-y-5"
          onSubmit={(e) => {
            e.preventDefault();
            void run("save", saveIfDirty, "Draft saved.");
          }}
        >
          <section className="rounded-card border border-border bg-card">
            <h2 className="border-b border-border px-4 py-3 font-medium">About {first}</h2>
            <p className="px-4 pt-3 text-sm text-muted-foreground">
              Write each section in {first}&apos;s own words, one statement per line. The preview below shows how it will read.
            </p>
            <div className="grid gap-4 p-4 lg:grid-cols-2">
              {PROFILE_SECTION_KEYS.map((key) => (
                <div key={key} className={`space-y-1.5 ${key === "hopesDreams" ? "lg:col-span-2" : ""}`}>
                  <Label htmlFor={`pcp-${key}`}>{PROFILE_SECTION_TITLES[key]}</Label>
                  <Textarea id={`pcp-${key}`} rows={5} value={draft.sections[key]} onChange={(e) => setSection(key, e.target.value)} placeholder={SECTION_HINTS[key]} />
                </div>
              ))}
            </div>
          </section>

          <section className="rounded-card border border-border bg-card">
            <h2 className="border-b border-border px-4 py-3 font-medium">For each service with {agencyName}</h2>
            <div className="space-y-4 p-4">
              <p className="text-sm text-muted-foreground">
                What makes this {agencyName}&apos;s own profile: for each service you provide {first}, their current skills, the skills they are developing, their abilities and their goals.
              </p>
              {draft.services.map((s, i) => (
                <div key={i} role="group" aria-label={s.service || `Service ${i + 1}`} className="space-y-3 rounded-md border border-border bg-muted/30 p-4">
                  <div className="flex flex-wrap items-end justify-between gap-3">
                    <div className="w-full max-w-sm space-y-1.5">
                      <Label htmlFor={`pcp-service-${i}`}>Service</Label>
                      <Input id={`pcp-service-${i}`} value={s.service} onChange={(e) => setService(i, { service: e.target.value })} placeholder="Job Development" />
                    </div>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      onClick={() => {
                        setDirty(true);
                        setDraft((d) => (d ? { ...d, services: d.services.filter((_, j) => j !== i) } : d));
                      }}
                    >
                      Remove this service
                    </Button>
                  </div>
                  <div className="grid gap-3 lg:grid-cols-2">
                    {PROFILE_SERVICE_FIELDS.map((field) => (
                      <div key={field} className="space-y-1.5">
                        <Label htmlFor={`pcp-service-${i}-${field}`}>{PROFILE_SERVICE_FIELD_TITLES[field]}</Label>
                        <Textarea id={`pcp-service-${i}-${field}`} rows={4} value={s[field]} onChange={(e) => setService(i, { [field]: e.target.value })} placeholder={SERVICE_HINTS[field]} />
                      </div>
                    ))}
                  </div>
                </div>
              ))}
              <div className="flex flex-wrap gap-2">
                {offered.map((label) => (
                  <Button key={label} type="button" size="sm" variant="outline" onClick={() => addService(label)}>Add {label}</Button>
                ))}
                <Button type="button" size="sm" variant="outline" onClick={() => addService()}>Add another service</Button>
              </div>
            </div>
          </section>

          <section className="rounded-card border border-border bg-card">
            <h2 className="border-b border-border px-4 py-3 font-medium">What the profile shows</h2>
            <div className="space-y-2 p-4 text-sm">
              <label className="flex items-center gap-2">
                <input type="checkbox" className="h-4 w-4 accent-[#5F7161]" checked={draft.includePhoto} onChange={(e) => { setDirty(true); setDraft({ ...draft, includePhoto: e.target.checked }); }} />
                {first}&apos;s photo from the face sheet{client.photoUpdatedAt ? "" : " (none uploaded yet; initials show instead)"}
              </label>
              <label className="flex items-center gap-2">
                <input type="checkbox" className="h-4 w-4 accent-[#5F7161]" checked={draft.includeTeam} onChange={(e) => { setDirty(true); setDraft({ ...draft, includeTeam: e.target.checked }); }} />
                The team listing ({data.team.length} on file: the case manager and other agencies)
              </label>
            </div>
          </section>

          <div className="flex flex-wrap items-center gap-3">
            <Button type="submit" disabled={busy !== null || !dirty}>{busy === "save" ? "Saving…" : "Save draft"}</Button>
            {dirty && <span className="text-sm text-muted-foreground">Unsaved changes.</span>}
            {latest.sentAt === null && (
              <Button
                type="button"
                variant="ghost"
                disabled={busy !== null}
                onClick={() => void run("discard", async () => void (await profilesApi.discard(client.id, latest.id)), "Draft discarded.")}
              >
                Discard this draft
              </Button>
            )}
          </div>
        </form>
      )}

      {/* ── the profile as it reads ── */}
      {shown && (
        <div className="space-y-2">
          {editing && <h2 className="font-medium">Preview</h2>}
          {viewing && shown.id !== latest?.id && (
            <p className="text-sm text-muted-foreground">
              Showing version {shown.versionNumber}, kept as it was.{" "}
              <button type="button" className="underline" onClick={() => setViewing(null)}>Back to the latest</button>
            </p>
          )}
          {document}
          {shown.status === "approved" && shown.signedFileId && (
            <p className="text-sm">
              <a className="text-plum underline" href={profilesApi.signedCopyUrl(client.id, shown.id)}>Download the signed copy</a>
            </p>
          )}
        </div>
      )}

      {/* ── getting it approved ── */}
      {canWrite && latest && open && shown?.id === latest.id && (
        <section className="rounded-card border border-border bg-card" aria-labelledby="pcp-approval-heading">
          <h2 id="pcp-approval-heading" className="border-b border-border px-4 py-3 font-medium">
            {latest.status === "sent" ? "Out for review" : `Show it to ${isGuardianReview ? `${first}'s guardian` : first} and get their approval`}
          </h2>
          <div className="space-y-4 p-4">
            {latest.status === "sent" ? (
              <p className="text-sm">
                Sent to <strong>{latest.sentToName}</strong> on {day(latest.sentAt)}. The link works for {data.reviewLinkDays} days, so the family can take their time.
                The profile cannot be edited while it is out; withdraw it to make changes.
              </p>
            ) : (
              <p className="text-sm text-muted-foreground">
                {data.reviewer.role === "guardian"
                  ? `${first} has a guardian, so the guardian approves; they can confirm ${first} has seen it too.`
                  : `${first} approves their own profile.`}{" "}
                They can read it, ask for changes, or approve it, and the approval is recorded here for a year.
              </p>
            )}
            <div className="flex flex-wrap gap-2">
              <Button type="button" size="sm" variant={panel === "email" ? "default" : "outline"} onClick={() => setPanel(panel === "email" ? null : "email")}>
                {latest.status === "sent" ? "Send the link again" : "Email them a link"}
              </Button>
              <Button type="button" size="sm" variant={panel === "in_person" ? "default" : "outline"} onClick={() => setPanel(panel === "in_person" ? null : "in_person")}>Approve in person</Button>
              <Button type="button" size="sm" variant={panel === "paper" ? "default" : "outline"} onClick={() => setPanel(panel === "paper" ? null : "paper")}>Upload a signed copy</Button>
              <Button type="button" size="sm" variant={panel === "changes" ? "default" : "outline"} onClick={() => setPanel(panel === "changes" ? null : "changes")}>They asked for changes</Button>
              {latest.status === "sent" && (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  disabled={busy !== null}
                  onClick={() => void run("withdraw", async () => void (await profilesApi.withdraw(client.id, latest.id)), "Withdrawn. The link no longer works and the draft can be edited.")}
                >
                  {busy === "withdraw" ? "Withdrawing…" : "Withdraw to edit"}
                </Button>
              )}
            </div>

            {panel === "email" && (
              <div role="group" aria-label="Email a review link" className="space-y-3 rounded-md border border-border bg-muted/30 p-4">
                <div className="grid gap-3 sm:grid-cols-3">
                  <div className="space-y-1.5">
                    <Label htmlFor="pcp-recipient-role">Who is reviewing</Label>
                    <select id="pcp-recipient-role" className={selectClass} value={reviewerRole} onChange={(e) => setReviewerRole(e.target.value as ProfileReviewerRole)}>
                      <option value="client">The client</option>
                      <option value="guardian">Their guardian</option>
                    </select>
                  </div>
                  <div className="space-y-1.5"><Label htmlFor="pcp-recipient-name">Their name</Label><Input id="pcp-recipient-name" value={recipientName} onChange={(e) => setRecipientName(e.target.value)} /></div>
                  <div className="space-y-1.5"><Label htmlFor="pcp-recipient-email">Their email</Label><Input id="pcp-recipient-email" type="email" value={recipientEmail} onChange={(e) => setRecipientEmail(e.target.value)} /></div>
                </div>
                <p className="text-xs text-muted-foreground">
                  The email says only that a profile is waiting; nothing about {first} is in it.{" "}
                  {data.hasDateOfBirth
                    ? `To open the profile they enter ${first}'s date of birth, so a link that reaches the wrong person opens nothing.`
                    : `${first} has no date of birth on file, so the link alone opens the profile. Add the date of birth to the record for the extra check.`}
                </p>
                <Button
                  type="button"
                  size="sm"
                  disabled={busy !== null || !recipientName.trim() || !recipientEmail.trim()}
                  onClick={() =>
                    void run(
                      "send",
                      async () => {
                        await saveIfDirty();
                        const res = await profilesApi.send(client.id, latest.id, { recipientName: recipientName.trim(), recipientEmail: recipientEmail.trim(), recipientRole: reviewerRole });
                        setReviewLink(res.reviewLink);
                        setPanel(null);
                      },
                      `Sent for review to ${recipientName.trim()}.`
                    )
                  }
                >
                  {busy === "send" ? "Sending…" : "Send for review"}
                </Button>
              </div>
            )}

            {(panel === "in_person" || panel === "paper") && (
              <div role="group" aria-label={panel === "paper" ? "Upload a signed copy" : "Approve in person"} className="space-y-3 rounded-md border border-border bg-muted/30 p-4">
                <p className="text-sm">
                  {panel === "paper"
                    ? "Print the profile, have it signed, then upload a scan or photo of the signed copy. It is filed with the client's paperwork."
                    : `Hand this screen to ${isGuardianReview ? `${first}'s guardian` : first}, or read the profile above with them. They type their name to approve.`}
                </p>
                <div className="grid gap-3 sm:grid-cols-3">
                  <div className="space-y-1.5">
                    <Label htmlFor="pcp-signer-role">Who is approving</Label>
                    <select id="pcp-signer-role" className={selectClass} value={reviewerRole} onChange={(e) => setReviewerRole(e.target.value as ProfileReviewerRole)}>
                      <option value="client">The client</option>
                      <option value="guardian">Their guardian</option>
                    </select>
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="pcp-signer-name">{panel === "paper" ? "Name on the signature line" : "Type your full name"}</Label>
                    <Input id="pcp-signer-name" autoComplete="off" value={signerName} onChange={(e) => setSignerName(e.target.value)} />
                  </div>
                  {panel === "paper" && (
                    <div className="space-y-1.5"><Label htmlFor="pcp-signed-on">Date signed</Label><Input id="pcp-signed-on" type="date" max={today} value={signedOn} onChange={(e) => setSignedOn(e.target.value)} /></div>
                  )}
                </div>
                {panel === "paper" && (
                  <div className="space-y-1.5">
                    <Label htmlFor="pcp-signed-file">The signed copy</Label>
                    <input ref={paperInput} id="pcp-signed-file" type="file" accept=".pdf,.png,.jpg,.jpeg,.webp,.heic,application/pdf,image/*" className="block w-full text-sm file:mr-3 file:rounded-btn file:border file:border-border file:bg-card file:px-3 file:py-1.5 file:text-sm" />
                  </div>
                )}
                {panel === "in_person" && (
                  <label className="flex items-start gap-2 text-sm">
                    <input type="checkbox" className="mt-0.5 h-4 w-4 accent-[#5F7161]" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} />
                    I have read this profile and I approve it.
                  </label>
                )}
                {isGuardianReview && (
                  <label className="flex items-start gap-2 text-sm">
                    <input type="checkbox" className="mt-0.5 h-4 w-4 accent-[#5F7161]" checked={clientSaw} onChange={(e) => setClientSaw(e.target.checked)} />
                    {first} has seen this profile too.
                  </label>
                )}
                <Button
                  type="button"
                  size="sm"
                  disabled={busy !== null || !signerName.trim() || (panel === "in_person" && !confirmed)}
                  onClick={() => {
                    const file = paperInput.current?.files?.[0];
                    if (panel === "paper" && !file) return setError("Choose the scan or photo of the signed copy.");
                    void run(
                      "approve",
                      async () => {
                        await saveIfDirty();
                        const who = { approvedByName: signerName.trim(), approvedByRole: reviewerRole, ...(isGuardianReview ? { clientAcknowledged: clientSaw } : {}) };
                        if (panel === "paper" && file) await profilesApi.approveOnPaper(client.id, latest.id, file, { ...who, signedOn });
                        else await profilesApi.approveInPerson(client.id, latest.id, who);
                        setPanel(null);
                        setConfirmed(false);
                      },
                      "Approval recorded."
                    );
                  }}
                >
                  {busy === "approve" ? "Recording…" : panel === "paper" ? "Upload and record the approval" : "Approve the profile"}
                </Button>
              </div>
            )}

            {panel === "changes" && (
              <div role="group" aria-label="Record requested changes" className="space-y-3 rounded-md border border-border bg-muted/30 p-4">
                <div className="space-y-1.5">
                  <Label htmlFor="pcp-change-text">What they would like changed</Label>
                  <Textarea id="pcp-change-text" rows={3} value={changeText} onChange={(e) => setChangeText(e.target.value)} placeholder="Told us in the meeting that…" />
                </div>
                <p className="text-xs text-muted-foreground">This version is then kept as it is, marked not approved, and the revision is written as the next version.</p>
                <Button
                  type="button"
                  size="sm"
                  disabled={busy !== null || !changeText.trim()}
                  onClick={() =>
                    void run(
                      "changes",
                      async () => {
                        await saveIfDirty();
                        await profilesApi.requestChanges(client.id, latest.id, changeText.trim());
                        setPanel(null);
                        setChangeText("");
                      },
                      "Recorded. Start the revision when you are ready."
                    )
                  }
                >
                  {busy === "changes" ? "Recording…" : "Record the request"}
                </Button>
              </div>
            )}
          </div>
        </section>
      )}

      {/* ── every version, kept ── */}
      {versions.length > 0 && (
        <section className="rounded-card border border-border bg-card" aria-labelledby="pcp-history-heading">
          <h2 id="pcp-history-heading" className="border-b border-border px-4 py-3 font-medium">Versions</h2>
          <ul className="divide-y divide-border text-sm">
            {versions.map((v) => {
              const badge = STATUS_BADGE[v.status];
              return (
                <li key={v.id} className="flex flex-wrap items-center justify-between gap-3 px-4 py-2.5">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-medium">Version {v.versionNumber}</span>
                      <Badge variant={badge.variant}>{badge.label}</Badge>
                      {shown?.id === v.id && <span className="text-xs text-muted-foreground">shown above</span>}
                    </div>
                    <div className="text-muted-foreground">
                      {v.status === "approved"
                        ? approvalLine(v)
                        : v.status === "changes_requested"
                          ? `Changes requested on ${day(v.respondedAt)}${v.sentToName ? ` by ${v.sentToName}` : ""}.`
                          : v.status === "sent"
                            ? `Sent to ${v.sentToName} (${ROLE_LABEL[v.sentToRole ?? "client"]}) on ${day(v.sentAt)}.`
                            : `Started ${day(v.createdAt)}; last saved ${day(v.updatedAt)}.`}
                    </div>
                  </div>
                  {shown?.id !== v.id && <Button type="button" size="sm" variant="ghost" onClick={() => setViewing(v.id)}>View</Button>}
                </li>
              );
            })}
          </ul>
        </section>
      )}
    </div>
  );
}
