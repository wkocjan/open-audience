// Finds a website's social accounts and icon in its HTML. Pure: no fetch, no
// DOM, so it runs in tests and in the Worker alike. Relative imports keep it
// runnable from a plain node script.

import { parseHandle } from "../lib/handles";
import { PLATFORMS, isLinkedinPerson, type Platform } from "../lib/platforms";

export interface Discovered {
  handles: Partial<Record<Platform, string>>;
  iconUrl: string | null;
}

const TAG = /<(a|link|meta|base)\b([^>]*)>/gi;
const ATTRIBUTE = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
const JSON_LD =
  /<script\b[^>]*type\s*=\s*["']?application\/ld\+json["']?[^>]*>([\s\S]*?)<\/script>/gi;

function decode(value: string): string {
  return value
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) =>
      String.fromCodePoint(parseInt(hex, 16)),
    )
    .replace(/&#(\d+);/g, (_, dec: string) => String.fromCodePoint(Number(dec)))
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function attributes(source: string): Record<string, string> {
  const found: Record<string, string> = {};
  for (const [, name, double, single, bare] of source.matchAll(ATTRIBUTE)) {
    const key = name!.toLowerCase();
    if (!(key in found)) found[key] = decode(double ?? single ?? bare ?? "");
  }
  return found;
}

/** An absolute http(s) URL, or null. */
function resolve(href: string, base: URL): URL | null {
  try {
    const url = new URL(href.trim(), base);
    return url.protocol === "https:" || url.protocol === "http:" ? url : null;
  } catch {
    return null;
  }
}

/** The account a link points at, or null for posts, share buttons and pages of the platform itself. */
const accountOf = (url: URL) => parseHandle(url.href, "x");

/**
 * A person's LinkedIn is the site's own only where it says so, with
 * rel="me": other links and metadata also name authors and customers.
 */
const isPerson = (account: { platform: Platform; handle: string }) =>
  account.platform === "linkedin" && isLinkedinPerson(account.handle);

function sameAsValues(node: unknown, into: string[]): void {
  if (Array.isArray(node)) {
    for (const item of node) sameAsValues(item, into);
    return;
  }
  if (!node || typeof node !== "object") return;
  for (const [key, value] of Object.entries(node)) {
    if (key === "sameAs") {
      for (const item of Array.isArray(value) ? value : [value]) {
        if (typeof item === "string") into.push(item);
      }
    } else {
      sameAsValues(value, into);
    }
  }
}

/** The biggest of the icons by their `sizes`, the first one on a tie. */
function largest(icons: { url: URL; size: number }[]): URL | null {
  return (
    icons.reduce<{ url: URL; size: number } | null>(
      (best, icon) => (!best || icon.size > best.size ? icon : best),
      null,
    )?.url ?? null
  );
}

/**
 * One handle per platform from the page's links, JSON-LD `sameAs` and
 * `twitter:site`: a `sameAs` account wins, then the one linked most often,
 * then the first. A LinkedIn company page wins over a person. The icon: apple-touch-icon, then `icon` links, then
 * /favicon.ico, each absolute.
 */
export function parseSocials(html: string, pageUrl: string): Discovered {
  let base = new URL(pageUrl);
  const linked: { platform: Platform; handle: string }[] = [];
  const sameAs: { platform: Platform; handle: string }[] = [];
  const touchIcons: { url: URL; size: number }[] = [];
  const icons: { url: URL; size: number }[] = [];

  for (const [, tagName, source] of html.matchAll(TAG)) {
    const tag = tagName!.toLowerCase();
    const attrs = attributes(source!);
    if (tag === "base" && attrs.href) {
      base = resolve(attrs.href, base) ?? base;
    } else if (tag === "a" && attrs.href) {
      const url = resolve(attrs.href, base);
      const account = url && accountOf(url);
      const isMe = /(^|\s)me(\s|$)/i.test(attrs.rel ?? "");
      if (account && (isMe || !isPerson(account))) linked.push(account);
    } else if (tag === "link" && attrs.href && attrs.rel) {
      const rel = attrs.rel.toLowerCase().split(/\s+/);
      const url = resolve(attrs.href, base);
      if (!url) continue;
      const size = Number(/(\d+)x\d+/i.exec(attrs.sizes ?? "")?.[1] ?? 0);
      if (rel.some((token) => token.startsWith("apple-touch-icon")))
        touchIcons.push({ url, size });
      else if (rel.includes("icon")) icons.push({ url, size });
      else if (rel.includes("me")) {
        const account = accountOf(url);
        if (account) linked.push(account);
      }
    } else if (tag === "meta" && attrs.content) {
      const key = (attrs.name ?? attrs.property ?? "").toLowerCase();
      if (key === "twitter:site") {
        const account = parseHandle(attrs.content, "x");
        if (account) linked.push(account);
      } else if (
        /^https?:\/\//i.test(attrs.content.trim()) &&
        key !== "og:url"
      ) {
        const url = resolve(attrs.content, base);
        const account = url && accountOf(url);
        if (account && !isPerson(account)) linked.push(account);
      }
    }
  }

  for (const [, body] of html.matchAll(JSON_LD)) {
    const values: string[] = [];
    try {
      sameAsValues(JSON.parse(body!.trim()), values);
    } catch {
      continue;
    }
    for (const value of values) {
      const url = resolve(value, base);
      const account = url && accountOf(url);
      if (account && !isPerson(account)) sameAs.push(account);
    }
  }

  const hasCompany = linked.some(
    (account) => account.platform === "linkedin" && !isPerson(account),
  );
  const handles: Discovered["handles"] = {};
  for (const platform of PLATFORMS) {
    const fromSameAs = sameAs.find((account) => account.platform === platform);
    if (fromSameAs) {
      handles[platform] = fromSameAs.handle;
      continue;
    }
    const counts = new Map<string, number>();
    for (const account of linked) {
      if (account.platform === platform && !(hasCompany && isPerson(account)))
        counts.set(account.handle, (counts.get(account.handle) ?? 0) + 1);
    }
    // Map keeps first-seen order, so a tie goes to the first link on the page.
    let best: [string, number] | null = null;
    for (const entry of counts) if (!best || entry[1] > best[1]) best = entry;
    if (best) handles[platform] = best[0];
  }

  const icon =
    largest(touchIcons) ?? largest(icons) ?? new URL("/favicon.ico", base);
  return { handles, iconUrl: icon.href };
}
