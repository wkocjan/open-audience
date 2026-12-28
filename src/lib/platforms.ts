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

/** A LinkedIn person, stored as `in/<slug>`; a company page is its bare slug. */
export const isLinkedinPerson = (handle: string) => handle.startsWith("in/");

/** A Facebook numeric profile id (`100044…`), which is read as profile.php?id=<id>. */
export const isFacebookId = (handle: string) => /^\d{1,64}$/.test(handle);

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
    url: (handle) =>
      isFacebookId(handle)
        ? `https://www.facebook.com/profile.php?id=${handle}`
        : `https://www.facebook.com/${handle}`,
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
      `https://www.linkedin.com/${isLinkedinPerson(handle) ? handle : `company/${handle}`}/`,
    placeholder: "linkedin.com/company/name or in/name",
    requestsPerRead: 2,
    usdPerRead: 0.008,
    metrics: ["likes", "comments", "shares"],
    usdPerPage: 0.004,
  },
};

/** Its colour token in src/client/styles/app.css, light and dark. */
export const platformColor = (platform: Platform) =>
  `var(--platform-${platform})`;
