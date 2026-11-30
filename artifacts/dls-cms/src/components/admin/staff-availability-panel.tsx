// components/admin/staff-availability-panel.tsx — who can work when, on the
// Schedule page. Read-only here: availability is kept on each person's staff
// profile (Staff & credentials), and whoever schedules sees it without
// needing that screen.
"use client";

import { useEffect, useState } from "react";
import { staffApi, type StaffAvailabilityRow } from "@/lib/api/admin";
import { summarizeAvailability } from "@/components/admin/staff/availability-editor";

export function StaffAvailabilityPanel() {
  const [open, setOpen] = useState(false);
  const [rows, setRows] = useState<StaffAvailabilityRow[] | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!open || rows) return;
    let cancelled = false;
    staffApi
      .availability()
      .then((r) => {
        if (!cancelled) setRows(r.staff.filter((s) => s.role === "Field_Staff" || s.availability));
      })
      .catch(() => {
        if (!cancelled) setFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [open, rows]);

  return (
    <section className="rounded-card border border-border bg-card">
      <button
        type="button"
        className="flex w-full items-center justify-between gap-3 px-4 py-3 text-left font-medium hover:bg-muted/40"
        aria-expanded={open}
        aria-controls="staff-availability-panel"
        onClick={() => setOpen((o) => !o)}
      >
        Staff availability
        <span className="text-xs font-normal text-muted-foreground">{open ? "Hide" : "Show who can work when"}</span>
      </button>
      {open && (
        <div id="staff-availability-panel" className="px-4 pb-4">
          {failed && <p className="text-sm text-destructive" role="alert">Could not load availability.</p>}
          {!rows && !failed && <p className="text-sm text-muted-foreground">Loading…</p>}
          {rows && rows.length === 0 && <p className="text-sm text-muted-foreground">No staff accounts yet.</p>}
          {rows && rows.length > 0 && (
            <ul className="divide-y divide-border rounded-md border border-border text-sm">
              {rows.map((s) => {
                const summary = summarizeAvailability(s.availability);
                return (
                  <li key={s.id} className="px-3 py-2">
                    <div className="flex flex-wrap items-baseline gap-x-3">
                      <span className="font-medium">{s.fullName}</span>
                      {s.jobTitle && <span className="text-muted-foreground">{s.jobTitle}</span>}
                    </div>
                    <div className={summary ? undefined : "text-muted-foreground"}>{summary ?? "No availability entered yet."}</div>
                    {s.availability?.notes && <div className="text-muted-foreground">{s.availability.notes}</div>}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}
