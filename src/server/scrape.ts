import { GATEWAY_ERROR_HEADER, gatewayRefusal } from "@every-app/sdk/server";
import type { Platform } from "@/db/schema";
import { profileUrl } from "@/lib/handles";
import { isChannelId, isLinkedinPerson } from "@/lib/platforms";
import { sumOrNull } from "@/lib/metrics";

// Every read goes through treg, billed per call to the team's prepaid
// balance. X and LinkedIn come from providers treg lists itself; the other
// platforms from ScrapeCreators' endpoints, which treg relays.
const TREG = "https://treg.to/call/";
const RELAYED = `${TREG}scrapecreators`;
// TikHub's LinkedIn reads often take 15 seconds or more.
const REQUEST_TIMEOUT_MS = 45_000;
/**
 * The most one treg call may cost, in USD. The dearest read is a page of
 * older LinkedIn posts at $0.05; a lower ceiling gets a 402 route_max_cost.
 */
const MAX_COST_PER_CALL = "0.06";

interface ProfileStats {
  displayName: string | null;
  avatarUrl: string | null;
  followers: number | null;
  postsCount: number | null;
}

export interface PostStats {
  postId: string;
  url: string;
  text: string | null;
  publishedAt: string | null;
  views: number | null;
  likes: number | null;
  comments: number | null;
  shares: number | null;
}

interface Scrape {
  profile: ProfileStats;
  posts: PostStats[];
  /** Where the next page of older posts starts; null when there is none. */
  next: string | null;
  /** Why the posts are missing when the profile was read but its posts weren't. */
  postsError: ScrapeError | null;
}

/**
 * What a failure means for the rest of a run:
 * - `stop`: the key, the balance, a rate limit or the Gateway; no other account can be read either.
 * - `missing`: the platform says the account doesn't exist or is private; it isn't read again until its handle changes.
 * - `transient`: a timeout, a 5xx or an answer without the expected shape; three in a row stop the run.
 * - `account`: anything else about this one account.
 */
export type FailureKind = "stop" | "missing" | "transient" | "account";

/** A failure the person can act on, worded for the page and for an AI client. */
export class ScrapeError extends Error {
  constructor(
    message: string,
    readonly kind: FailureKind,
    /** Never sent, so it cost nothing: the run had already stopped. */
    readonly unsent = false,
    /** A rate limit: the seconds treg asked to wait. */
    readonly retryAfter: number | null = null,
  ) {
    super(message);
  }

  /** A timeout, no answer or a 5xx: worth trying again in a few minutes. */
  retryable = false;
}

const tryLater = (message: string) =>
  Object.assign(new ScrapeError(message, "transient"), { retryable: true });

/** The fetch reads go through: treg's, through the Gateway. */
export interface Source {
  fetch: typeof fetch;
}

type Json = Record<string, any>;

interface Steps {
  profile: () => Promise<Json>;
  readProfile: (body: Json) => ProfileStats;
  /** Absent when the profile's answer carries the posts. */
  posts?: () => Promise<Json>;
  readPosts: (body: Json) => PostStats[] | null;
  /** The cursor to the posts after those in `posts`' answer, or the profile's. */
  readNext: (body: Json) => string | null;
  /** The page of posts at `cursor`, from the posts list. */
  older: (cursor: string) => Promise<Json>;
  readOlder: (body: Json) => PostStats[] | null;
  readOlderNext: (body: Json) => string | null;
}

interface Page {
  posts: PostStats[];
  next: string | null;
}

