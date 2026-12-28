import {
  PLATFORMS,
  PLATFORM_SPECS,
  isChannelId,
  isFacebookId,
  type Platform,
} from "./platforms";

function platformForHost(hostname: string): Platform | null {
  const host = hostname.toLowerCase();
  return (
    PLATFORMS.find((platform) =>
      PLATFORM_SPECS[platform].hosts.some(
        (known) => host === known || host.endsWith(`.${known}`),
      ),
    ) ?? null
  );
}

/**
 * First path segments that are a post, a page of the platform itself, a share
 * button or an embed, never an account: `/p/…`, `/watch`, `/intent/…`,
 * `/sharer/…`. A `.php` page is never one either.
 */
const NOT_ACCOUNTS = new Set([
  "p",
  "reel",
  "reels",
  "watch",
  "shorts",
  "i",
  "pin",
  "explore",
  "intent",
  "share",
  "sharer",
  "sharearticle",
  "dialog",
  "plugins",
  "tr",
  "home",
  "hashtag",
  "search",
  "login",
  "signup",
  "accounts",
  "groups",
  "events",
  "pages",
  "help",
  "policies",
  "legal",
  "privacy",
  "terms",
  "about",
  "embed",
  "user",
  "playlist",
  "results",
  "feed",
  "stories",
  "discover",
  "tag",
  "music",
  "oauth",
  "widgets.js",
  "tos",
  "tv",
  "t",
  "business",
  "settings",
  "developer",
  "developers",
  "ads",
  "direct",
  "messages",
  "notifications",
]);
/** Paths past the handle to one of its posts: `/@x/video/…`, `/x/status/…`. */
const POST_SUBROUTES = new Set(["status", "video", "photo"]);

/** The path's prefix before the handle: a LinkedIn company or person, a YouTube channel id or custom name. */
const PREFIXES: Partial<Record<Platform, string[]>> = {
  linkedin: ["company", "in"],
  youtube: ["channel", "c"],
};

/** "example.com/a" or a full http(s) URL as a URL; null when it isn't one. */
export function toUrl(raw: string): URL | null {
  try {
    return new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
  } catch {
    return null;
  }
}

function decoded(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * A handle as the person typed it: `@routeloop`, `routeloop` or a profile URL
 * (`https://x.com/routeloop`, `youtube.com/@routeloop`). A URL also names the
 * platform; it wins over the one picked. A link to a post is refused.
 */
export function parseHandle(
  input: string,
  picked: Platform,
): { platform: Platform; handle: string } | null {
  const raw = input.trim();
  let platform = picked;
  let handle = raw;
  if (picked === "linkedin") handle = handle.replace(/^company\//i, "");
  if (/^(https?:\/\/|([a-z0-9-]+\.)+[a-z]{2,}\/)/i.test(raw)) {
    const asUrl = toUrl(raw);
    if (!asUrl) return null;
    const fromHost = platformForHost(asUrl.hostname);
    if (!fromHost) return null;
    platform = fromHost;
    const parts = asUrl.pathname.split("/").filter(Boolean);
    const firstPart = parts[0]?.toLowerCase() ?? "";
    // A Facebook profile without a username has a numeric id: profile.php?id=<id>
    // or /people/<name>/<id>/. Store the id; profileUrl() turns it back into profile.php.
    if (
      platform === "facebook" &&
      (firstPart === "profile.php" || firstPart === "people")
    ) {
      const id =
        firstPart === "profile.php" ? asUrl.searchParams.get("id") : parts[2];
      const isPost = parts.length > 3;
      return id && isFacebookId(id) && !isPost
        ? { platform, handle: id }
        : null;
    }
    const prefixed = PREFIXES[platform]?.includes(firstPart) ?? false;
    const afterHandle = parts[prefixed ? 2 : 1]?.toLowerCase() ?? "";
    if (
      NOT_ACCOUNTS.has(firstPart) ||
      firstPart.endsWith(".php") ||
      POST_SUBROUTES.has(afterHandle)
    )
      return null;
    if (platform === "linkedin" && !prefixed) return null;
    // youtube.com/channel/UC… names the channel by id, which the reader asks for as channelId.
    const first = prefixed ? parts[1] : parts[0];
    if (!first) return null;
    handle =
      platform === "linkedin" && firstPart === "in" ? `in/${first}` : first;
  }
  handle = handle.replace(/^@/, "").trim();
  if (platform === "linkedin") {
    // LinkedIn's slugs keep a name's accents, escaped in a pasted URL.
    handle = decoded(handle).normalize("NFC");
    if (!/^(in\/)?[\p{L}\p{N}._-]{1,100}$/iu.test(handle)) return null;
  } else if (!/^[A-Za-z0-9._-]{1,64}$/.test(handle)) return null;
  // Handles are case-insensitive; keep one row per account.
  if (!(platform === "youtube" && isChannelId(handle)))
    handle = handle.toLowerCase();
  return { platform, handle };
}

export function profileUrl(platform: Platform, handle: string): string {
  return PLATFORM_SPECS[platform].url(handle);
}
