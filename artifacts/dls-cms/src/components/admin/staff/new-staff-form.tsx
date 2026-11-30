// components/admin/staff/new-staff-form.tsx — "Add new staff": the account,
// what the agency records about the person, and the invitation, in one step.
//
// The person signs in with the username chosen here, not with their email;
// the email is only where the invitation and the renewal reminders go. They
// choose their own password from the invitation (or from the one-time
// password shown here when mail is not set up), so no shared starter
// password ever exists.
"use client";

import { useState } from "react";
import Link from "next/link";
import { staffApi, type InviteResult, type OrgRole, type StaffAvailability } from "@/lib/api/admin";
import { errorMessage } from "@/lib/api/client";
import { invalidateDirectory } from "@/lib/auth/directory";
import { Button, buttonVariants } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { OneTimePassword } from "@/components/admin/one-time-password";
import { YesNoQuestion, type YesNo } from "@/components/admin/clients/guardian-fields";
import { selectClass } from "@/components/admin/clients/format";
import { AvailabilityEditor, availabilityProblem, emptyAvailability } from "./availability-editor";

/** "Garnet Rivers" → "grivers": a starting point the Admin can change. */
export function suggestUsername(fullName: string): string {
  const parts = fullName.toLowerCase().normalize("NFKD").replace(/[^a-z0-9\s-]/g, "").trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "";
  if (parts.length === 1) return parts[0]!.slice(0, 32);
  return `${parts[0]!.charAt(0)}${parts[parts.length - 1]!.replace(/-/g, "")}`.slice(0, 32);
}

