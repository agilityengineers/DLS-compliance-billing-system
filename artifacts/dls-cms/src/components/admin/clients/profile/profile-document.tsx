// components/admin/clients/profile/profile-document.tsx — the person-centered
// profile as it reads: the client's photo and name, the five sections in their
// own voice, a section for each service the agency provides them, and — when
// the family wants it — the team listing.
//
// One component for every place the profile is shown: the preview on the
// client's record, the page the client or guardian reviews, and the printed
// copy for the file (the `pcp-print` class is what the print stylesheet keeps).
import {
  PROFILE_SECTION_KEYS,
  PROFILE_SECTION_TITLES,
  PROFILE_SERVICE_FIELDS,
  PROFILE_SERVICE_FIELD_TITLES,
  type ProfileContent,
  type ProfileTeamMember,
} from "@/lib/api/admin";

function Statements({ items, empty }: { items: string[]; empty?: string }) {
  if (items.length === 0) return <p className="text-sm italic text-muted-foreground">{empty ?? "Nothing written yet."}</p>;
  return (
    <ul className="space-y-1.5 text-sm leading-relaxed">
      {items.map((item, i) => (
        <li key={i} className="flex gap-2">
          <span aria-hidden="true" className="mt-[0.55em] h-1.5 w-1.5 shrink-0 rounded-full bg-plum-accent" />
          <span>{item}</span>
        </li>
      ))}
    </ul>
  );
}

export function ProfileDocument({
  clientName,
  agencyName,
  photoSrc,
  content,
  team,
  footer,
}: {
  clientName: string;
  agencyName?: string;
  /** The face-sheet photo; ignored when the profile is set not to show it. */
  photoSrc?: string | null;
  content: ProfileContent;
  team: ProfileTeamMember[];
  /** A line under the document: who approved it and when, or that it is a draft. */
  footer?: React.ReactNode;
}) {
  const initials = clientName.split(/\s+/).filter(Boolean).map((p) => p.charAt(0)).slice(0, 2).join("").toUpperCase() || "?";
  const showPhoto = content.includePhoto;
  const services = content.services.filter((s) => s.service.trim() || PROFILE_SERVICE_FIELDS.some((f) => s[f].length > 0));

  return (
    <article className="pcp-print overflow-hidden rounded-card border border-border bg-card text-foreground">
      <header className="flex flex-wrap items-center gap-5 bg-plum-soft px-6 py-5">
        {showPhoto && (
          <div className="flex h-24 w-24 shrink-0 items-center justify-center overflow-hidden rounded-full border-4 border-card bg-card shadow-sm">
            {photoSrc ? (
              <img src={photoSrc} alt={`${clientName}`} className="h-full w-full object-cover" />
            ) : (
              <span aria-hidden="true" className="font-serif text-2xl font-semibold text-plum">{initials}</span>
            )}
          </div>
        )}
        <div className="min-w-0">
          <p className="label-caps text-plum-accent">Person-centered profile</p>
          <h2 className="font-serif text-3xl font-semibold text-plum">{clientName}</h2>
          {agencyName && <p className="text-sm text-muted-foreground">With {agencyName}</p>}
        </div>
      </header>

      <div className="grid gap-x-8 gap-y-6 px-6 py-6 sm:grid-cols-2">
        {PROFILE_SECTION_KEYS.map((key) => (
          <section key={key} className={key === "hopesDreams" ? "sm:col-span-2" : undefined}>
            <h3 className="label-caps mb-2 text-plum">{PROFILE_SECTION_TITLES[key]}</h3>
            <Statements items={content.sections[key]} />
          </section>
        ))}
      </div>

      {services.map((service, i) => (
        <section key={i} className="border-t border-border px-6 py-6">
          <h3 className="font-serif text-xl font-semibold text-plum">{service.service || "Service"}</h3>
          <p className="mb-4 text-sm text-muted-foreground">What matters for this service{agencyName ? ` with ${agencyName.replace(/\.$/, "")}` : ""}.</p>
          <div className="grid gap-x-8 gap-y-5 sm:grid-cols-2">
            {PROFILE_SERVICE_FIELDS.map((field) => (
              <div key={field}>
                <h4 className="label-caps mb-2 text-plum">{PROFILE_SERVICE_FIELD_TITLES[field]}</h4>
                <Statements items={service[field]} />
              </div>
            ))}
          </div>
        </section>
      ))}

      {content.includeTeam && (
        <section className="border-t border-border px-6 py-6">
          <h3 className="label-caps mb-3 text-plum">My team</h3>
          {team.length === 0 ? (
            <p className="text-sm italic text-muted-foreground">No team members are on file yet.</p>
          ) : (
            <ul className="grid gap-3 text-sm sm:grid-cols-2">
              {team.map((m, i) => (
                <li key={i} className="rounded-md border border-border px-3 py-2">
                  <div className="font-medium">{m.name}</div>
                  <div className="text-muted-foreground">{[m.organization, m.serviceType ?? m.role].filter(Boolean).join(" · ")}</div>
                  <div className="text-muted-foreground">{[m.phone, m.email].filter(Boolean).join(" · ")}</div>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}

      {footer && <footer className="border-t border-border bg-muted/30 px-6 py-3 text-xs text-muted-foreground">{footer}</footer>}
    </article>
  );
}