function stepsFor(
  fetcher: typeof fetch,
  platform: Platform,
  handle: string,
): Steps {
  const get = (url: string, params: Record<string, string>) => () =>
    request(fetcher, url, params);
  const fetchPage = (url: string, params: Record<string, string>) =>
    request(fetcher, url, params);
  const byHandle = { handle };
  const byUrl = { url: profileUrl(platform, handle) };
  const channel = isChannelId(handle) ? { channelId: handle } : byHandle;
  switch (platform) {
    case "x": {
      const posts = `${TREG}getxapi.x.user.posts`;
      const next = (body: Json) =>
        body.has_more ? str(body.next_cursor) : null;
      return {
        profile: get(`${TREG}getxapi.x.user.profile`, { userName: handle }),
        readProfile: xProfile,
        posts: get(posts, { userName: handle }),
        readPosts: (body) => xPosts(body, handle),
        readNext: next,
        older: (cursor) => fetchPage(posts, { userName: handle, cursor }),
        readOlder: (body) => xPosts(body, handle),
        readOlderNext: next,
      };
    }
    case "tiktok": {
      const videos = `${RELAYED}/v3/tiktok/profile/videos`;
      const params = { ...byHandle, trim: "true" };
      const next = (body: Json) =>
        body.has_more ? str(String(body.max_cursor ?? "")) : null;
      return {
        profile: get(`${RELAYED}/v1/tiktok/profile`, byHandle),
        readProfile: tiktokProfile,
        posts: get(videos, params),
        readPosts: (body) => tiktokPosts(body, handle),
        readNext: next,
        older: (cursor) => fetchPage(videos, { ...params, max_cursor: cursor }),
        readOlder: (body) => tiktokPosts(body, handle),
        readOlderNext: next,
      };
    }
    case "instagram": {
      // The profile carries its newest posts; older ones come from the
      // posts list, whose first page starts over from the newest.
      const posts = `${RELAYED}/v2/instagram/user/posts`;
      return {
        profile: get(`${RELAYED}/v1/instagram/profile`, byHandle),
        readProfile: instagramProfile,
        readPosts: instagramPosts,
        readNext: (body) =>
          body.data?.user?.edge_owner_to_timeline_media?.page_info
            ?.has_next_page
            ? INSTAGRAM_FIRST_PAGE
            : null,
        older: (cursor) =>
          fetchPage(
            posts,
            cursor === INSTAGRAM_FIRST_PAGE
              ? byHandle
              : { ...byHandle, next_max_id: cursor },
          ),
        readOlder: instagramItems,
        readOlderNext: (body) =>
          body.more_available ? str(body.next_max_id) : null,
      };
    }
    case "youtube": {
      const videos = `${RELAYED}/v1/youtube/channel-videos`;
      const params = { ...channel, sort: "latest" };
      const next = (body: Json) => str(body.continuationToken);
      return {
        profile: get(`${RELAYED}/v1/youtube/channel`, channel),
        readProfile: youtubeProfile,
        posts: get(videos, params),
        readPosts: youtubePosts,
        readNext: next,
        older: (cursor) =>
          fetchPage(videos, { ...params, continuationToken: cursor }),
        readOlder: youtubePosts,
        readOlderNext: next,
      };
    }
    case "facebook": {
      const posts = `${RELAYED}/v1/facebook/profile/posts`;
      const next = (body: Json) => str(body.cursor);
      return {
        profile: get(`${RELAYED}/v1/facebook/profile`, byUrl),
        readProfile: facebookProfile,
        posts: get(posts, byUrl),
        readPosts: facebookPosts,
        readNext: next,
        older: (cursor) => fetchPage(posts, { ...byUrl, cursor }),
        readOlder: facebookPosts,
        readOlderNext: next,
      };
    }
    case "linkedin": {
      if (isLinkedinPerson(handle)) {
        // A personal profile's posts come from a second call. That endpoint
        // returns the 20 newest posts only: there is no cursor for older ones.
        const posts = `${TREG}tikhub.x.linkedin-web-v2-get-user-posts`;
        return {
          profile: get(
            `${TREG}tikhub.x.linkedin-web-v2-get-user-profile`,
            byUrl,
          ),
          readProfile: linkedinProfile,
          posts: get(posts, byUrl),
          readPosts: linkedinPersonPosts,
          readNext: () => null,
          older: (cursor) => fetchPage(posts, { ...byUrl, start: cursor }),
          readOlder: linkedinPersonPosts,
          readOlderNext: () => null,
        };
      }
      // The company page carries its newest posts; older ones come from its
      // posts list, by offset.
      const posts = `${TREG}tikhub.x.linkedin-web-v2-get-company-posts`;
      return {
        profile: get(
          `${TREG}tikhub.x.linkedin-web-v2-get-company-profile`,
          byUrl,
        ),
        readProfile: linkedinProfile,
        readPosts: linkedinPosts,
        readNext: (body) => {
          const count = list(body.data?.updates)?.length;
          return count ? String(count) : null;
        },
        older: (cursor) =>
          fetchPage(posts, { ...byUrl, sort_by: "recent", start: cursor }),
        readOlder: linkedinFeed,
        readOlderNext: (body) => {
          const paging = body.data?.paging ?? {};
          const start = num(paging.start);
          const count = num(paging.count);
          return paging.has_more && start !== null && count
            ? String(start + count)
            : null;
        },
      };
    }
  }
}

