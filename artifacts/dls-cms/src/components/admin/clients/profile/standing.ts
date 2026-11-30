// components/admin/clients/profile/standing.ts — where a client's
// person-centered profile stands, in one phrase: on file and current, waiting
// on someone, or missing. The roster's flag, the "needs attention" list and
// the Profile tab's banner all read this, so they cannot disagree.
import type { ProfileVersionBrief } from "@/lib/api/admin";
import { daysUntil } from "../format";

export type StandingKind = "none" | "draft" | "awaiting" | "changes" | "current" | "due_soon" | "overdue";

export interface ProfileStanding {
  kind: StandingKind;
  /** Short, for a badge. */
  label: string;
  /** One sentence, for a list or a banner. */
  detail: string;
  variant: "success" | "warning" | "destructive" | "muted";
  /** True when the file does not hold a current, approved profile. */
  missing: boolean;
}

/** How long before the anniversary the annual review starts to show. */
export const REVIEW_DUE_SOON_DAYS = 30;

function ago(iso: string | null, today: string): string {
  if (!iso) return "";
  const days = -(daysUntil(iso.slice(0, 10), today) ?? 0);
  if (days <= 0) return "today";
  return days === 1 ? "yesterday" : `${days} days ago`;
}

function fmt(iso: string): string {
  const [y, m, d] = iso.split("-");
  return y && m && d ? `${m}/${d}/${y}` : iso;
}

export function profileStanding(
  latest: ProfileVersionBrief | null | undefined,
  approved: ProfileVersionBrief | null | undefined,
  today: string
): ProfileStanding {
  const dueIn = approved?.reviewDueOn ? daysUntil(approved.reviewDueOn, today) : null;
  const approvalCurrent = dueIn !== null && dueIn >= 0;
  const missing = !approvalCurrent;

  if (!latest) {
    return { kind: "none", label: "No profile", detail: "No person-centered profile has been started.", variant: "destructive", missing: true };
  }
  if (latest.status === "sent") {
    const who = latest.sentToName ? ` to ${latest.sentToName}` : "";
    return {
      kind: "awaiting",
      label: "Awaiting approval",
      detail: `Sent${who} ${ago(latest.sentAt, today)}; waiting for their answer.`,
      variant: "warning",
      missing,
    };
  }
  if (latest.status === "changes_requested") {
    return { kind: "changes", label: "Changes requested", detail: `Changes were asked for ${ago(latest.respondedAt, today)}; a revision is needed.`, variant: "destructive", missing };
  }
  if (latest.status === "draft" && !approvalCurrent) {
    return { kind: "draft", label: "Draft", detail: "A draft has been started but not sent for approval.", variant: "warning", missing: true };
  }
  // The latest version is approved, or a revision is being drafted while an approval is still current.
  if (approved?.reviewDueOn && dueIn !== null) {
    if (dueIn < 0) {
      return { kind: "overdue", label: "Annual review overdue", detail: `The yearly approval was due ${fmt(approved.reviewDueOn)}.`, variant: "destructive", missing: true };
    }
    if (dueIn <= REVIEW_DUE_SOON_DAYS) {
      return { kind: "due_soon", label: "Annual review due", detail: `The yearly approval is due ${fmt(approved.reviewDueOn)}.`, variant: "warning", missing: false };
    }
    return { kind: "current", label: "Approved", detail: `Approved; next review due ${fmt(approved.reviewDueOn)}.`, variant: "success", missing: false };
  }
  return { kind: "draft", label: "Draft", detail: "A draft has been started but not sent for approval.", variant: "warning", missing: true };
}
