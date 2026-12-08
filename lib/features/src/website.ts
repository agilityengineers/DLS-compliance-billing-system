// The public website's pages, as the Super Admin chooses them when placing a
// news block. One list, read by the API (which refuses any other page) and by
// the console (which offers these as checkboxes). A new page on the website is
// added here as well as to `pages` in artifacts/dls-cms/marketing-site.ts.

export const WEBSITE_PAGES = [
  { page: "index.html", label: "Home" },
  { page: "about.html", label: "Mission & Approach" },
  { page: "services.html", label: "Services" },
  { page: "contact.html", label: "Contact" },
  { page: "news.html", label: "News & Insights" },
  { page: "privacy.html", label: "Privacy" },
  { page: "accessibility.html", label: "Accessibility" },
  { page: "tranquil-trails.html", label: "Tranquil Trails Massage Therapy" },
] as const;

export type WebsitePage = (typeof WEBSITE_PAGES)[number]["page"];

export function isWebsitePage(value: string): value is WebsitePage {
  return WEBSITE_PAGES.some((p) => p.page === value);
}

// Buttons on the website whose label and destination the Super Admin can
// change in the console (Platform console → Website → Buttons and links). A
// button is written into the page's HTML with its default label and address
// and a `data-site-link="<key>"` attribute; js/main.js swaps in whatever the
// console holds. The defaults here must match the HTML, because the HTML is
// what a visitor gets when the portal cannot be reached.
export const WEBSITE_LINKS = [
  {
    key: "tranquil-trails-home",
    name: "Tranquil Trails: Learn More",
    where: "Home page and Services page, in the Tranquil Trails block",
    defaultLabel: "Learn More",
    defaultHref: "tranquil-trails.html",
  },
  {
    key: "tranquil-trails-page",
    name: "Tranquil Trails: page button",
    where: "Tranquil Trails page, the first button under the introduction",
    defaultLabel: "Ask About Massage Therapy",
    defaultHref: "contact.html",
  },
] as const;

export type WebsiteLinkKey = (typeof WEBSITE_LINKS)[number]["key"];

export function isWebsiteLinkKey(value: string): value is WebsiteLinkKey {
  return WEBSITE_LINKS.some((l) => l.key === value);
}

export const WEBSITE_LINK_LABEL_MAX = 40;
const WEBSITE_LINK_HREF_MAX = 500;

/**
 * Where a website button may point, in the form the page will use:
 *   - a page of this website, with an optional "#section" ("contact.html",
 *     "/contact", "contact.html#referrals", "/" for the home page)
 *   - a secure outside address ("https://…"), without a username or password
 *   - a phone number ("tel:+19708932145")
 * Anything else — http, javascript:, data:, another scheme — is refused, so a
 * button can never run a script or send a visitor over an insecure connection.
 */
export function checkWebsiteLinkHref(raw: string): { href: string } | { problem: string } {
  const v = raw.trim();
  if (v === "") return { problem: "Enter where the button should go." };
  if (v.length > WEBSITE_LINK_HREF_MAX) return { problem: "That address is too long." };
  // No spaces, control characters, quotes or angle brackets anywhere in an address.
  for (const ch of v) {
    const code = ch.charCodeAt(0);
    if (code <= 0x20 || code === 0x7f || '<>"\'`\\'.includes(ch)) {
      return { problem: "That address contains a space or a character that is not allowed." };
    }
  }

  if (/^tel:/i.test(v)) {
    const digits = v.slice(4);
    if (!/^\+?[0-9]{7,15}$/.test(digits)) return { problem: "Write a phone number as tel:+19708932145 (digits only)." };
    return { href: `tel:${digits}` };
  }

  if (/^[a-z][a-z0-9+.-]*:/i.test(v)) {
    if (!/^https:\/\//i.test(v)) return { problem: "An outside address must start with https://." };
    const rest = v.slice("https://".length);
    const host = rest.split(/[/?#]/)[0] ?? "";
    if (host.includes("@")) return { problem: "The address must not contain a username or password." };
    if (!/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::[0-9]{1,5})?$/i.test(host) || !host.split(":")[0]!.includes(".")) {
      return { problem: "That does not look like a website address." };
    }
    return { href: `https://${rest}` };
  }

  // A page of this website.
  const hashAt = v.indexOf("#");
  const path = (hashAt === -1 ? v : v.slice(0, hashAt)).replace(/^\/+/, "");
  const anchor = hashAt === -1 ? "" : v.slice(hashAt + 1);
  if (anchor !== "" && !/^[A-Za-z][A-Za-z0-9_-]*$/.test(anchor)) {
    return { problem: "The part after # must be the name of a section on the page." };
  }
  if (path.includes("?")) return { problem: "A page of this website is written like contact.html or contact.html#referrals." };
  let page = path === "" ? "index.html" : path;
  if (!/\.html$/.test(page)) page = `${page}.html`;
  if (!isWebsitePage(page)) {
    return { problem: "That is not a page on this website. Use a page such as contact.html, or an address starting with https://." };
  }
  const suffix = anchor === "" ? "" : `#${anchor}`;
  return { href: page === "index.html" ? `/${suffix}` : `${page}${suffix}` };
}