/**
 * Reads one public profile, then its recent posts: the posts request goes out
 * only after the profile was read and `stillClaimed()` says the read still
 * holds its claim. Posts that fail leave the profile, which was paid for.
 * `fetcher` is the Gateway's fetch for treg.
 */
export async function scrapeProfile(
  fetcher: typeof fetch,
  platform: Platform,
  handle: string,
  stillClaimed: () => Promise<boolean> = async () => true,
): Promise<Scrape> {
  const steps = stepsFor(fetcher, platform, handle);
  const first = await steps.profile();
  const profile = parseProfile(steps.readProfile, first);
  if (!steps.posts) return withPosts(profile, steps, first);
  if (!(await stillClaimed()))
    return { profile, posts: [], next: null, postsError: null };
  let body: Json;
  try {
    body = await steps.posts();
  } catch (error) {
    if (!(error instanceof ScrapeError)) throw error;
    return { profile, posts: [], next: null, postsError: error };
  }
  return withPosts(profile, steps, body);
}

/** The newest page of posts, for a first read whose posts didn't come. */
export async function scrapeNewestPosts(
  fetcher: typeof fetch,
  platform: Platform,
  handle: string,
): Promise<Page> {
  const steps = stepsFor(fetcher, platform, handle);
  if (!steps.posts) throw unexpected();
  const body = await steps.posts();
  const posts = parsePosts(steps.readPosts, body);
  if (!posts) throw unexpected();
  return { posts, next: parseNext(steps.readNext, body) };
}

/** The page of older posts at `cursor`, newest first as the platform lists them. */
export async function scrapeOlderPosts(
  fetcher: typeof fetch,
  platform: Platform,
  handle: string,
  cursor: string,
): Promise<Page> {
  const steps = stepsFor(fetcher, platform, handle);
  const body = await steps.older(cursor);
  const posts = parsePosts(steps.readOlder, body);
  if (!posts) throw unexpected();
  return { posts, next: parseNext(steps.readOlderNext, body) };
}

export interface ReplyStats {
  replyId: string;
  conversationId: string | null;
  publishedAt: string;
}

/**
 * A page of an X account's replies, newest first, from its Replies tab;
 * `cursor` null for the newest page. The tab also lists the posts replied
 * to: only the account's own replies to someone else's post are kept.
 */
export async function scrapeReplies(
  fetcher: typeof fetch,
  handle: string,
  cursor: string | null,
): Promise<{
  replies: ReplyStats[];
  /** How far back the page reaches, by the account's own replies, or by its own posts when it has none; null when it has neither, which ends the paging. */
  oldest: string | null;
  next: string | null;
}> {
  const body = await request(
    fetcher,
    `${TREG}tikhub.x.twitter-web-fetch-user-tweet-replies`,
    cursor ? { screen_name: handle, cursor } : { screen_name: handle },
  );
  const page = parsePosts((b) => xReplies(b, handle), body);
  if (!page) throw unexpected();
  return { ...page, next: parseNext((b) => str(b.data?.next_cursor), body) };
}

