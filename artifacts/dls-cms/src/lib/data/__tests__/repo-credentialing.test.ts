// lib/data/__tests__/repo-credentialing.test.ts — which registry the web app
// reads and writes.
//
// The web build always carries the synthetic dataset, so "demo mode" says
// nothing about where the requirements registry lives. Sign-in does: with real
// accounts the registry is the API's persisted copy (what the next Admin sees
// and what the reminder job reads); only the password-free design-review build
// keeps it in the in-memory store.
//
// The API here is a few lines of fake `fetch` standing in for
// artifacts/api-server/src/routes/credentialing.ts, so the real generated
// client and its error handling run. Every other /api path is unreachable, as
// it is for the rest of the web suites.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_REQUIREMENTS, evaluateAndSummarize, type Requirement } from "@workspace/credentialing";
import { agencyTodayIso } from "@workspace/time";
import { getDemoStore } from "@/lib/data/demo/store";
import { listUsers } from "@/lib/data/repo-core";
import { listReliasCompletions, listReliasCourses } from "@/lib/data/repo-business";
import { evaluateUnbilledNotes } from "@/lib/billing/readiness";
import {
  listRequirements, listStaffCredentials, RegistryUnavailableError, updateRequirement
} from "../repo-credentialing";

const CTX = { performedBy: null, impersonating: null };

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

/** The persisted registry, and the two routes in front of it. */
function fakeRegistryApi(respond?: (method: string, path: string) => Response | undefined) {
  const rows: Requirement[] = DEFAULT_REQUIREMENTS.map((r) => ({ ...r }));
  const calls: { method: string; path: string }[] = [];
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    if (!path.startsWith("/api/requirements")) throw new TypeError("fetch failed");
    calls.push({ method, path });
    const forced = respond?.(method, path);
    if (forced) return forced;
    if (method === "GET") return json(200, rows);
    const row = rows.find((r) => r.id === decodeURIComponent(path.split("/").pop() ?? ""));
    if (!row) return json(404, { error: "No such requirement." });
    Object.assign(row, JSON.parse(String(init?.body)));
    if (!row.required) row.gating = false;
    return json(200, row);
  });
  vi.stubGlobal("fetch", fetch);
  return { rows, calls };
}

