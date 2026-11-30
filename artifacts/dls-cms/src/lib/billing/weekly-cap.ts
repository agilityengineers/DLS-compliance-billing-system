// lib/billing/weekly-cap.ts — which weekly authorization governs a visit.
//
// A client's services are records with a start and an end (the Services &
// authorizations tab). When the plan is revised in the middle of the year —
// SCC drops from ten hours to six in August, job development joins — a new
// record is added rather than the old figure overwritten, so the cap that
// applies depends on the date of service. This picks it.
//
// Pure, so it can be tested without the data layer.

export interface ServiceLineForCap {
  clientId: string;
  service: string;
  status: string;
  /** YYYY-MM-DD, inclusive. */
  startDate: string;
  endDate: string;
  weeklyCapUnits: number | null;
  unitBasis: string;
}

/**
 * The weekly cap, in 15-minute units, for one client's service on one date —
 * or null when no service record says, in which case the caller falls back to
 * the weekly figure on the client record.
 *
 * Only an ACTIVE record that covers the date and carries a weekly amount in
 * hours or units counts. When two overlap, the one that started most
 * recently governs: it is the revision. A weekly amount of zero is read as
 * "none given", the way a zero on the client record always has been, so a
 * stray 0 never blocks every claim for the service.
 */
export function weeklyCapUnitsFromServices(
  lines: readonly ServiceLineForCap[],
  clientId: string,
  service: string,
  date: string
): number | null {
  let governing: ServiceLineForCap | null = null;
  for (const line of lines) {
    if (line.clientId !== clientId || line.service !== service || line.status !== "active") continue;
    if (line.weeklyCapUnits === null || line.weeklyCapUnits <= 0 || (line.unitBasis !== "unit" && line.unitBasis !== "hour")) continue;
    if (date < line.startDate || date > line.endDate) continue;
    if (!governing || line.startDate > governing.startDate) governing = line;
  }
  if (!governing || governing.weeklyCapUnits === null) return null;
  return Math.round(governing.unitBasis === "hour" ? governing.weeklyCapUnits * 4 : governing.weeklyCapUnits);
}