export function xReplies(
  body: Json,
  handle: string,
): { replies: ReplyStats[]; oldest: string | null } | null {
  const timeline = list(body.data?.timeline);
  if (!timeline) return null;
  const own = timeline.filter(
    (tweet) =>
      str(tweet.author?.screen_name)?.toLowerCase() === handle.toLowerCase(),
  );
  // A post of the account's own that starts a thread: replies under it aren't to someone else.
  const threads = new Set(
    own
      .filter((tweet) => !tweet.in_reply_to_status_id_str)
      .map((tweet) => str(tweet.tweet_id)),
  );
  // An old post of its own can show above a reply under it: the page
  // reaches back as far as its own replies do.
  const replied = own.filter((tweet) => tweet.in_reply_to_status_id_str);
  const oldest =
    (replied.length ? replied : own)
      .flatMap((tweet) => iso(tweet.created_at) ?? [])
      .sort()[0] ?? null;
  const replies = own.flatMap((tweet) => {
    const replyId = str(tweet.tweet_id);
    const publishedAt = iso(tweet.created_at);
    const conversationId = str(tweet.conversation_id);
    if (!replyId || !publishedAt) return [];
    if (!tweet.in_reply_to_status_id_str || threads.has(conversationId))
      return [];
    return [{ replyId, conversationId, publishedAt }];
  });
  return { replies, oldest };
}

/** The Instagram posts list's first page, which has no cursor of its own. */
const INSTAGRAM_FIRST_PAGE = "first";

const unexpected = () =>
  new ScrapeError(
    "treg answered without the expected data. Next try: tomorrow.",
    "transient",
  );

/** A 200 that names neither the account nor its followers isn't a read. */
function parseProfile(
  read: (body: Json) => ProfileStats,
  body: Json,
): ProfileStats {
  let profile: ProfileStats;
  try {
    profile = read(body);
  } catch {
    throw unexpected();
  }
  if (profile.displayName === null && profile.followers === null)
    throw unexpected();
  return profile;
}

/** Null when the answer has no post list, or one the parser can't read. */
function parsePosts<T = PostStats[]>(
  read: (body: Json) => T | null,
  body: Json,
): T | null {
  try {
    return read(body);
  } catch {
    return null;
  }
}

function parseNext(read: (body: Json) => string | null, body: Json) {
  try {
    return read(body);
  } catch {
    return null;
  }
}

function withPosts(profile: ProfileStats, steps: Steps, body: Json): Scrape {
  const posts = parsePosts(steps.readPosts, body);
  return posts
    ? {
        profile,
        posts,
        next: parseNext(steps.readNext, body),
        postsError: null,
      }
    : { profile, posts: [], next: null, postsError: unexpected() };
}