function demoRow(id: string): Requirement {
  return getDemoStore().data.requirements.find((r) => r.id === id)!;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("real sign-in — the registry is the API's", () => {
  beforeEach(() => {
    vi.stubEnv("NEXT_PUBLIC_AUTH_MODE", "api");
  });

  it("reads the persisted registry, not the demo store's copy", async () => {
    const api = fakeRegistryApi();
    // Another Admin turned HIPAA off earlier; the demo store never heard.
    Object.assign(api.rows.find((r) => r.id === "hipaa")!, { required: false, gating: false });

    const hipaa = (await listRequirements()).find((r) => r.id === "hipaa")!;
    expect(hipaa.required).toBe(false);
    expect(demoRow("hipaa").required).toBe(true);
  });

  it("writes a toggle to the API, where a reload and a second Admin find it", async () => {
    const api = fakeRegistryApi();
    const before = { ...demoRow("cpr_first_aid") };

    expect(await updateRequirement("cpr_first_aid", { required: false }, CTX)).toEqual({ ok: true });
    expect(api.calls).toContainEqual({ method: "PATCH", path: "/api/requirements/cpr_first_aid" });

    // A fresh read is all a reload or another Admin's session is.
    const cpr = (await listRequirements()).find((r) => r.id === "cpr_first_aid")!;
    expect(cpr).toMatchObject({ required: false, gating: false });
    // Nothing was written to the copy that resets on restart.
    expect(demoRow("cpr_first_aid")).toEqual(before);
    expect(getDemoStore().data.auditTrail.filter((a) => a.table_name === "requirements")).toEqual([]);
  });

  it("records a sign-off through the API", async () => {
    const api = fakeRegistryApi();
    const res = await updateRequirement(
      "caps_check",
      { verificationStatus: "confirmed", verifiedOn: "2026-11-30", verifiedBy: "K. Sandoval", verificationNote: "Read the statute." },
      CTX
    );
    expect(res).toEqual({ ok: true });
    expect(api.rows.find((r) => r.id === "caps_check")).toMatchObject({
      verificationStatus: "confirmed", verifiedBy: "K. Sandoval", verifiedOn: "2026-11-30"
    });
  });

  describe("no silent fallback when the registry cannot be read", () => {
    const failures: [string, () => void][] = [
      ["the server is unreachable", () => vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("fetch failed"); }))],
      ["the server errors", () => void fakeRegistryApi(() => json(500, { error: { code: "SERVER_ERROR", message: "Something went wrong on our side." } }))],
      ["the session has ended", () => void fakeRegistryApi(() => json(401, { error: { code: "UNAUTHENTICATED", message: "Sign in to continue." } }))],
      ["the answer is not a registry", () => void fakeRegistryApi(() => new Response("<!doctype html>", { status: 200, headers: { "content-type": "text/html" } }))]
    ];

    it.each(failures)("throws when %s", async (_name, arrange) => {
      arrange();
      await expect(listRequirements()).rejects.toBeInstanceOf(RegistryUnavailableError);
    });

    it("says why, in the server's words", async () => {
      fakeRegistryApi(() => json(401, { error: { code: "UNAUTHENTICATED", message: "Sign in to continue." } }));
      await expect(listRequirements()).rejects.toThrow(/could not be loaded\. Sign in to continue\./);
    });

    it("stops claim readiness rather than evaluating against shipped defaults", async () => {
      fakeRegistryApi(() => json(500, { error: { code: "SERVER_ERROR", message: "Something went wrong on our side." } }));
      await expect(evaluateUnbilledNotes()).rejects.toBeInstanceOf(RegistryUnavailableError);
    });
  });

  describe("a write the API refuses", () => {
    it("reports the registry route's own message", async () => {
      fakeRegistryApi((method) => (method === "PATCH" ? json(404, { error: "No such requirement." }) : undefined));
      expect(await updateRequirement("nope", { required: false }, CTX)).toEqual({ ok: false, error: "No such requirement." });
    });

    it("reports the role gate's message", async () => {
      fakeRegistryApi((method) =>
        method === "PATCH" ? json(403, { error: { code: "FORBIDDEN", message: "You do not have access to that." } }) : undefined
      );
      expect(await updateRequirement("hipaa", { required: false }, CTX)).toEqual({
        ok: false, error: "You do not have access to that."
      });
    });

    it("says nothing changed when the server cannot be reached", async () => {
      vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("fetch failed"); }));
      const res = await updateRequirement("hipaa", { required: false }, CTX);
      expect(res.ok).toBe(false);
      expect(res.error).toMatch(/was not changed/);
      expect(demoRow("hipaa").required).toBe(true);
    });

    it("still refuses a sign-off with nobody behind it before asking the API", async () => {
      const api = fakeRegistryApi();
      const res = await updateRequirement("tb_screening", { verificationStatus: "confirmed" }, CTX);
      expect(res.ok).toBe(false);
      expect(api.calls).toEqual([]);
    });
  });

  // The practice staff live in the demo store but are held to the agency's
  // real rules, so a requirement the agency turns off must leave their rows
  // standing: still listed, no longer counted, no longer blocking.
  describe("practice staff against a registry the agency has edited", () => {
    async function roster() {
      const [requirements, credentials, users, courses, completions] = await Promise.all([
        listRequirements(), listStaffCredentials(), listUsers(), listReliasCourses(), listReliasCompletions()
      ]);
      const today = agencyTodayIso();
      return new Map(
        users.map((staff) => [staff.full_name, evaluateAndSummarize({ requirements, staff, credentials, courses, completions, today })])
      );
    }

    it("blocks the same two practice staff as the shipped rules while nothing is edited", async () => {
      fakeRegistryApi();
      const blocked = [...(await roster())].filter(([, r]) => r.summary.claimBlockers.length > 0).map(([name]) => name);
      expect(blocked.sort()).toEqual(["Celine Torres", "Lesley Martinez"]);
    });

    it("keeps every row when a requirement is turned off, and stops it gating", async () => {
      fakeRegistryApi();
      const before = await roster();
      expect((await updateRequirement("professional_license", { required: false }, CTX)).ok).toBe(true);
      const after = await roster();

      expect([...after.keys()]).toEqual([...before.keys()]);
      for (const [name, { states, summary }] of after) {
        const was = before.get(name)!;
        // The checklist is the same length: the item is still shown as optional.
        expect(states.map((s) => s.requirement.id)).toEqual(was.states.map((s) => s.requirement.id));
        const license = states.find((s) => s.requirement.id === "professional_license");
        if (!license) continue;
        expect(license.blocksClaims).toBe(false);
        expect(summary.total).toBe(was.summary.total - 1);
        expect(summary.outstanding.map((s) => s.requirement.id)).not.toContain("professional_license");
      }

      // Martinez's only blocker was the lapsed licence; Torres's lapsed CPR is untouched.
      expect(after.get("Lesley Martinez")!.summary.claimBlockers).toEqual([]);
      expect(after.get("Celine Torres")!.summary.claimBlockers).toHaveLength(1);
    });

    it("carries the edit through to claim readiness", async () => {
      fakeRegistryApi();
      const blockersNaming = async (name: string) =>
        (await evaluateUnbilledNotes()).flatMap((r) => r.blockers.filter((b) => b.startsWith(`${name} — `)));

      expect((await blockersNaming("Lesley Martinez")).length).toBeGreaterThan(0);
      await updateRequirement("professional_license", { required: false }, CTX);
      expect(await blockersNaming("Lesley Martinez")).toEqual([]);
    });

    it("ignores practice evidence for a requirement the registry does not hold", async () => {
      const api = fakeRegistryApi();
      api.rows.splice(api.rows.findIndex((r) => r.id === "background_check"), 1);
      const after = await roster();
      for (const { states } of after.values()) {
        expect(states.map((s) => s.requirement.id)).not.toContain("background_check");
      }
    });
  });
});

describe("demo sign-in — the registry stays in the in-memory store", () => {
  beforeEach(() => {
    vi.stubEnv("NEXT_PUBLIC_AUTH_MODE", "demo");
  });

  it("reads and writes the store without calling the API", async () => {
    const fetch = vi.fn(async () => { throw new TypeError("fetch failed"); });
    vi.stubGlobal("fetch", fetch);
    const original = { ...demoRow("hipaa") };
    try {
      expect(await updateRequirement("hipaa", { required: false }, CTX)).toEqual({ ok: true });
      const hipaa = (await listRequirements()).find((r) => r.id === "hipaa")!;
      expect(hipaa).toMatchObject({ required: false, gating: false });
      expect(getDemoStore().data.auditTrail.some((a) => a.table_name === "requirements" && a.record_id === "hipaa")).toBe(true);
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      Object.assign(demoRow("hipaa"), original);
    }
  });
});
