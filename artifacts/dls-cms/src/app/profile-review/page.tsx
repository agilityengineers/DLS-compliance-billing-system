// app/profile-review/page.tsx — where a client or their guardian reads the
// person-centered profile the agency wrote, and approves it or asks for
// changes. No account: the emailed link is the key.
//
// Nothing from the profile is shown until the client's date of birth has been
// entered, so a link that reaches the wrong inbox opens nothing. The page is
// written for someone who may not use a computer often: one thing to do at a
// time, large controls, plain words.
"use client";

import { useEffect, useState } from "react";
import { useSearchParams } from "next/navigation";
import { profilesApi, type ProfileReviewOpened } from "@/lib/api/admin";
import { errorMessage } from "@/lib/api/client";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { ProfileDocument } from "@/components/admin/clients/profile/profile-document";

type Stage =
  | { step: "loading" }
  | { step: "unusable"; message: string }
  | { step: "check"; agencyName: string; recipientName: string }
  | { step: "reading"; profile: ProfileReviewOpened }
  | { step: "done"; approved: boolean; agencyName: string };

function Shell({ children }: { children: React.ReactNode }) {
  return (
    <main className="min-h-screen bg-background px-4 py-8">
      <div className="mx-auto max-w-3xl space-y-6">{children}</div>
    </main>
  );
}