async function request(
  fetcher: typeof fetch,
  url: string,
  params: Record<string, string>,
): Promise<Json> {
  let response: Response;
  try {
    response = await fetcher(`${url}?${new URLSearchParams(params)}`, {
      headers: { "X-Treg-Route-Max-Cost": MAX_COST_PER_CALL },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    if (error instanceof ScrapeError) throw error;
    if (error instanceof DOMException && error.name === "TimeoutError") {
      throw tryLater("treg didn't answer in time. Next try: tomorrow.");
    }
    console.error("treg request failed", url, error);
    throw tryLater("treg couldn't be reached. Next try: tomorrow.");
  }
  const refusal = await gatewayRefusal(response);
  if (refusal) throw new ScrapeError(refusal.setup ?? refusal.message, "stop");
  const stop = stopFor(response);
  if (stop) throw stop;
  const body = (await response.json().catch(() => null)) as Json | null;
  if (response.status === 404) {
    // treg's own 404: it knows no such endpoint, which no other account gets past either.
    if (response.headers.has("X-Treg-Error"))
      throw new ScrapeError("treg no longer offers this read.", "stop");
    throw new ScrapeError(
      "Profile not found. Reads are paused until the handle is fixed.",
      "missing",
    );
  }
  if (response.status >= 500) {
    throw tryLater(
      `treg answered ${response.status}. Next try: the next read.`,
    );
  }
  if (!response.ok) {
    throw new ScrapeError(
      str(body?.detail?.message) ??
        str(body?.message) ??
        `treg answered ${response.status}.`,
      "account",
    );
  }
  if (!body || typeof body !== "object" || Array.isArray(body))
    throw unexpected();
  // Instagram answers 200 for a private or missing profile, LinkedIn for a
  // company page that's gone.
  if (body.error === "not_found" || body.data?.error_code === "dead_page") {
    throw new ScrapeError(
      str(body.message) && body.error === "not_found"
        ? `${body.message}. Reads are paused until the handle is fixed.`
        : "Profile not found. Reads are paused until the handle is fixed.",
      "missing",
    );
  }
  if (body.success === false) {
    throw new ScrapeError(
      `treg couldn't read this profile${str(body.message) ? ` (${body.message})` : ""}. Next try: tomorrow.`,
      "transient",
    );
  }
  return body;
}

/** Whether treg charges for an answer with this status: never for a 5xx or a 429. */
export const charged = (status: number) => status !== 429 && status < 500;

/** A refusal no other account can get past, known from the answer's status and headers. */
export function stopFor(response: Response): ScrapeError | null {
  if (response.headers.has(GATEWAY_ERROR_HEADER))
    return new ScrapeError("The Gateway refused the request.", "stop");
  if (response.status === 402) {
    if (response.headers.get("X-Treg-Error-Code") === "route_max_cost")
      return new ScrapeError(
        `treg refused the call: it costs more than OpenAudience's $${MAX_COST_PER_CALL} per-call limit.`,
        "stop",
      );
    return new ScrapeError(
      "Your treg balance is empty. Top up at treg.to.",
      "stop",
    );
  }
  if (response.status === 401 || response.status === 403) {
    return new ScrapeError(
      "treg refused the token. Check it and its team's balance at treg.to.",
      "stop",
    );
  }
  if (response.status === 429) {
    const wait = response.headers.get("Retry-After");
    return new ScrapeError(
      `treg asked to slow down${wait ? ` for ${wait} seconds` : ""}.`,
      "stop",
      false,
      Number(wait) || 60,
    );
  }
  return null;
}

/** The list at `value`, or null when the answer has none there. */
const list = (value: unknown): Json[] | null =>
  Array.isArray(value) ? value : null;

function num(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value))
    return Math.round(value);
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value.replace(/[,\s]/g, ""));
    return Number.isFinite(n) ? Math.round(n) : null;
  }
  return null;
}

