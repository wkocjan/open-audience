// The platforms OpenAudience reads, in the order every list, filter, column
// and legend shows them. Client and server both read this table.

export const PLATFORMS = [
  "x",
  "instagram",
  "tiktok",
  "youtube",
  "facebook",
  "linkedin",
] as const;
export type Platform = (typeof PLATFORMS)[number];

/** A YouTube channel id (`UC…`), kept as it is; YouTube handles are case-insensitive. */
export const isChannelId = (handle: string) => /^UC[\w-]{22}$/.test(handle);

/**
 * A LinkedIn personal profile is stored as `in/<slug>`; a company page is
 * stored as its bare slug. The prefix keeps the two apart in one platform.
 */
export const isLinkedinPerson = (handle: string) => handle.startsWith("in/");

type Metric = "views" | "likes" | "comments" | "shares";

interface PlatformSpec {
  label: string;
  hosts: string[];
  url: (handle: string) => string;
  placeholder: string;
  /** Paid treg calls per daily read. */
  requestsPerRead: number;
  /** What those calls cost at treg's list prices, in USD. */
  usdPerRead: number;
  /** What its posts carry; anything else shows "–". */
  metrics: Metric[];
  /** One more page of its posts, for older or more posts, in USD. */
  usdPerPage: number;
  /** One more page of its replies, in USD; only X has its replies read. */
  usdPerReplyPage?: number;
}

export const PLATFORM_SPECS: Record<Platform, PlatformSpec> = {
  x: {
    label: "X",
    hosts: ["x.com", "twitter.com"],
    url: (handle) => `https://x.com/${handle}`,
    placeholder: "@handle",
    // The profile, the newest posts and the newest replies.
    requestsPerRead: 3,
    usdPerRead: 0.00166,
    metrics: ["views", "likes", "comments", "shares"],
    usdPerPage: 0.00033,
    usdPerReplyPage: 0.001,
  },
  instagram: {
    label: "Instagram",
    hosts: ["instagram.com"],
    url: (handle) => `https://www.instagram.com/${handle}/`,
    placeholder: "@handle",
    requestsPerRead: 1,
    usdPerRead: 0.00188,
    metrics: ["views", "likes", "comments"],
    usdPerPage: 0.00188,
  },
  tiktok: {
    label: "TikTok",
    hosts: ["tiktok.com"],
    url: (handle) => `https://www.tiktok.com/@${handle}`,
    placeholder: "@handle",
    requestsPerRead: 2,
    usdPerRead: 0.00376,
    metrics: ["views", "likes", "comments", "shares"],
    usdPerPage: 0.00188,
  },
  youtube: {
    label: "YouTube",
    hosts: ["youtube.com"],
    url: (handle) =>
      isChannelId(handle)
        ? `https://www.youtube.com/channel/${handle}`
        : `https://www.youtube.com/@${handle}`,
    placeholder: "@handle",
    requestsPerRead: 2,
    usdPerRead: 0.00376,
    metrics: ["views", "likes", "comments"],
    usdPerPage: 0.00188,
  },
  facebook: {
    label: "Facebook",
    hosts: ["facebook.com", "fb.com"],
    url: (handle) => `https://www.facebook.com/${handle}`,
    placeholder: "facebook.com/name",
    requestsPerRead: 2,
    usdPerRead: 0.00376,
    metrics: ["views", "likes", "comments"],
    usdPerPage: 0.00188,
  },
  linkedin: {
    label: "LinkedIn",
    hosts: ["linkedin.com"],
    url: (handle) =>
      isLinkedinPerson(handle)
        ? `https://www.linkedin.com/in/${handle.slice(3)}/`
        : `https://www.linkedin.com/company/${handle}/`,
    placeholder: "linkedin.com/company/name or linkedin.com/in/name",
    // A company profile carries its newest posts in its one call. A personal
    // profile needs two: its profile ($0.008) and its 20 newest posts ($0.05).
    requestsPerRead: 1,
    usdPerRead: 0.008,
    metrics: ["likes", "comments"],
    usdPerPage: 0.05,
  },
};

/** What one daily read of an account sends and costs, in USD. */
export function readPlan(
  platform: Platform,
  handle: string,
): { requests: number; dollars: number } {
  if (platform === "linkedin" && isLinkedinPerson(handle))
    return { requests: 2, dollars: 0.008 + 0.05 };
  return {
    requests: PLATFORM_SPECS[platform].requestsPerRead,
    dollars: PLATFORM_SPECS[platform].usdPerRead,
  };
}

/** Its colour token in src/client/styles/app.css, light and dark. */
export const platformColor = (platform: Platform) =>
  `var(--platform-${platform})`;
