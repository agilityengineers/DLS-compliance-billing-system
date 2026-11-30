// components/admin/services-to-schedule.tsx — the scheduler's list of
// services that still need a place on the schedule.
//
// A service is added to a client at intake or in the middle of the plan year
// (the Services & authorizations tab). From that moment it sits here, under
// "Starting soon" until its start date and "Started — not yet scheduled"
// after it, until someone marks it scheduled. Nothing drops off on its own:
// a service that was never scheduled stays visible however old it gets,
// until it ends or the client leaves the roster.
"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { AUTHORIZATION_SERVICE_LABELS, AUTHORIZATION_UNIT_BASIS_LABELS, clientsApi, type ClientServiceLine } from "@/lib/api/admin";
import { errorMessage } from "@/lib/api/client";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { daysUntil } from "@/components/admin/clients/format";
import { formatIsoDate } from "@/components/admin/clients/client-contacts-tab";

/** The services still waiting for the scheduler, soonest start first. */
export function servicesToSchedule(lines: readonly ClientServiceLine[], today: string): ClientServiceLine[] {
  return lines
    .filter(
      (l) =>
        l.scheduledAt === null &&
        l.status !== "void" &&
        l.endDate >= today &&
        (l.clientStatus === "Active" || l.clientStatus === "Interim")
    )
    .sort((a, b) => a.startDate.localeCompare(b.startDate) || a.clientName.localeCompare(b.clientName));
}

function when(startDate: string, today: string): string {
  const days = daysUntil(startDate, today) ?? 0;
  if (days === 0) return "starts today";
  if (days === 1) return "starts tomorrow";
  if (days > 1) return `starts in ${days} days`;
  return days === -1 ? "started yesterday" : `started ${-days} days ago`;
}

export function ServicesToSchedule({ today }: { today: string }) {
  const [lines, setLines] = useState<ClientServiceLine[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    clientsApi.authorizations
      .listAll()
      .then((r) => {
        if (!cancelled) setLines(r.authorizations);
      })
      .catch((e) => {
        if (!cancelled) setError(errorMessage(e));
      });
    return () => {
      cancelled = true;
    };
  }, []);

  if (error && !lines) return <p className="text-sm text-destructive" role="alert">Could not load the services to schedule: {error}</p>;
  if (!lines) return null;

  const pending = servicesToSchedule(lines, today);
  const soon = pending.filter((l) => l.startDate > today);
  const started = pending.filter((l) => l.startDate <= today);

  async function markScheduled(line: ClientServiceLine) {
    setBusy(line.id);
    setError(null);
    try {
      const res = await clientsApi.authorizations.setScheduled(line.clientId, line.id, true);
      setLines((list) => (list ?? []).map((l) => (l.id === line.id ? { ...l, scheduledAt: res.authorization.scheduledAt } : l)));
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(null);
    }
  }

  const group = (title: string, items: ClientServiceLine[], variant: "warning" | "destructive") =>
    items.length > 0 && (
      <div className="space-y-1.5">
        <h3 className="flex items-center gap-2 text-sm font-medium">
          {title} <Badge variant={variant}>{items.length}</Badge>
        </h3>
        <ul className="divide-y divide-border rounded-md border border-border text-sm">
          {items.map((l) => {
            const basis = AUTHORIZATION_UNIT_BASIS_LABELS[l.unitBasis].toLowerCase();
            return (
              <li key={l.id} className="flex flex-wrap items-center justify-between gap-3 px-3 py-2">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <Link href={`/admin/clients/${l.clientId}`} className="font-medium text-plum hover:underline">{l.clientName}</Link>
                    <span>{AUTHORIZATION_SERVICE_LABELS[l.service]}</span>
                    {l.clientSampleKey && <Badge variant="warning">Practice</Badge>}
                    {l.status === "pending" && <Badge variant="muted">Authorization pending</Badge>}
                  </div>
                  <div className="flex flex-wrap gap-x-4 text-muted-foreground">
                    <span>{formatIsoDate(l.startDate)} — {when(l.startDate, today)}</span>
                    {l.weeklyCapUnits !== null ? <span>{l.weeklyCapUnits} {basis} a week</span> : <span>{l.approvedUnits} {basis} approved</span>}
                  </div>
                </div>
                <Button size="sm" variant="outline" disabled={busy !== null} onClick={() => void markScheduled(l)}>
                  {busy === l.id ? "Saving…" : "Mark scheduled"}
                </Button>
              </li>
            );
          })}
        </ul>
      </div>
    );

  return (
    <section className="space-y-3 rounded-card border border-border bg-card p-4" aria-labelledby="services-to-schedule-heading">
      <div>
        <h2 id="services-to-schedule-heading" className="font-medium">Services to schedule</h2>
        <p className="text-sm text-muted-foreground">
          Services added to a client that are not on the schedule yet. Mark one scheduled once its visits are on the board.
        </p>
      </div>
      {error && <p className="text-sm text-destructive" role="alert">{error}</p>}
      {pending.length === 0 ? (
        <p className="text-sm text-muted-foreground">Nothing is waiting: every service on file has been scheduled.</p>
      ) : (
        <>
          {group("Started — not yet scheduled", started, "destructive")}
          {group("Starting soon", soon, "warning")}
        </>
      )}
    </section>
  );
}