export function NewStaffForm() {
  const [fullName, setFullName] = useState("");
  const [username, setUsername] = useState("");
  /** Until the Admin types a username of their own, it follows the name. */
  const [usernameTouched, setUsernameTouched] = useState(false);
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<OrgRole>("Field_Staff");
  const [hireDate, setHireDate] = useState("");
  const [jobTitle, setJobTitle] = useState("");
  const [phone, setPhone] = useState("");
  const [priorRelias, setPriorRelias] = useState<YesNo>("");
  const [priorEmployer, setPriorEmployer] = useState("");
  const [availability, setAvailability] = useState<StaffAvailability>(emptyAvailability);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [added, setAdded] = useState<{ id: string; name: string; username: string; temporaryPassword: string | null; invite: InviteResult | null } | null>(null);

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    const problem = availabilityProblem(availability);
    if (problem) return setError(problem);
    setSaving(true);
    try {
      const res = await staffApi.create({
        fullName,
        username,
        email,
        role,
        hireDate,
        jobTitle,
        phone,
        hadPriorRelias: priorRelias === "" ? null : priorRelias === "yes",
        priorReliasEmployer: priorRelias === "yes" ? priorEmployer : "",
        availability,
      });
      invalidateDirectory(); // staff lists on other screens include the new account
      setAdded({
        id: res.staff.user.id,
        name: res.staff.user.fullName,
        username: res.staff.user.username ?? username,
        temporaryPassword: res.temporaryPassword,
        invite: res.invite,
      });
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSaving(false);
    }
  }

  if (added) {
    const mailed = added.invite?.status === "sent";
    return (
      <div className="max-w-2xl space-y-4">
        <h1 className="page-title">{added.name} has been added</h1>
        <p className="text-sm text-muted-foreground">
          {mailed
            ? `An invitation was emailed to ${added.invite!.sentTo}. It tells them their username (${added.username}) and lets them choose a password; the link works once.`
            : `Their username is ${added.username}. Email is not set up on this portal, so give them the one-time password below; they choose their own at first sign-in.`}
        </p>
        {added.temporaryPassword && !mailed && (
          <OneTimePassword email={added.username} password={added.temporaryPassword} onDismiss={() => setAdded({ ...added, temporaryPassword: null })} />
        )}
        <p className="text-sm">
          Next: upload their driver&apos;s license, auto insurance card and any licenses on their profile, so the portal can tell you when each is due for renewal.
        </p>
        <div className="flex flex-wrap gap-3">
          <Link href={`/admin/staff/${added.id}`} className={buttonVariants()}>Open {added.name.split(" ")[0]}&apos;s profile</Link>
          <Link href="/admin/staff" className={buttonVariants({ variant: "ghost" })}>Back to staff</Link>
        </div>
      </div>
    );
  }

  return (
    <div className="max-w-3xl space-y-6">
      <div>
        <Link href="/admin/staff" className="text-sm text-plum hover:underline">← Staff &amp; credentials</Link>
        <h1 className="page-title">Add new staff</h1>
        <p className="text-sm text-muted-foreground">
          Creates their sign-in, saves what you know about them, and sends the invitation to the portal.
        </p>
      </div>
      <form onSubmit={onSubmit} className="space-y-6">
        <section className="rounded-card border border-border bg-card">
          <h2 className="border-b border-border px-4 py-3 font-medium">Sign-in</h2>
          <div className="grid gap-4 p-4 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="staff-fullName">Full name</Label>
              <Input
                id="staff-fullName"
                required
                value={fullName}
                onChange={(e) => {
                  setFullName(e.target.value);
                  if (!usernameTouched) setUsername(suggestUsername(e.target.value));
                }}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="staff-username">Username</Label>
              <Input
                id="staff-username"
                required
                minLength={3}
                maxLength={32}
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                value={username}
                onChange={(e) => {
                  setUsernameTouched(true);
                  setUsername(e.target.value.toLowerCase());
                }}
              />
              <p className="text-xs text-muted-foreground">What they type to sign in. Letters, numbers, dots, hyphens and underscores.</p>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="staff-email">Email</Label>
              <Input id="staff-email" type="email" required value={email} onChange={(e) => setEmail(e.target.value)} />
              <p className="text-xs text-muted-foreground">Where the invitation and renewal reminders go. It is not their sign-in.</p>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="staff-role">Portal role</Label>
              <select id="staff-role" className={selectClass} value={role} onChange={(e) => setRole(e.target.value as OrgRole)}>
                <option value="Field_Staff">Field Staff</option>
                <option value="Scheduler">Scheduler</option>
                <option value="Admin">Admin</option>
              </select>
            </div>
          </div>
        </section>

        <section className="rounded-card border border-border bg-card">
          <h2 className="border-b border-border px-4 py-3 font-medium">Employment</h2>
          <div className="grid gap-4 p-4 sm:grid-cols-3">
            <div className="space-y-1.5"><Label htmlFor="staff-hireDate">Hire date</Label><Input id="staff-hireDate" type="date" required value={hireDate} onChange={(e) => setHireDate(e.target.value)} /></div>
            <div className="space-y-1.5"><Label htmlFor="staff-jobTitle">Job title</Label><Input id="staff-jobTitle" required value={jobTitle} onChange={(e) => setJobTitle(e.target.value)} placeholder="Direct Support Professional" /></div>
            <div className="space-y-1.5"><Label htmlFor="staff-phone">Cell phone</Label><Input id="staff-phone" type="tel" value={phone} onChange={(e) => setPhone(e.target.value)} /></div>
          </div>
        </section>

        <section className="rounded-card border border-border bg-card">
          <h2 className="border-b border-border px-4 py-3 font-medium">Relias training</h2>
          <div className="space-y-4 p-4">
            <YesNoQuestion
              name="staff-prior-relias"
              question="Have they had Relias training at a previous job?"
              value={priorRelias}
              required
              onChange={setPriorRelias}
            />
            {priorRelias === "yes" && (
              <div className="max-w-md space-y-1.5">
                <Label htmlFor="staff-priorEmployer">Which employer was it with?</Label>
                <Input id="staff-priorEmployer" required value={priorEmployer} onChange={(e) => setPriorEmployer(e.target.value)} />
                <p className="text-xs text-muted-foreground">
                  With the employer&apos;s name you can ask Relias to look them up and transfer their completed trainings, so they do not repeat courses.
                </p>
              </div>
            )}
          </div>
        </section>

        <section className="rounded-card border border-border bg-card">
          <h2 className="border-b border-border px-4 py-3 font-medium">Availability to work</h2>
          <div className="space-y-2 p-4">
            <p className="text-sm text-muted-foreground">Tick the days they can work and, if they gave them, the hours. This can be filled in or changed later on their profile.</p>
            <AvailabilityEditor value={availability} onChange={setAvailability} idPrefix="staff-availability" />
          </div>
        </section>

        <p className="text-sm text-muted-foreground">
          Driver&apos;s license, auto insurance and other licenses are uploaded on their profile once the account exists.
        </p>
        {error && <p className="text-sm text-destructive" role="alert">{error}</p>}
        <div className="flex gap-3">
          <Button type="submit" disabled={saving}>{saving ? "Adding…" : "Add staff and send invitation"}</Button>
          <Link href="/admin/staff" className={buttonVariants({ variant: "ghost" })}>Cancel</Link>
        </div>
      </form>
    </div>
  );
}