export default function ProfileReviewPage() {
  const token = useSearchParams().get("token") ?? "";
  const [stage, setStage] = useState<Stage>({ step: "loading" });
  const [dateOfBirth, setDateOfBirth] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [answer, setAnswer] = useState<"approve" | "changes" | null>(null);
  const [signature, setSignature] = useState("");
  const [agreed, setAgreed] = useState(false);
  const [clientSaw, setClientSaw] = useState(false);
  const [changes, setChanges] = useState("");

  useEffect(() => {
    if (!token) {
      setStage({ step: "unusable", message: "That link is incomplete. Open the link from the email again, or ask the agency to send a new one." });
      return;
    }
    let cancelled = false;
    profilesApi
      .reviewOpen(token)
      .then((r) => {
        if (cancelled) return;
        setStage(r.needsCheck ? { step: "check", agencyName: r.agencyName, recipientName: r.recipientName } : { step: "reading", profile: r });
      })
      .catch((e) => {
        if (!cancelled) setStage({ step: "unusable", message: errorMessage(e) });
      });
    return () => {
      cancelled = true;
    };
  }, [token]);

  async function open(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const r = await profilesApi.reviewOpen(token, dateOfBirth);
      if (!r.needsCheck) setStage({ step: "reading", profile: r });
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function respond(profile: ProfileReviewOpened) {
    setBusy(true);
    setError(null);
    try {
      await profilesApi.reviewRespond(
        token,
        dateOfBirth,
        answer === "approve"
          ? { decision: "approve", signatureName: signature.trim(), ...(profile.recipientRole === "guardian" ? { clientAcknowledged: clientSaw } : {}) }
          : { decision: "request_changes", changeRequest: changes.trim() }
      );
      setStage({ step: "done", approved: answer === "approve", agencyName: profile.agencyName });
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  if (stage.step === "loading") {
    return <Shell><p role="status" className="text-center text-muted-foreground">Opening the profile…</p></Shell>;
  }

  if (stage.step === "unusable") {
    return (
      <Shell>
        <div className="rounded-card border border-border bg-card p-6">
          <h1 className="page-title">This link cannot be used</h1>
          <p className="mt-2">{stage.message}</p>
        </div>
      </Shell>
    );
  }

  if (stage.step === "check") {
    return (
      <Shell>
        <form onSubmit={open} className="space-y-4 rounded-card border border-border bg-card p-6">
          <div>
            <p className="label-caps text-plum-accent">{stage.agencyName}</p>
            <h1 className="page-title">A profile is ready for your review</h1>
            <p className="mt-2">
              Hello {stage.recipientName}. Before we show it, please enter the date of birth of the person the profile is about. This keeps it private if the email reached the wrong person.
            </p>
          </div>
          <div className="max-w-xs space-y-1.5">
            <Label htmlFor="review-dob">Date of birth</Label>
            <Input id="review-dob" type="date" required autoFocus value={dateOfBirth} onChange={(e) => setDateOfBirth(e.target.value)} />
          </div>
          {error && <p className="text-sm text-destructive" role="alert">{error}</p>}
          <Button type="submit" size="lg" disabled={busy || !dateOfBirth}>{busy ? "Checking…" : "Show the profile"}</Button>
        </form>
      </Shell>
    );
  }

  if (stage.step === "done") {
    return (
      <Shell>
        <div className="rounded-card border border-border bg-card p-6">
          <h1 className="page-title">{stage.approved ? "Thank you. The profile is approved." : "Thank you. Your changes have been sent."}</h1>
          <p className="mt-2">
            {stage.approved
              ? `${stage.agencyName} has been told, and your approval is on file. You can close this page.`
              : `${stage.agencyName} has been told what you would like changed. They will update the profile and send it to you again. You can close this page.`}
          </p>
        </div>
      </Shell>
    );
  }

  const { profile } = stage;
  const isGuardian = profile.recipientRole === "guardian";
  const first = profile.clientFirstName;
  const canApprove = signature.trim().length > 0 && agreed;

  return (
    <Shell>
      <div>
        <p className="label-caps text-plum-accent">{profile.agencyName}</p>
        <h1 className="page-title">{isGuardian ? `${first}'s profile, for your review` : "Your profile, for your review"}</h1>
        <p className="mt-2">
          {isGuardian
            ? `This is the person-centered profile ${profile.agencyName} has written with ${first}. Please read it. If it is right, approve it. If something should be different, tell us what to change.`
            : `This is the profile ${profile.agencyName} has written about you. Please read it. If it is right, approve it. If something should be different, tell us what to change.`}
        </p>
        <p className="mt-1 text-sm text-muted-foreground">There is no hurry. You can come back to this link later, or print the profile to read it with family.</p>
      </div>

      <ProfileDocument clientName={profile.clientName} agencyName={profile.agencyName} photoSrc={profile.photo} content={profile.content} team={profile.team} />

      <div className="flex flex-wrap gap-3 print:hidden">
        <Button type="button" variant="outline" onClick={() => window.print()}>Print the profile</Button>
      </div>

      <section className="space-y-4 rounded-card border border-border bg-card p-6 print:hidden" aria-labelledby="review-answer-heading">
        <h2 id="review-answer-heading" className="font-serif text-xl font-semibold text-plum">What would you like to do?</h2>
        <div className="flex flex-wrap gap-3">
          <Button type="button" size="lg" variant={answer === "approve" ? "default" : "outline"} onClick={() => setAnswer("approve")}>Approve it</Button>
          <Button type="button" size="lg" variant={answer === "changes" ? "default" : "outline"} onClick={() => setAnswer("changes")}>Ask for changes</Button>
        </div>

        {answer === "approve" && (
          <div className="space-y-3">
            <label className="flex items-start gap-3">
              <input type="checkbox" className="mt-1 h-5 w-5 accent-[#5F7161]" checked={agreed} onChange={(e) => setAgreed(e.target.checked)} />
              <span>{isGuardian ? `I have read ${first}'s profile and I approve it.` : "I have read my profile and I approve it."}</span>
            </label>
            {isGuardian && (
              <label className="flex items-start gap-3">
                <input type="checkbox" className="mt-1 h-5 w-5 accent-[#5F7161]" checked={clientSaw} onChange={(e) => setClientSaw(e.target.checked)} />
                <span>{first} has seen this profile too.</span>
              </label>
            )}
            <div className="max-w-sm space-y-1.5">
              <Label htmlFor="review-signature">Type your full name. This is your signature.</Label>
              <Input id="review-signature" autoComplete="name" value={signature} onChange={(e) => setSignature(e.target.value)} />
            </div>
          </div>
        )}

        {answer === "changes" && (
          <div className="space-y-1.5">
            <Label htmlFor="review-changes">What should be changed, added or taken out?</Label>
            <Textarea id="review-changes" rows={5} value={changes} onChange={(e) => setChanges(e.target.value)} placeholder="Write it in your own words." />
          </div>
        )}

        {error && <p className="text-sm text-destructive" role="alert">{error}</p>}
        {answer && (
          <Button
            type="button"
            size="lg"
            disabled={busy || (answer === "approve" ? !canApprove : changes.trim().length === 0)}
            onClick={() => void respond(profile)}
          >
            {busy ? "Sending…" : answer === "approve" ? "Approve the profile" : "Send my changes"}
          </Button>
        )}
      </section>
    </Shell>
  );
}