function str(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

function iso(value: unknown): string | null {
  if (typeof value === "number") return new Date(value * 1000).toISOString();
  if (typeof value === "string" && value) {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  }
  return null;
}

// X, from getxapi: the profile's Posts tab, newest first with the pinned
// post on top. Reposts are someone else's post and are left out.
export function xProfile(body: Json): ProfileStats {
  const user = body.data ?? {};
  return {
    displayName: str(user.name),
    avatarUrl: str(user.profilePicture),
    followers: num(user.followers),
    postsCount: num(user.statusesCount),
  };
}

export function xPosts(body: Json, handle: string): PostStats[] | null {
  return (
    list(body.tweets)?.flatMap((tweet) => {
      const id = str(tweet.id);
      if (!id || tweet.retweeted_tweet) return [];
      return [
        {
          postId: id,
          url: `https://x.com/${handle}/status/${id}`,
          text: str(tweet.text),
          publishedAt: iso(tweet.createdAt),
          views: num(tweet.viewCount),
          likes: num(tweet.likeCount),
          comments: num(tweet.replyCount),
          shares: sumOrNull([num(tweet.retweetCount), num(tweet.quoteCount)]),
        },
      ];
    }) ?? null
  );
}

export function tiktokProfile(body: Json): ProfileStats {
  const user = body.user ?? {};
  const stats = body.stats ?? body.statsV2 ?? {};
  return {
    displayName: str(user.nickname),
    avatarUrl: str(user.avatarMedium) ?? str(user.avatarThumb),
    followers: num(stats.followerCount),
    postsCount: num(stats.videoCount),
  };
}

export function tiktokPosts(body: Json, handle: string): PostStats[] | null {
  return (
    list(body.aweme_list ?? body.videos)?.flatMap((video) => {
      const id =
        str(video.aweme_id) ?? str(video.id_str) ?? str(String(video.id ?? ""));
      if (!id) return [];
      const stats = video.statistics ?? video.stats ?? {};
      return [
        {
          postId: id,
          url:
            str(video.share_url)?.split("?")[0] ??
            `https://www.tiktok.com/@${handle}/video/${id}`,
          text: str(video.desc),
          publishedAt: iso(video.create_time ?? video.createTime),
          views: num(stats.play_count ?? stats.playCount),
          likes: num(stats.digg_count ?? stats.diggCount),
          comments: num(stats.comment_count ?? stats.commentCount),
          shares: num(stats.share_count ?? stats.shareCount),
        },
      ];
    }) ?? null
  );
}

export function instagramProfile(body: Json): ProfileStats {
  const user = body.data?.user ?? {};
  return {
    displayName: str(user.full_name) ?? str(user.username),
    avatarUrl: str(user.profile_pic_url) ?? str(user.profile_pic_url_hd),
    followers: num(user.edge_followed_by?.count),
    postsCount: num(user.edge_owner_to_timeline_media?.count),
  };
}

export function instagramPosts(body: Json): PostStats[] | null {
  return (
    list(body.data?.user?.edge_owner_to_timeline_media?.edges)?.flatMap(
      ({ node }) => {
        const code = str(node?.shortcode);
        if (!code) return [];
        return [
          {
            postId: code,
            url: `https://www.instagram.com/p/${code}/`,
            text: str(node.edge_media_to_caption?.edges?.[0]?.node?.text),
            publishedAt: iso(node.taken_at_timestamp),
            views: num(node.video_play_count ?? node.video_view_count),
            likes: num(
              node.edge_liked_by?.count ?? node.edge_media_preview_like?.count,
            ),
            comments: num(node.edge_media_to_comment?.count),
            shares: null,
          },
        ];
      },
    ) ?? null
  );
}

/** Instagram's posts list: the same posts as the profile's, in another shape. */
function instagramItems(body: Json): PostStats[] | null {
  return (
    list(body.items)?.flatMap((item) => {
      const code = str(item.code);
      if (!code) return [];
      return [
        {
          postId: code,
          url: `https://www.instagram.com/p/${code}/`,
          text: str(item.caption?.text),
          publishedAt: iso(item.taken_at),
          views: num(item.ig_play_count ?? item.play_count),
          likes: num(item.like_count),
          comments: num(item.comment_count),
          shares: null,
        },
      ];
    }) ?? null
  );
}

export function youtubeProfile(body: Json): ProfileStats {
  const sources: Json[] = body.avatar?.image?.sources ?? [];
  return {
    displayName: str(body.name),
    avatarUrl: str(sources.at(-1)?.url),
    followers: num(body.subscriberCount),
    postsCount: num(str(body.videoCountText)?.replace(/[^\d]/g, "")),
  };
}

export function youtubePosts(body: Json): PostStats[] | null {
  return (
    list(body.videos)?.flatMap((video) => {
      const id = str(video.id);
      if (!id) return [];
      return [
        {
          postId: id,
          url: str(video.url) ?? `https://www.youtube.com/watch?v=${id}`,
          text: str(video.title),
          publishedAt: iso(video.publishedTime),
          views: num(
            video.viewCountInt ?? video.viewCountText?.replace(/[^\d]/g, ""),
          ),
          likes: num(video.likeCountInt ?? video.likeCount),
          comments: num(video.commentCountInt ?? video.commentCount),
          shares: null,
        },
      ];
    }) ?? null
  );
}

// Facebook: a Page's followers; its posts carry reactions and comments, and
// views only on videos.
export function facebookProfile(body: Json): ProfileStats {
  return {
    displayName: str(body.name),
    avatarUrl: str(body.profilePicLarge) ?? str(body.profilePicMedium),
    followers: num(body.followerCount),
    postsCount: null,
  };
}

export function facebookPosts(body: Json): PostStats[] | null {
  return (
    list(body.posts)?.flatMap((post) => {
      const id = str(post.id);
      const url = str(post.permalink) ?? str(post.url);
      if (!id || !url) return [];
      return [
        {
          postId: id,
          url,
          text: str(post.text),
          publishedAt: iso(post.publishTime),
          views: num(post.videoViewCount),
          likes: num(post.reactionCount),
          comments: num(post.commentCount),
          shares: null,
        },
      ];
    }) ?? null
  );
}

// LinkedIn, from TikHub. A company page's one call gives its followers and
// newest posts; a personal profile's followers and newest posts are two calls.
export function linkedinProfile(body: Json): ProfileStats {
  const account = body.data ?? {};
  const name =
    str(account.name) ??
    str([account.first_name, account.last_name].filter(Boolean).join(" "));
  return {
    displayName: name,
    avatarUrl: str(account.logo) ?? str(account.avatar),
    followers: num(account.followers ?? account.follower_count),
    postsCount: null,
  };
}

export function linkedinPosts(body: Json): PostStats[] | null {
  return (
    list(body.data?.updates)?.flatMap((post) => {
      const id = str(post.post_id);
      const url = str(post.post_url);
      if (!id || !url) return [];
      return [
        {
          postId: id,
          url,
          text: str(post.text),
          publishedAt: iso(post.date),
          views: null,
          likes: num(post.likes_count),
          comments: num(post.comments_count),
          shares: null,
        },
      ];
    }) ?? null
  );
}

/** A personal profile's 20 newest posts, from TikHub's member posts endpoint. */
export function linkedinPersonPosts(body: Json): PostStats[] | null {
  return (
    list(body.data?.data)?.flatMap((post) => {
      const id = str(post.urn) ?? str(post.id);
      const url = str(post.post_url) ?? str(post.url);
      if (!id || !url) return [];
      const posted = str(post.posted);
      return [
        {
          postId: id,
          url,
          text: str(post.text),
          // TikHub's `posted` is "YYYY-MM-DD HH:MM:SS" with no offset.
          publishedAt:
            posted && /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(posted)
              ? iso(`${posted.replace(" ", "T")}Z`)
              : iso(posted ?? post.created_at),
          views: null,
          likes: num(post.num_likes ?? post.likes_count),
          comments: num(post.num_comments ?? post.comments_count),
          shares: null,
        },
      ];
    }) ?? null
  );
}

/** A company page's posts list: the same posts as the page's own, in another shape. */
function linkedinFeed(body: Json): PostStats[] | null {
  return (
    list(body.data?.data)?.flatMap((post) => {
      const id = str(post.id);
      if (!id) return [];
      return [
        {
          postId: id,
          url:
            str(post.url) ??
            `https://www.linkedin.com/feed/update/urn:li:activity:${id}`,
          text: str(post.text),
          publishedAt: iso(post.created_at),
          views: null,
          likes: num(post.activity?.num_likes),
          comments: num(post.activity?.num_comments),
          shares: num(post.activity?.num_shares),
        },
      ];
    }) ?? null
  );
}
