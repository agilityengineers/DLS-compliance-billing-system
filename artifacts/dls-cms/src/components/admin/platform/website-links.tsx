// components/admin/platform/website-links.tsx — website buttons the console can re-point.
//
// Each button is written into the website's HTML with a default label and
// destination (WEBSITE_LINKS in @workspace/features). Saving here overrides
// both; "Use default" removes the override. The website picks a change up the
// next time a page loads, and keeps the default whenever the portal cannot be
// reached.
"use client";

import { useEffect, useState } from "react";
import { ExternalLink } from "lucide-react";
import { websiteApi, type WebsiteLinkRow } from "@/lib/api/admin";
import { errorMessage } from "@/lib/api/client";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

const LABEL_MAX = 40;

/** Where the saved destination leads from the portal, which serves the website at "/". */
const previewHref = (href: string) => (/^(https:|tel:|\/)/i.test(href) ? href : `/${href}`);

export function LinksSection({ links, onChanged }: { links: WebsiteLinkRow[]; onChanged: () => Promise<void> }) {
  const [notice, setNotice] = useState<string | null>(null);

  return (
    <section className="space-y-3" aria-labelledby="links-title">
      <div>
        <h2 id="links-title" className="text-lg font-semibold">Buttons and links</h2>
        <p className="text-sm text-muted-foreground">
          Change what a website button says and where it goes. A destination can be a page of the website (<code>contact.html</code>, or{" "}
          <code>contact.html#referrals</code> for a section), an outside address starting with <code>https://</code>, or a phone number written as{" "}
          <code>tel:+19708932145</code>. A change shows on the website within a couple of minutes.
        </p>
      </div>
      {notice && <p className="text-sm text-muted-foreground" role="status">{notice}</p>}
      <div className="space-y-3">
        {links.map((link) => (
          <LinkForm
            key={link.key}
            link={link}
            onDone={async (message) => {
              setNotice(message);
              await onChanged();
            }}
          />
        ))}
      </div>
    </section>
  );
}

function LinkForm({ link, onDone }: { link: WebsiteLinkRow; onDone: (message: string) => Promise<void> }) {
  const [label, setLabel] = useState(link.label);
  const [href, setHref] = useState(link.href);
  const [pending, setPending] = useState<"save" | "reset" | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Show what was actually saved (the server tidies an address) once the list reloads.
  useEffect(() => {
    setLabel(link.label);
    setHref(link.href);
  }, [link.label, link.href]);

  const changed = label.trim() !== link.label || href.trim() !== link.href;

  async function run(kind: "save" | "reset", fn: () => Promise<string>) {
    setPending(kind);
    setError(null);
    try {
      await onDone(await fn());
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setPending(null);
    }
  }

  return (
    <form
      className="space-y-3 rounded-card border border-border bg-card p-4"
      onSubmit={(e) => {
        e.preventDefault();
        void run("save", async () => {
          await websiteApi.saveLink(link.key, { label, href });
          return `Saved ${link.name}.`;
        });
      }}
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <div className="font-medium">{link.name}</div>
          <div className="text-xs text-muted-foreground">{link.where}</div>
        </div>
        {link.isDefault ? <Badge variant="muted">Default</Badge> : <Badge variant="success">Changed</Badge>}
      </div>
      <div className="grid gap-3 md:grid-cols-[1fr_2fr]">
        <div className="space-y-1.5">
          <Label htmlFor={`link-label-${link.key}`}>Button label</Label>
          <Input id={`link-label-${link.key}`} value={label} maxLength={LABEL_MAX} onChange={(e) => setLabel(e.target.value)} required />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor={`link-href-${link.key}`}>Goes to</Label>
          <Input
            id={`link-href-${link.key}`}
            value={href}
            maxLength={500}
            spellCheck={false}
            autoCapitalize="none"
            placeholder={link.defaultHref}
            onChange={(e) => setHref(e.target.value)}
            required
          />
        </div>
      </div>
      {error && <p className="text-sm text-destructive" role="alert">{error}</p>}
      <div className="flex flex-wrap items-center gap-2">
        <Button type="submit" size="sm" disabled={!changed || pending !== null}>
          {pending === "save" ? "Saving…" : "Save"}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={link.isDefault || pending !== null}
          title={`Go back to "${link.defaultLabel}" pointing at ${link.defaultHref}.`}
          onClick={() =>
            void run("reset", async () => {
              await websiteApi.resetLink(link.key);
              return `${link.name} is back to its default.`;
            })
          }
        >
          {pending === "reset" ? "Resetting…" : "Use default"}
        </Button>
        <a
          className="inline-flex items-center gap-1 text-sm text-muted-foreground underline-offset-2 hover:underline"
          href={previewHref(link.href)}
          target="_blank"
          rel="noopener noreferrer"
        >
          <ExternalLink className="h-3.5 w-3.5" /> Open where it goes now
        </a>
      </div>
    </form>
  );
}
