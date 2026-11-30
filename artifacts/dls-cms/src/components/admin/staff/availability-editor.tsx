// components/admin/staff/availability-editor.tsx — the days and hours a
// person can work, one row per weekday, plus a note for what a grid cannot
// say. The scheduler reads the same thing on the Schedule page.
"use client";

import { WEEK_DAYS, WEEK_DAY_LABELS, type DayAvailability, type StaffAvailability, type WeekDay } from "@/lib/api/admin";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";

export const emptyAvailability = (): StaffAvailability => ({ days: {}, notes: "" });

const NO_DAY: DayAvailability = { available: false, start: "", end: "" };

/** "8:00 AM" from "08:00". */
export function formatClock(time: string): string {
  const [h, m] = time.split(":").map(Number);
  if (h === undefined || m === undefined || Number.isNaN(h) || Number.isNaN(m)) return time;
  const hour = h % 12 === 0 ? 12 : h % 12;
  return `${hour}:${String(m).padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`;
}

/** "Mon 8:00 AM–4:00 PM · Tue any time", or null when nothing has been entered. */
export function summarizeAvailability(a: StaffAvailability | null | undefined): string | null {
  if (!a) return null;
  const parts = WEEK_DAYS.filter((d) => a.days[d]?.available).map((d) => {
    const day = a.days[d]!;
    const label = WEEK_DAY_LABELS[d].slice(0, 3);
    return day.start && day.end ? `${label} ${formatClock(day.start)}–${formatClock(day.end)}` : `${label} any time`;
  });
  return parts.length > 0 ? parts.join(" · ") : null;
}

/** Why the grid cannot be saved as it stands, or null when it can. */
export function availabilityProblem(a: StaffAvailability): string | null {
  for (const d of WEEK_DAYS) {
    const day = a.days[d];
    if (!day?.available) continue;
    if (Boolean(day.start) !== Boolean(day.end)) return `${WEEK_DAY_LABELS[d]} needs both a start and an end time, or neither.`;
    if (day.start && day.end && day.end <= day.start) return `${WEEK_DAY_LABELS[d]} ends before it starts.`;
  }
  return null;
}

export function AvailabilityEditor({
  value,
  onChange,
  idPrefix = "availability",
}: {
  value: StaffAvailability;
  onChange: (value: StaffAvailability) => void;
  idPrefix?: string;
}) {
  const setDay = (day: WeekDay, patch: Partial<DayAvailability>) =>
    onChange({ ...value, days: { ...value.days, [day]: { ...(value.days[day] ?? NO_DAY), ...patch } } });

  return (
    <div className="space-y-3">
      <ul className="divide-y divide-border rounded-md border border-border">
        {WEEK_DAYS.map((d) => {
          const day = value.days[d] ?? NO_DAY;
          return (
            <li key={d} className="flex flex-wrap items-center gap-x-4 gap-y-2 px-3 py-2 text-sm">
              <label className="flex w-36 items-center gap-2 font-medium">
                <input
                  type="checkbox"
                  className="h-4 w-4 accent-[#5F7161]"
                  checked={day.available}
                  onChange={(e) => setDay(d, { available: e.target.checked })}
                />
                {WEEK_DAY_LABELS[d]}
              </label>
              {day.available ? (
                <span className="flex flex-wrap items-center gap-2">
                  <Label htmlFor={`${idPrefix}-${d}-start`} className="sr-only">{WEEK_DAY_LABELS[d]} from</Label>
                  <Input id={`${idPrefix}-${d}-start`} type="time" className="w-32" value={day.start} onChange={(e) => setDay(d, { start: e.target.value })} />
                  <span className="text-muted-foreground">to</span>
                  <Label htmlFor={`${idPrefix}-${d}-end`} className="sr-only">{WEEK_DAY_LABELS[d]} until</Label>
                  <Input id={`${idPrefix}-${d}-end`} type="time" className="w-32" value={day.end} onChange={(e) => setDay(d, { end: e.target.value })} />
                  {!day.start && !day.end && <span className="text-xs text-muted-foreground">Leave the times empty for “any time”.</span>}
                </span>
              ) : (
                <span className="text-muted-foreground">Not available</span>
              )}
            </li>
          );
        })}
      </ul>
      <div className="space-y-1.5">
        <Label htmlFor={`${idPrefix}-notes`}>Anything else about their availability</Label>
        <Textarea
          id={`${idPrefix}-notes`}
          rows={2}
          maxLength={1000}
          value={value.notes}
          onChange={(e) => onChange({ ...value, notes: e.target.value })}
          placeholder="No Sundays in summer, can flex on Tuesdays…"
        />
      </div>
    </div>
  );
}
