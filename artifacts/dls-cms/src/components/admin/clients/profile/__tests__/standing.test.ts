// Where a client's person-centered profile stands. The roster's "missing
// profile" flag and the Profile tab's banner both read this, so the cases
// that decide whether a file is complete are pinned here.
import { describe, expect, it } from "vitest";
import type { ProfileVersionBrief } from "@/lib/api/admin";
import { profileStanding } from "../standing";

const TODAY = "2026-11-30";
const version = (over: Partial<ProfileVersionBrief>): ProfileVersionBrief => ({
  id: "v",
  versionNumber: 1,
  status: "draft",
  sentAt: null,
  sentToName: null,
  respondedAt: null,
  reviewDueOn: null,
  ...over,
});
const approved = (reviewDueOn: string) => version({ status: "approved", respondedAt: "2025-12-01T10:00:00Z", reviewDueOn });

describe("profileStanding", () => {
  it("flags a client with nothing on file", () => {
    expect(profileStanding(null, null, TODAY)).toMatchObject({ kind: "none", label: "No profile", missing: true });
  });

  it("calls a draft that was never approved missing, and says so", () => {
    expect(profileStanding(version({}), null, TODAY)).toMatchObject({ kind: "draft", missing: true });
  });

  it("shows who a sent profile is waiting on and for how long; the file is still incomplete", () => {
    const sent = version({ status: "sent", sentAt: "2026-11-27T15:00:00Z", sentToName: "Dana Guarded" });
    const standing = profileStanding(sent, null, TODAY);
    expect(standing).toMatchObject({ kind: "awaiting", missing: true });
    expect(standing.detail).toBe("Sent to Dana Guarded 3 days ago; waiting for their answer.");
  });

  it("asks for a revision when changes were requested", () => {
    const answered = version({ status: "changes_requested", respondedAt: "2026-11-29T09:00:00Z" });
    expect(profileStanding(answered, null, TODAY)).toMatchObject({ kind: "changes", missing: true });
  });

  it("is current while the yearly approval holds, due soon inside thirty days, and overdue after", () => {
    expect(profileStanding(approved("2027-06-01"), approved("2027-06-01"), TODAY)).toMatchObject({ kind: "current", missing: false, variant: "success" });
    expect(profileStanding(approved("2026-12-20"), approved("2026-12-20"), TODAY)).toMatchObject({ kind: "due_soon", missing: false });
    expect(profileStanding(approved("2026-11-30"), approved("2026-11-30"), TODAY)).toMatchObject({ kind: "due_soon", missing: false });
    expect(profileStanding(approved("2026-11-29"), approved("2026-11-29"), TODAY)).toMatchObject({ kind: "overdue", missing: true });
  });

  it("keeps the file complete while next year's version is drafted or out for review under a current approval", () => {
    const current = approved("2026-12-20");
    expect(profileStanding(version({ versionNumber: 2 }), current, TODAY)).toMatchObject({ kind: "due_soon", missing: false });
    const sent = version({ versionNumber: 2, status: "sent", sentAt: "2026-11-30T09:00:00Z", sentToName: "Ivy" });
    expect(profileStanding(sent, current, TODAY)).toMatchObject({ kind: "awaiting", missing: false });
  });

  it("does not count a lapsed approval while a new draft sits unsent", () => {
    expect(profileStanding(version({ versionNumber: 2 }), approved("2026-10-01"), TODAY)).toMatchObject({ kind: "draft", missing: true });
  });
});
