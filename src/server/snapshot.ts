import {
  and,
  eq,
  exists,
  getTableColumns,
  isNull,
  lt,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import type { SQLiteTable } from "drizzle-orm/sqlite-core";
import { db } from "@/db";
import {
  orgSettings,
  postSnapshots,
  posts,
  profileSnapshots,
  profiles,
  readAttempts,
  handleHistory,
  replies,
} from "@/db/schema";
import { periodDates } from "@/lib/periods";
import {
  PLATFORMS,
  PLATFORM_SPECS,
  isLinkedinPerson,
  readPlan,
} from "@/lib/platforms";
import type { Profile } from "./profiles";
import {
  ScrapeError,
  scrapeNewestPosts,
  scrapeOlderPosts,
  scrapeProfile,
  scrapeReplies,
  charged,
  stopFor,
  type FailureKind,
  type PostStats,
  type ReplyStats,
  type Source,
} from "./scrape";

// Every paid request goes through this file. A read claims its profile and
// reserves its requests from the organization's daily budget in one
// transaction, at most once per handle per UTC day, success or not: treg
// bills failed calls too, so a failed read waits for the next day. A run
// stops, reads still running included, at the first answer no other account can get past
// (the key, the balance, a rate limit), or after three failed answers in a row.
// Refresh now is the one other read: the whole account, an hour or more after
// the handle's last read of any kind, within the same budget.
// A read pages back through posts it hasn't stored yet. A handle's first
// read goes back to the longest period, and when it runs out of time, the
// history workflow goes on from there in steps (readHistory), up to
// HISTORY_USD for the handle; without it, later reads do. Each page is
// reserved from the day's budget before it is sent.
// A first read whose posts met a rate limit, or a timeout, leaves them to
// the workflow too: it waits as treg asks, then reads the newest page.
// An X read also reads the account's replies: its first goes back 90 days,
// up to REPLIES_HISTORY_USD for the handle, then later reads page back to
// where the last one began, and go on with the older ones it left.

/** Posts are read back this far: the longest period. */
const POSTS_WINDOW_DAYS = 90;
/** Posts bound into one INSERT, as one JSON value: far below D1's limit on a value's size. */
const POSTS_PER_STATEMENT = 200;

/** What reading one handle's older posts may cost in all, in USD. */
const HISTORY_USD = 0.5;

/** And its older replies, on X. */
const REPLIES_HISTORY_USD = 0.1;

/** Pages of new posts a read adds to its first, for an account that posts more than a page a day. */
const CATCH_UP_PAGES = 10;

/** How long a read pages: within the 30 seconds a background read has, and longer in the daily run. */
const PAGING_MS = 20_000;
const DAILY_PAGING_MS = 120_000;

/** Post metrics older than the longest period plus its previous one's start are never read. */
const POST_HISTORY_DAYS = 97;

const TRANSIENT_FAILURES_TO_STOP = 3;

const REFRESH_GAP_MS = 60 * 60_000;

/** The day's requests may reach twice what the accounts need plus this, for new and edited accounts. */
export const BUDGET_SLACK = 20;

/** And this many pages of posts per account, for busy days. */
export const PAGES_PER_ACCOUNT = 100;

/** And this many for older posts, a day: an account's 90 days usually fit, a busy one's take a few days. */
export const HISTORY_PAGES_PER_DAY = 1500;

/** A history step pages this long, well within a step's time. */
const HISTORY_STEP_MS = 60_000;

/** A heartbeat younger than this means the history workflow is still at it. */
const BACKFILL_FRESH_MS = 5 * 60_000;

const SKIP_REASONS = {
  readToday:
    "Already read or tried today. The next read is tomorrow at 06:00 UTC.",
  paused:
    "Not read: the platform said this account doesn't exist or is private. Fix its handle to read it again.",
  budget:
    "Not read: today's request budget is used up. The next read is tomorrow at 06:00 UTC.",
  changed: "The account changed while it was read. Nothing was stored.",
} as const;

type SkipReason = keyof typeof SKIP_REASONS;

type ReadResult =
  | { ok: true; requests: number; posts: number }
  | { ok: true; requests: number; skipped: SkipReason }
  | {
      ok: false;
      requests: number;
      error: string;
      kind: FailureKind;
      /** A rate limit: the seconds treg asked to wait. */
      retryAfter?: number | null;
    };

export function utcDate(now: Date): string {
  return now.toISOString().slice(0, 10);
}

const ofHandle = sql`tried.org_id = ${profiles}.org_id AND tried.platform = ${profiles}.platform AND tried.handle = ${profiles}.handle`;

/** The UTC day the profile's handle was last tried, by this profile or one it belonged to before. */
export const triedOn = sql<
  string | null
>`(SELECT tried.date FROM ${readAttempts} AS tried WHERE ${ofHandle})`;

/** When a read of the profile's handle was last claimed, by this profile or one it belonged to before. */
const claimedAt = sql<
  string | null
>`(SELECT tried.claimed_at FROM ${readAttempts} AS tried WHERE ${ofHandle})`;

type ClaimRow = Pick<Profile, "paused" | "lastAttemptAt"> & {
  triedOn: string | null;
  claimedAt?: string | null;
};

/** What a read would claim on `now`'s UTC day, budget aside. */
export function isClaimable(row: ClaimRow, now = new Date()): boolean {
  const day = utcDate(now);
  if (row.paused) return false;
  return (
    (!row.lastAttemptAt || row.lastAttemptAt < day) &&
    (!row.triedOn || row.triedOn < day)
  );
}

const notPaused = eq(profiles.paused, false);
const notTriedOn = (day: string) => sql`coalesce(${triedOn}, '') < ${day}`;
const freshOn = (now: Date) =>
  and(
    or(
      isNull(profiles.lastAttemptAt),
      lt(profiles.lastAttemptAt, utcDate(now)),
    ),
    notTriedOn(utcDate(now)),
  );

/** The organization's accounts a read would claim now, budget aside: what Read now reads. */
export async function unreadIds(orgId: string, now = new Date()) {
  const rows = await db
    .select({ id: profiles.id })
    .from(profiles)
    .where(and(eq(profiles.orgId, orgId), notPaused, freshOn(now)));
  return rows.map((row) => row.id);
}

/** The newest read among these profiles. */
export const lastRead = (rows: { lastSnapshotAt: string | null }[]) =>
  rows
    .map((row) => row.lastSnapshotAt ?? "")
    .sort()
    .at(-1) || null;

/** A platform's requests per read, in SQL, for the `platform` and `handle` columns. */
const requestsOf = (
  platform: ReturnType<typeof sql.identifier> | typeof profiles.platform,
  handle: ReturnType<typeof sql.identifier> | typeof profiles.handle,
) =>
  sql`CASE ${platform} ${sql.join(
    PLATFORMS.map((name) =>
      name === "linkedin"
        ? sql`WHEN 'linkedin' THEN CASE WHEN ${handle} LIKE 'in/%' THEN 2 ELSE 1 END`
        : sql.raw(
            `WHEN '${name}' THEN ${PLATFORM_SPECS[name].requestsPerRead}`,
          ),
    ),
    sql` `,
  )} END`;

/**
 * Requests reserved on `day`, the day's cap (twice the accounts' daily need,
 * their pages, the slack and the day's older posts), and whether `day` isn't behind the day already counted:
 * a claim that started before midnight UTC and lands after it is refused.
 */
function budgetOf(orgId: string, day: string) {
  const spent = sql`coalesce((SELECT CASE WHEN ${orgSettings.requestsDate} = ${day} THEN ${orgSettings.requests} ELSE 0 END FROM ${orgSettings} WHERE ${orgSettings.orgId} = ${orgId}), 0)`;
  const cap = sql`(SELECT 2 * total(${requestsOf(sql.identifier("platform"), sql.identifier("handle"))}) + ${PAGES_PER_ACCOUNT} * count(*) + ${BUDGET_SLACK} + ${HISTORY_PAGES_PER_DAY} FROM ${profiles} AS others WHERE others.org_id = ${orgId} AND others.paused = 0)`;
  const current = sql`coalesce((SELECT ${orgSettings.requestsDate} FROM ${orgSettings} WHERE ${orgSettings.orgId} = ${orgId}), '') <= ${day}`;
  return { spent, cap, current };
}

/**
 * Takes a profile for today's read and reserves its
 * requests, in one transaction: the claim holds only within the budget, and
 * the reservation only with the claim. The claim's token, the time plus a
 * random part, is what the read's writes check. It applies only while the
 * profile is as it was read here, so a racing claim leaves it alone.
 */
async function claim(
  orgId: string,
  profileId: string,
  now: Date,
): Promise<Claim | null> {
  const row = await claimRow(orgId, profileId);
  if (!row || !isClaimable(row, now)) return null;
  return reserve(orgId, profileId, now, row, notTriedOn(utcDate(now)));
}

interface Claim {
  profile: Profile;
  prior: ClaimRow;
}

const claimRow = async (orgId: string, profileId: string) =>
  (
    await db
      .select({
        paused: profiles.paused,
        lastAttemptAt: profiles.lastAttemptAt,
        triedOn,
        claimedAt,
      })
      .from(profiles)
      .where(and(eq(profiles.orgId, orgId), eq(profiles.id, profileId)))
  )[0];

/**
 * The claim itself: the profile's token, its requests reserved from the
 * day's budget and its handle marked tried today, at this time, in one
 * transaction that applies only while the profile is as `row` saw it and
 * `guard` holds.
 */
async function reserve(
  orgId: string,
  profileId: string,
  now: Date,
  row: ClaimRow,
  guard: SQL | undefined,
): Promise<Claim | null> {
  const day = utcDate(now);
  const token = `${now.toISOString()}~${crypto.randomUUID().slice(0, 8)}`;
  const { spent, cap, current } = budgetOf(orgId, day);
  const cost = requestsOf(profiles.platform, profiles.handle);
  const claimedHere = and(
    eq(profiles.orgId, orgId),
    eq(profiles.id, profileId),
    eq(profiles.lastAttemptAt, token),
  );
  const unchanged = row.lastAttemptAt
    ? eq(profiles.lastAttemptAt, row.lastAttemptAt)
    : isNull(profiles.lastAttemptAt);
  const [, claimed] = await db.batch([
    db.insert(orgSettings).values({ orgId }).onConflictDoNothing(),
    db
      .update(profiles)
      .set({ lastAttemptAt: token })
      .where(
        and(
          eq(profiles.orgId, orgId),
          eq(profiles.id, profileId),
          notPaused,
          unchanged,
          sql`${spent} + ${cost} <= ${cap}`,
          current,
          guard,
        ),
      )
      .returning(),
    db
      .update(orgSettings)
      .set({
        requests: sql`CASE WHEN ${orgSettings.requestsDate} = ${day} THEN ${orgSettings.requests} ELSE 0 END
          + (SELECT ${cost} FROM ${profiles} WHERE ${claimedHere})`,
        requestsDate: day,
      })
      .where(
        and(
          eq(orgSettings.orgId, orgId),
          exists(
            db.select({ id: profiles.id }).from(profiles).where(claimedHere),
          ),
        ),
      ),
    db
      .insert(readAttempts)
      .select((qb) =>
        qb
          .select(
            selected({
              orgId: profiles.orgId,
              platform: profiles.platform,
              handle: profiles.handle,
              date: day,
              claimedAt: now.toISOString(),
            }),
          )
          .from(profiles)
          .where(claimedHere),
      )
      .onConflictDoUpdate({
        target: [
          readAttempts.orgId,
          readAttempts.platform,
          readAttempts.handle,
        ],
        set: excluded(readAttempts, ["date", "claimedAt"]),
      }),
  ]);
  return claimed[0] ? { profile: claimed[0], prior: row } : null;
}

async function skipReason(
  orgId: string,
  profileId: string,
  now: Date,
): Promise<SkipReason> {
  const row = await claimRow(orgId, profileId);
  if (!row) return "changed";
  if (row.paused) return "paused";
  return isClaimable(row, now) ? "budget" : "readToday";
}

/** Gives back what was reserved and never sent, so the day's count is what went out. */
function release(orgId: string, day: string, unsent: number) {
  return db
    .update(orgSettings)
    .set({ requests: sql`max(0, ${orgSettings.requests} - ${unsent})` })
    .where(
      and(eq(orgSettings.orgId, orgId), eq(orgSettings.requestsDate, day)),
    );
}

type HandleOf = Pick<Profile, "orgId" | "platform" | "handle">;

const historyOf = ({ orgId, platform, handle }: HandleOf) =>
  and(
    eq(handleHistory.orgId, orgId),
    eq(handleHistory.platform, platform),
    eq(handleHistory.handle, handle),
  );

/** A handle's history: pages of its posts, or of its replies on X. */
type HistoryKind = "pages" | "replyPages";

const historyPages = ({ platform }: HandleOf, kind: HistoryKind) => {
  const spec = PLATFORM_SPECS[platform];
  return Math.floor(
    kind === "pages"
      ? HISTORY_USD / spec.usdPerPage
      : REPLIES_HISTORY_USD / spec.usdPerReplyPage!,
  );
};

/**
 * Counts a page of history against the handle's cap before it is sent, so
 * no reader, step retry or race takes the handle past it; false once it has.
 */
async function reserveHistoryPage(
  handle: HandleOf,
  kind: HistoryKind = "pages",
): Promise<boolean> {
  const column = handleHistory[kind];
  const [, taken] = await db.batch([
    db
      .insert(handleHistory)
      .values({ ...handle, pages: 0 })
      .onConflictDoNothing(),
    db
      .update(handleHistory)
      .set({ [kind]: sql`${column} + 1` })
      .where(
        and(historyOf(handle), sql`${column} < ${historyPages(handle, kind)}`),
      )
      .returning({ pages: column }),
  ]);
  return taken.length > 0;
}

/** Gives back a page of history that was never sent. */
const releaseHistoryPage = (handle: HandleOf, kind: HistoryKind = "pages") =>
  db
    .update(handleHistory)
    .set({ [kind]: sql`max(0, ${handleHistory[kind]} - 1)` })
    .where(historyOf(handle));

/**
 * Reads one claimed profile and stores today's numbers. Every write applies
 * only while the profile still has this claim and the handle it was read
 * with: a read that finishes after the handle was changed writes nothing.
 * Once `halt.reason` says why the run stopped, set as soon as an answer no
 * account can get past comes back, no request goes out: a read that sent
 * none gives its claim back, and one stopped before its posts keeps the
 * profile it paid for.
 */
async function snapshotProfile(
  source: Source,
  { profile, prior }: Claim,
  now: Date,
  /** Why the run stopped; `limited` when it was a rate limit, which a short wait gets past. */
  halt: { reason: string | null; limited?: boolean },
  /** No page of posts goes out after this (epoch ms). */
  pagingUntil = Date.now() + PAGING_MS,
  /** Requests still out at this time (epoch ms) are aborted, so the read can store what it has. */
  hardStop = Infinity,
): Promise<ReadResult> {
  const reserved = readPlan(profile.platform, profile.handle).requests;
  const day = utcDate(now);
  let requests = 0;
  let billed = 0;
  const counted: typeof fetch = async (input, init) => {
    if (halt.reason)
      throw new ScrapeError(
        "The run stopped before they were sent. Next try: tomorrow.",
        "stop",
        true,
      );
    const left = hardStop - Date.now();
    if (left <= 0)
      throw new ScrapeError(
        "Time ran out before they were sent. Next try: tomorrow.",
        "transient",
        true,
      );
    requests += 1;
    // One without an answer may still have been paid for.
    billed += 1;
    const response = await source.fetch(
      input,
      Number.isFinite(left)
        ? {
            ...init,
            signal: init?.signal
              ? AbortSignal.any([init.signal, AbortSignal.timeout(left)])
              : AbortSignal.timeout(left),
          }
        : init,
    );
    if (!charged(response.status)) billed -= 1;
    if (!halt.reason) {
      const stop = stopFor(response);
      halt.reason = stop?.message ?? null;
      halt.limited = stop?.retryAfter != null;
    }
    return response;
  };
  const still = and(
    eq(profiles.orgId, profile.orgId),
    eq(profiles.id, profile.id),
    eq(profiles.handle, profile.handle),
    eq(profiles.lastAttemptAt, profile.lastAttemptAt!),
  );
  const claimed = sql`EXISTS (SELECT 1 FROM ${profiles} WHERE ${still})`;
  const handleTried = and(
    eq(readAttempts.orgId, profile.orgId),
    eq(readAttempts.platform, profile.platform),
    eq(readAttempts.handle, profile.handle),
    eq(readAttempts.date, day),
    claimed,
  );
  const giveBackDay = () =>
    prior.triedOn && prior.claimedAt
      ? db
          .update(readAttempts)
          .set({ date: prior.triedOn, claimedAt: prior.claimedAt })
          .where(handleTried)
      : db.delete(readAttempts).where(handleTried);
  const stillClaimed = async () =>
    (await db.select({ id: profiles.id }).from(profiles).where(still)).length >
    0;
  const postsFailed = (message: string) =>
    `Read the profile, not its posts: ${message}`;
  // A request treg charged for is the day's attempt, whatever came back; with
  // none, the day is left to a later read.
  const fail = async (error: ScrapeError): Promise<ReadResult> => {
    // The answer's own words: a Gateway refusal says how to set it up.
    if (error.kind === "stop" && !error.unsent) halt.reason = error.message;
    const { message, kind } = error;
    const update = db
      .update(profiles)
      .set({
        ...(requests ? { lastError: message } : {}),
        ...(billed
          ? { paused: kind === "missing" }
          : { lastAttemptAt: prior.lastAttemptAt }),
      })
      .where(still)
      .returning({ id: profiles.id });
    const released = release(profile.orgId, day, reserved - billed);
    // The day goes back while the claim still holds, before the update undoes it.
    const updated = billed
      ? (await db.batch([update, released]))[0]
      : (await db.batch([giveBackDay(), update, released]))[1];
    if (!updated.length && kind !== "stop")
      return { ok: true, requests, skipped: "changed" };
    return {
      ok: false,
      requests,
      error: message,
      kind,
      retryAfter: error.retryAfter,
    };
  };
  let scrape;
  try {
    scrape = await scrapeProfile(
      counted,
      profile.platform,
      profile.handle,
      stillClaimed,
    );
  } catch (error) {
    return fail(unknownFailure(profile, error));
  }
  const { postsError } = scrape;
  if (postsError?.kind === "stop" && !postsError.unsent)
    halt.reason = postsError.message;
  const cutoff = new Date(
    now.getTime() - POSTS_WINDOW_DAYS * 86_400_000,
  ).toISOString();
  const read = withoutPinned(scrape.posts);
  let paged = 0;
  const boughtBefore =
    (
      await db
        .select({ pages: handleHistory.pages })
        .from(handleHistory)
        .where(
          and(
            eq(handleHistory.orgId, profile.orgId),
            eq(handleHistory.platform, profile.platform),
            eq(handleHistory.handle, profile.handle),
          ),
        )
    )[0]?.pages ?? 0;
  let historyCursor = profile.historyCursor;
  /** The history workflow is reading older posts: this read leaves them, and the cursor, to it. */
  const backfilling = isBackfilling(profile.backfillAt, now);
  let catchUpUntil = profile.catchUpUntil;
  /** Set when paging stopped before its end: out of time, out of budget, a failure or the run's stop. */
  let cutShort = false;
  /** A refusal (401, 402, 403, 429) to a page of posts: the read stores what it has, then fails. */
  let refusal = null as ScrapeError | null;
  const { cap } = budgetOf(profile.orgId, day);
  const reservePage = async () =>
    (
      await db
        .update(orgSettings)
        .set({ requests: sql`${orgSettings.requests} + 1` })
        .where(
          and(
            eq(orgSettings.orgId, profile.orgId),
            eq(orgSettings.requestsDate, day),
            sql`${orgSettings.requests} + 1 <= ${cap}`,
            claimed,
          ),
        )
        .returning({ orgId: orgSettings.orgId })
    ).length > 0;
  /** Reads an older page of posts; the cursor after it, or null once it reaches `until`. */
  const olderPosts = async (cursor: string, until: string) => {
    const page = await scrapeOlderPosts(
      counted,
      profile.platform,
      profile.handle,
      cursor,
    );
    read.push(...withoutPinned(page.posts));
    return endsBy(page.posts, until, page.next) ? null : page.next;
  };
  const readReplies: ReplyStats[] = [];
  /** And of replies, `cursor` null for the newest; dated by all of the account's own entries, so one that rarely replies to others pages no further. */
  /** How far back the replies paged so far reach. */
  let repliesReach: string | null = null;
  const olderReplies = async (cursor: string | null, until: string) => {
    const page = await scrapeReplies(counted, profile.handle, cursor);
    readReplies.push(...page.replies);
    repliesReach = page.oldest ?? repliesReach;
    return !page.oldest || page.oldest <= until ? null : page.next;
  };
  /**
   * Pages from `cursor` until a page ends at or before `until`, at most
   * `limit` of them; the cursor where it stopped short, or null. Pages of
   * history also count against the handle's cap, which ends them.
   */
  const pageBack = async (
    cursor: string | null,
    until: string,
    limit: number,
    history = false,
    kind: HistoryKind = "pages",
  ) => {
    const older = kind === "pages" ? olderPosts : olderReplies;
    cutShort = false;
    const visited = new Set<string>();
    for (let pages = 0; cursor && pages < limit; pages++) {
      if (Date.now() > pagingUntil || halt.reason || !(await reservePage())) {
        cutShort = true;
        return cursor;
      }
      // The handle's cap is reached: the cursor stays as it is, so a page
      // another reader has in flight still lands.
      if (history && !(await reserveHistoryPage(profile, kind))) {
        await release(profile.orgId, day, 1);
        return cursor;
      }
      visited.add(cursor);
      let next;
      try {
        next = await older(cursor, until);
      } catch (error) {
        const failure = unknownFailure(profile, error);
        if (failure.unsent) {
          await release(profile.orgId, day, 1);
          if (history) await releaseHistoryPage(profile, kind);
        } else paged += 1;
        if (failure.kind === "stop" && !failure.unsent) {
          halt.reason = failure.message;
          // Only posts that failed fail the read.
          if (kind === "pages") refusal = failure;
        }
        cutShort = true;
        return cursor;
      }
      paged += 1;
      if (!next) return null;
      // A cursor seen before would page in a circle: a history stops short
      // of the cutoff there, so it isn't taken as read back to it.
      if (visited.has(next)) return history ? cursor : null;
      cursor = next;
    }
    return cursor;
  };
  let repliesReadAt = profile.repliesReadAt;
  let repliesCursor = profile.repliesCursor;
  let repliesFrom = profile.repliesFrom;
  /**
   * Reads the newest page of replies, one of the read's own requests, then
   * pages back as pageBack does; whether the newest page came, and the
   * cursor where it stopped short.
   */
  const newestReplies = async (
    until: string,
    limit: number,
    history: boolean,
  ) => {
    cutShort = false;
    // A read whose account changed meanwhile stores nothing: it buys nothing more.
    if (!(await stillClaimed())) return { came: false, left: null };
    let next;
    try {
      next = await olderReplies(null, until);
    } catch (error) {
      const failure = unknownFailure(profile, error);
      if (failure.kind === "stop" && !failure.unsent)
        halt.reason = failure.message;
      cutShort = true;
      return { came: false, left: null };
    }
    const left =
      next && (await pageBack(next, until, limit - 1, history, "replyPages"));
    return { came: true, left };
  };
  const readsReplies = !!PLATFORM_SPECS[profile.platform].usdPerReplyPage;
  // An X account's first replies go back to the cutoff before its older
  // posts, which the history workflow goes on with.
  if (readsReplies && !profile.repliesReadAt) {
    const { came, left } = await newestReplies(cutoff, Infinity, true);
    if (came) {
      repliesReadAt = now.toISOString();
      repliesFrom = left ? (repliesReach ?? repliesReadAt) : cutoff;
      repliesCursor = left;
    }
  }
  if (!postsError) {
    const newest = (
      await db
        .select({ at: sql<string | null>`max(${posts.publishedAt})` })
        .from(posts)
        .where(eq(posts.profileId, profile.id))
    )[0]?.at;
    const first = (until: string) =>
      endsBy(scrape.posts, until, scrape.next) ? null : scrape.next;
    if (!newest) {
      // Nothing dated stored yet. A history never started (a first read,
      // or one whose posts failed) starts now, within what the handle has
      // left of its cap; one started before (an account that only reposts,
      // say) goes on from where it stopped, never over again.
      const fresh =
        !profile.lastSnapshotAt || (!historyCursor && !boughtBefore);
      if (fresh || !backfilling)
        historyCursor = await pageBack(
          fresh ? first(cutoff) : historyCursor,
          cutoff,
          Infinity,
          true,
        );
    } else {
      // A catch-up that stopped short before reaches back to where it began,
      // so the posts it missed come now; one that hit its page limit gives up.
      const pending =
        catchUpUntil && catchUpUntil < newest ? catchUpUntil : newest;
      const until = pending > cutoff ? pending : cutoff;
      const left = await pageBack(first(until), until, CATCH_UP_PAGES);
      catchUpUntil = left && cutShort ? until : null;
      if (!backfilling)
        historyCursor = await pageBack(historyCursor, cutoff, Infinity, true);
    }
  }
  // No older posts left to read: they're known back to the cutoff. A personal
  // LinkedIn profile's endpoint stops at its 20 newest posts: without older
  // ones, they're only known back to the oldest post it returned.
  const oldest = newestFirst(read).at(-1)?.publishedAt;
  const postsFrom =
    !postsError && !backfilling && !historyCursor
      ? isLinkedinPerson(profile.handle) && oldest && oldest > cutoff
        ? oldest
        : cutoff
      : null;
  // Later reads read new posts first, then replies back to where the last
  // read began; one cut short gets there next time.
  if (readsReplies && profile.repliesReadAt) {
    const until =
      profile.repliesReadAt > cutoff ? profile.repliesReadAt : cutoff;
    const { came, left } = await newestReplies(until, CATCH_UP_PAGES, false);
    if (came && !(left && cutShort)) repliesReadAt = now.toISOString();
    if (repliesCursor && !backfilling) {
      repliesReach = null;
      repliesCursor = await pageBack(
        repliesCursor,
        cutoff,
        Infinity,
        true,
        "replyPages",
      );
      if (!repliesCursor) repliesFrom = cutoff;
      else if (repliesReach) repliesFrom = repliesReach;
    }
  }
  const seen = new Set<string>();
  const kept = newestFirst(read).filter(
    (post) => !seen.has(post.postId) && !!seen.add(post.postId),
  );
  const stats = scrape.profile;
  // A first read whose posts met a rate limit, a timeout, a 5xx or the run's
  // stop leaves them to the history workflow, which waits and reads them.
  // An answer without the expected data was paid for: it isn't bought again.
  const later = (error: ScrapeError | null) =>
    !!error &&
    (error.retryAfter !== null ||
      error.retryable ||
      (error.unsent && (!!halt.limited || error.kind === "transient")));
  const handOff =
    !profile.lastSnapshotAt && (later(postsError) || later(refusal));
  const postsMessage =
    postsError && !handOff ? postsFailed(postsError.message) : null;
  const [updated] = await db.batch([
    db
      .update(profiles)
      .set({
        displayName: stats.displayName ?? profile.displayName,
        avatarUrl: stats.avatarUrl ?? profile.avatarUrl,
        lastSnapshotAt: now.toISOString(),
        // A first read that left older posts hands them to the workflow,
        // which starts within a quarter of a minute: the page shows it now.
        ...(!profile.lastSnapshotAt && (historyCursor || handOff)
          ? { backfillAt: now.toISOString() }
          : {}),
        // Unless the history workflow moved it on meanwhile.
        historyCursor: sql`CASE WHEN ${profiles.historyCursor} IS ${profile.historyCursor} THEN ${historyCursor} ELSE ${profiles.historyCursor} END`,
        postsFrom: sql`COALESCE(${profiles.postsFrom}, CASE WHEN ${profiles.historyCursor} IS ${profile.historyCursor} THEN ${postsFrom} END)`,
        catchUpUntil,
        repliesReadAt,
        repliesCursor,
        repliesFrom,
        lastError: handOff
          ? null
          : (postsMessage ?? (refusal && postsFailed(refusal.message))),
      })
      .where(still)
      .returning({ id: profiles.id }),
    // Each INSERT … SELECT names every column; drizzle checks them against the table.
    db
      .insert(profileSnapshots)
      .select((qb) =>
        qb
          .select(
            selected({
              profileId: profile.id,
              date: day,
              followers: stats.followers,
              postsCount: stats.postsCount,
              postsRead: postsError ? 0 : 1,
            }),
          )
          .from(sql`(SELECT 1)`)
          .where(claimed),
      )
      .onConflictDoUpdate({
        target: [profileSnapshots.profileId, profileSnapshots.date],
        set: {
          ...excluded(profileSnapshots, ["followers", "postsCount"]),
          // A later read that day whose posts failed keeps the posts the first one read.
          postsRead: sql`max(${profileSnapshots.postsRead}, excluded.posts_read)`,
        },
      }),
    ...storePosts(profile.id, day, kept, claimed),
    ...storeReplies(profile.id, readReplies, claimed),
    // The day's count keeps only what treg charged for.
    release(profile.orgId, day, reserved - (billed - paged)),
  ]);
  if (!updated.length && postsError?.kind !== "stop")
    return { ok: true, requests, skipped: "changed" };
  if (handOff) return { ok: true, requests, posts: kept.length };
  // The profile exists: a missing posts list isn't a missing account.
  if (postsError) {
    return {
      ok: false,
      requests,
      error: postsMessage!,
      kind: postsError.kind === "missing" ? "account" : postsError.kind,
    };
  }
  // What it read is stored; the refusal stops the run and shows on the account.
  if (refusal)
    return {
      ok: false,
      requests,
      error: postsFailed(refusal.message),
      kind: "stop",
    };
  return { ok: true, requests, posts: kept.length };
}

function unknownFailure(profile: Profile, error: unknown): ScrapeError {
  if (error instanceof ScrapeError) return error;
  console.error("read failed", profile.id, error);
  return new ScrapeError(
    "Couldn't read this account. Next try: tomorrow.",
    "transient",
  );
}

interface ReadReport {
  read: number;
  failed: number;
  skipped: number;
  requests: number;
  /** Left unread: the run stopped or ran out of time. */
  remaining: number;
  /** Why the run stopped before reading everything, when it did. */
  stopped: string | null;
  /** What each profile's read did, by id. */
  results: Record<string, ReadResult>;
}

/**
 * Reads the organization's profiles `concurrency` at a time, through the
 * source `open` returns; a source that can't be opened (no key) reads none.
 * Starts no read, and sends no page of posts, after `deadline` (epoch ms),
 * and no read once the run stopped.
 */
export async function readMany(
  open: () => Promise<Source>,
  orgId: string,
  profileIds: string[],
  {
    clock = () => new Date(),
    concurrency = 1,
    deadline = Infinity,
    hardStop = Infinity,
    pagingMs = PAGING_MS,
  } = {},
): Promise<ReadReport> {
  const report: ReadReport = {
    read: 0,
    failed: 0,
    skipped: 0,
    requests: 0,
    remaining: 0,
    stopped: null,
    results: {},
  };
  if (!profileIds.length) return report;
  let source: Source;
  try {
    source = await open();
  } catch (error) {
    if (!(error instanceof ScrapeError)) throw error;
    return { ...report, remaining: profileIds.length, stopped: error.message };
  }
  const queue = [...profileIds];
  let transientInRow = 0;
  const halt = { reason: null as string | null };
  /** Ends the run; after a failure, reads still running send nothing more either. */
  const stop = (reason: string, failed = true) => {
    report.stopped ??= reason;
    if (failed) halt.reason ??= reason;
    report.remaining += queue.length;
    queue.length = 0;
  };
  const worker = async () => {
    for (let id = queue.shift(); id; id = queue.shift()) {
      // A refusal in another read: claiming more would only give them back.
      if (halt.reason) {
        queue.unshift(id);
        stop(halt.reason);
        return;
      }
      if (Date.now() > deadline) {
        queue.unshift(id);
        stop("Time ran out. The rest is read at the next daily read.", false);
        return;
      }
      const now = clock();
      let result: ReadResult;
      try {
        const claimed = await claim(orgId, id, now);
        result = claimed
          ? await snapshotProfile(
              source,
              claimed,
              now,
              halt,
              Math.min(Date.now() + pagingMs, deadline),
              hardStop,
            )
          : {
              ok: true,
              requests: 0,
              skipped: await skipReason(orgId, id, now),
            };
      } catch (error) {
        console.error("read failed", id, error);
        result = {
          ok: false,
          requests: 0,
          error: "Couldn't save this read. Next try: tomorrow.",
          kind: "transient",
        };
      }
      if (!result.ok && result.kind === "stop" && !result.requests) {
        report.remaining += 1;
        continue;
      }
      report.results[id] = result;
      report.requests += result.requests;
      if (!result.ok) {
        report.failed += 1;
        transientInRow = result.kind === "transient" ? transientInRow + 1 : 0;
        if (result.kind === "stop") stop(result.error);
        else if (transientInRow >= TRANSIENT_FAILURES_TO_STOP)
          stop(
            `${TRANSIENT_FAILURES_TO_STOP} reads in a row failed: ${result.error}`,
          );
      } else if ("skipped" in result) {
        report.skipped += 1;
      } else {
        report.read += 1;
        transientInRow = 0;
      }
    }
  };
  await Promise.all(Array.from({ length: concurrency }, worker));
  // A read stopped before its posts may finish first; the refusal says why.
  report.stopped = halt.reason ?? report.stopped;
  return report;
}

/** One profile's read, or why there was none. */
export async function readOne(
  open: () => Promise<Source>,
  orgId: string,
  profileId: string,
): Promise<
  { ok: true; posts?: number; skipped?: string } | { ok: false; error: string }
> {
  const { results, stopped } = await readMany(open, orgId, [profileId]);
  const result = results[profileId];
  if (!result) return { ok: false, error: stopped ?? "Not read." };
  if (!result.ok) return { ok: false, error: result.error };
  return "skipped" in result
    ? { ok: true, skipped: SKIP_REASONS[result.skipped] }
    : { ok: true, posts: result.posts };
}

const REFRESH_REFUSALS = {
  paused: SKIP_REASONS.paused,
  recent: "Read less than an hour ago.",
  budget:
    "Not refreshed: today's request budget is used up. The next read is tomorrow at 06:00 UTC.",
  changed: SKIP_REASONS.changed,
} as const;

const nextRefresh = (row: ClaimRow, now: Date) => {
  const next = row.claimedAt ? Date.parse(row.claimedAt) + REFRESH_GAP_MS : 0;
  return next > now.getTime() ? new Date(next).toISOString() : null;
};

/** When the profile can be refreshed again; null when it can now. */
export async function nextRefreshAt(
  orgId: string,
  profileId: string,
  now = new Date(),
) {
  const row = await claimRow(orgId, profileId);
  return row ? nextRefresh(row, now) : null;
}

/**
 * Refresh now: a full read of one profile that replaces today's numbers, an
 * hour or more after its handle's last read of any kind, so never over a read
 * still running, from the same daily budget. Before the day's read it is the
 * day's read. Its time is taken once the source is open,
 * so it counts on the day its requests go out.
 */
export async function refreshOne(
  open: () => Promise<Source>,
  orgId: string,
  profileId: string,
  clock = () => new Date(),
): Promise<{ ok: true; posts: number } | { ok: false; error: string }> {
  let source: Source;
  try {
    source = await open();
  } catch (error) {
    if (!(error instanceof ScrapeError)) throw error;
    return { ok: false, error: error.message };
  }
  const now = clock();
  const row = await claimRow(orgId, profileId);
  const refusal = (reason: keyof typeof REFRESH_REFUSALS) => ({
    ok: false as const,
    error: REFRESH_REFUSALS[reason],
  });
  if (!row) return refusal("changed");
  if (row.paused) return refusal("paused");
  if (nextRefresh(row, now)) return refusal("recent");
  const hourAgo = new Date(now.getTime() - REFRESH_GAP_MS).toISOString();
  const daysRead = isClaimable(row, now);
  const claimed = await reserve(
    orgId,
    profileId,
    now,
    row,
    and(
      sql`coalesce(${claimedAt}, '') <= ${hourAgo}`,
      daysRead ? notTriedOn(utcDate(now)) : undefined,
    ),
  );
  if (!claimed) {
    const latest = await claimRow(orgId, profileId);
    return refusal(
      !latest ? "changed" : nextRefresh(latest, now) ? "recent" : "budget",
    );
  }
  const result = await snapshotProfile(source, claimed, now, {
    reason: null,
  });
  if (!result.ok) return { ok: false, error: result.error };
  return "skipped" in result
    ? refusal("changed")
    : { ok: true, posts: result.posts };
}

/** Whether the history workflow is reading the account's older posts now. */
export const isBackfilling = (backfillAt: string | null, now: Date) =>
  !!backfillAt && now.getTime() - Date.parse(backfillAt) < BACKFILL_FRESH_MS;

/** What one history step did, for the workflow to go on or end. */
export type HistoryStep =
  /** The account's first read hasn't stored yet. */
  | { state: "waiting" }
  | { state: "more"; pages: number }
  /** A page failed for now (a 5xx, a timeout, a rate limit): a later step tries it again. */
  | { state: "retry"; pages: number; reason: string; waitSeconds: number }
  | { state: "done"; pages: number }
  /** Out of the day's budget, or a refusal: the daily read goes on from the cursor. */
  | { state: "stopped"; pages: number; reason: string };

/**
 * One step of reading an account's older replies, then its older posts,
 * after its first read: pages back from its cursors for `pagingMs`, within
 * the handle's caps and the day's budget, and stores what it read. Safe to run
 * again: it starts from the stored cursor and stores only while the account
 * still has that cursor and handle. Each step leaves a heartbeat in
 * `backfillAt` that keeps daily reads off the history; the last clears it.
 */
export async function readHistory(
  open: () => Promise<Source>,
  orgId: string,
  profileId: string,
  {
    clock = () => new Date(),
    pagingMs = HISTORY_STEP_MS,
    /** The handle the workflow started for: a step after an edit does nothing. */
    handle = null as string | null,
  } = {},
): Promise<HistoryStep> {
  const now = clock();
  const [profile] = await db
    .select()
    .from(profiles)
    .where(and(eq(profiles.orgId, orgId), eq(profiles.id, profileId)));
  if (!profile || profile.paused || (handle && profile.handle !== handle))
    return { state: "done", pages: 0 };
  // The last read was refused or failed: the next daily read goes on.
  if (profile.lastError) return { state: "done", pages: 0 };
  if (!profile.lastSnapshotAt) return { state: "waiting" };
  const start = profile.historyCursor;
  // A first read handed its posts over: the newest page comes first.
  let newest =
    !start &&
    isBackfilling(profile.backfillAt, now) &&
    !(
      await db
        .select({ id: posts.postId })
        .from(posts)
        .where(eq(posts.profileId, profileId))
        .limit(1)
    ).length;
  const same = and(
    eq(profiles.orgId, orgId),
    eq(profiles.id, profileId),
    eq(profiles.handle, profile.handle),
    start ? eq(profiles.historyCursor, start) : isNull(profiles.historyCursor),
  );
  const finish = async (step: HistoryStep) => {
    await db.update(profiles).set({ backfillAt: null }).where(same);
    return step;
  };
  if (!start && !newest && !profile.repliesCursor)
    return finish({ state: "done", pages: 0 });
  let source: Source;
  try {
    source = await open();
  } catch (error) {
    if (!(error instanceof ScrapeError)) throw error;
    return finish({ state: "stopped", pages: 0, reason: error.message });
  }
  await db.update(profiles).set({ backfillAt: now.toISOString() }).where(same);
  const day = utcDate(now);
  const { cap } = budgetOf(orgId, day);
  const account = sql`EXISTS (SELECT 1 FROM ${profiles} WHERE ${and(same, notPaused)})`;
  const reservePage = async () =>
    (
      await db
        .update(orgSettings)
        .set({ requests: sql`${orgSettings.requests} + 1` })
        .where(
          and(
            eq(orgSettings.orgId, orgId),
            eq(orgSettings.requestsDate, day),
            sql`${orgSettings.requests} + 1 <= ${cap}`,
            account,
          ),
        )
        .returning({ orgId: orgSettings.orgId })
    ).length > 0;
  const cutoff = new Date(
    now.getTime() - POSTS_WINDOW_DAYS * 86_400_000,
  ).toISOString();
  const until = Date.now() + pagingMs;
  const read: PostStats[] = [];
  let cursor: string | null = start;
  let pages = 0;
  let stopped: string | null = null;
  let failed = null as ScrapeError | null;
  let capped = false;
  let readNewest = false;
  let circled = false;
  const visited = new Set<string>();
  /** A fetch that notes an answer treg didn't charge for, whose reservations go back. */
  const watched = () => {
    const seen = { uncharged: false };
    const fetcher: typeof fetch = async (input, init) => {
      const response = await source.fetch(input, init);
      if (!charged(response.status)) seen.uncharged = true;
      return response;
    };
    return { fetcher, seen };
  };
  /** What a page that failed leaves: its reservations back when nothing was charged, and why it stopped. */
  const pageFailed = async (
    error: unknown,
    uncharged: boolean,
    kind: HistoryKind | null,
  ) => {
    const failure = unknownFailure(profile, error);
    if (!failure.unsent) pages += 1;
    if (failure.unsent || uncharged) {
      await release(orgId, day, 1);
      if (kind) await releaseHistoryPage(profile, kind);
    }
    // A failure for now (a 5xx, a timeout, a rate limit) is tried again;
    // any other ends the history for now, and the daily read goes on.
    if (failure.kind === "transient" || failure.retryAfter !== null)
      failed = failure;
    else stopped = failure.message;
  };
  // An X account's replies first: they're fewer, and the Replies tile waits on them.
  let repliesCursor = profile.repliesCursor;
  let repliesFrom = profile.repliesFrom;
  let repliesEnded = false;
  const readReplies: ReplyStats[] = [];
  const repliesVisited = new Set<string>();
  while (repliesCursor && Date.now() < until && utcDate(clock()) === day) {
    if (!(await reservePage())) {
      stopped =
        "Today's request budget is used up. Older posts go on tomorrow.";
      break;
    }
    if (!(await reserveHistoryPage(profile, "replyPages"))) {
      await release(orgId, day, 1);
      repliesEnded = true;
      break;
    }
    repliesVisited.add(repliesCursor);
    const { fetcher, seen } = watched();
    let page;
    try {
      page = await scrapeReplies(fetcher, profile.handle, repliesCursor);
    } catch (error) {
      await pageFailed(error, seen.uncharged, "replyPages");
      break;
    }
    pages += 1;
    readReplies.push(...page.replies);
    const next =
      !page.oldest || page.oldest <= cutoff ? null : (page.next ?? null);
    if (!next) {
      repliesCursor = null;
      repliesFrom = cutoff;
    } else if (repliesVisited.has(next)) {
      // A cursor seen before would page in a circle: the replies stop short there.
      repliesEnded = true;
      break;
    } else {
      repliesCursor = next;
      repliesFrom = page.oldest ?? repliesFrom;
    }
  }
  // A step that reaches midnight UTC stops: the new day has its own budget.
  while (
    (cursor || newest) &&
    !stopped &&
    !failed &&
    Date.now() < until &&
    utcDate(clock()) === day
  ) {
    if (!(await reservePage())) {
      stopped =
        "Today's request budget is used up. Older posts go on tomorrow.";
      break;
    }
    // The newest page is the first read's own, not history.
    if (cursor && !(await reserveHistoryPage(profile))) {
      await release(orgId, day, 1);
      capped = true;
      break;
    }
    if (cursor) visited.add(cursor);
    let page;
    const { fetcher, seen } = watched();
    try {
      page = cursor
        ? await scrapeOlderPosts(
            fetcher,
            profile.platform,
            profile.handle,
            cursor,
          )
        : await scrapeNewestPosts(fetcher, profile.platform, profile.handle);
    } catch (error) {
      await pageFailed(error, seen.uncharged, cursor ? "pages" : null);
      break;
    }
    pages += 1;
    readNewest ||= newest;
    newest = false;
    read.push(...withoutPinned(page.posts));
    if (endsBy(page.posts, cutoff, page.next)) cursor = null;
    // A cursor seen before would page in a circle: the history stops short
    // of the cutoff there.
    else if (visited.has(page.next!)) {
      circled = true;
      break;
    } else cursor = page.next;
  }
  const seen = new Set<string>();
  const kept = newestFirst(read).filter(
    (post) => !seen.has(post.postId) && !!seen.add(post.postId),
  );
  const postsLeft = !!(cursor || newest) && !capped && !circled;
  const repliesLeft = !!repliesCursor && !repliesEnded;
  const ended = !!stopped || (!postsLeft && !repliesLeft);
  // The posts while the account still has the cursor they were read from,
  // then the cursor moves on.
  const move = db
    .update(profiles)
    .set({
      historyCursor: cursor,
      postsFrom: sql`COALESCE(${profiles.postsFrom}, ${cursor || newest ? null : cutoff})`,
      backfillAt: ended ? null : now.toISOString(),
      // Unless a read moved the replies on meanwhile.
      repliesCursor: sql`CASE WHEN ${profiles.repliesCursor} IS ${profile.repliesCursor} THEN ${repliesCursor} ELSE ${profiles.repliesCursor} END`,
      repliesFrom: sql`CASE WHEN ${profiles.repliesCursor} IS ${profile.repliesCursor} THEN ${repliesFrom} ELSE ${profiles.repliesFrom} END`,
    })
    .where(same)
    .returning({ id: profiles.id });
  const store = [
    ...storePosts(profileId, day, kept, account),
    ...storeReplies(profileId, readReplies, account),
  ];
  // The first read's day now has its posts.
  if (readNewest)
    store.push(
      db
        .update(profileSnapshots)
        .set({ postsRead: true })
        .where(
          and(
            eq(profileSnapshots.profileId, profileId),
            eq(
              profileSnapshots.date,
              utcDate(new Date(profile.lastSnapshotAt)),
            ),
            account,
          ),
        ) as unknown as (typeof store)[number],
    );
  const updated = (
    store.length
      ? (await db.batch([...store, move] as [typeof move])).at(-1)
      : await move
  ) as { id: string }[];
  // Another step or a new handle moved the account on: this one stops.
  if (!updated.length) return { state: "done", pages };
  if (stopped) return { state: "stopped", pages, reason: stopped };
  if (failed && (postsLeft || repliesLeft))
    return {
      state: "retry",
      pages,
      reason: failed.message,
      waitSeconds: failed.retryAfter ?? 30,
    };
  return postsLeft || repliesLeft
    ? { state: "more", pages }
    : { state: "done", pages };
}

/**
 * A new or re-handled account's first read, in its workflow, where no time
 * limit cuts a slow answer short. Nothing when it was read meanwhile or its
 * handle changed; whether the account has a read now, and if not, whether
 * trying again costs nothing more today.
 */
export async function readFirst(
  open: () => Promise<Source>,
  orgId: string,
  profileId: string,
  handle: string,
): Promise<{
  read: boolean;
  retry: boolean;
  /** A rate limit's wait, in seconds, before trying again. */
  waitSeconds: number;
  error: string | null;
}> {
  const current = async () =>
    (
      await db
        .select({ lastSnapshotAt: profiles.lastSnapshotAt })
        .from(profiles)
        .where(
          and(
            eq(profiles.orgId, orgId),
            eq(profiles.id, profileId),
            eq(profiles.handle, handle),
          ),
        )
    )[0];
  const before = await current();
  const none = { retry: false, waitSeconds: 0, error: null };
  if (!before) return { read: false, ...none };
  if (before.lastSnapshotAt) return { read: true, ...none };
  const { results, stopped } = await readMany(open, orgId, [profileId], {
    deadline: Date.now() + HISTORY_STEP_MS,
  });
  const result = results[profileId];
  const read = !!(await current())?.lastSnapshotAt;
  // An answer treg didn't charge for gave the day back: it can go again.
  const row = read ? null : await claimRow(orgId, profileId);
  const retry = !!row && isClaimable(row);
  // Its workflow tries again: the page goes on showing it as being read.
  if (retry)
    await db
      .update(profiles)
      .set({ lastError: null })
      .where(
        and(
          eq(profiles.orgId, orgId),
          eq(profiles.id, profileId),
          eq(profiles.handle, handle),
          isNull(profiles.lastSnapshotAt),
        ),
      );
  return {
    read,
    retry,
    waitSeconds: (result && !result.ok && result.retryAfter) || 0,
    error: result ? (result.ok ? null : result.error) : stopped,
  };
}

/** The cron has about 15 minutes; it starts no read after 10. Later runs that morning read what the first left unread. */
const DAILY_RUN_MS = 10 * 60_000;

/**
 * The daily run: each organization's claimable profiles, 3 at a time, one
 * organization after another, then post metrics past their use are deleted.
 */
export async function snapshotAll(
  sourceFor: (orgId: string) => () => Promise<Source>,
  { clock = () => new Date() } = {},
) {
  const deadline = Date.now() + DAILY_RUN_MS;
  const rows = await db
    .select({ id: profiles.id, orgId: profiles.orgId })
    .from(profiles)
    .where(and(notPaused, freshOn(clock())));
  const byOrg = new Map<string, string[]>();
  for (const row of rows)
    byOrg.set(row.orgId, [...(byOrg.get(row.orgId) ?? []), row.id]);
  const totals = {
    read: 0,
    failed: 0,
    skipped: 0,
    requests: 0,
    remaining: 0,
    stopped: [] as string[],
  };
  for (const [orgId, ids] of byOrg) {
    let report;
    try {
      report = await readMany(sourceFor(orgId), orgId, ids, {
        clock,
        concurrency: 3,
        deadline,
        pagingMs: DAILY_PAGING_MS,
      });
    } catch (error) {
      console.error("daily read failed", orgId, error);
      totals.stopped.push(`${orgId}: the read failed`);
      continue;
    }
    for (const key of [
      "read",
      "failed",
      "skipped",
      "requests",
      "remaining",
    ] as const)
      totals[key] += report[key];
    if (report.stopped) totals.stopped.push(`${orgId}: ${report.stopped}`);
  }
  await db.batch([
    db
      .delete(postSnapshots)
      .where(
        lt(
          postSnapshots.date,
          periodDates(utcDate(clock()), POST_HISTORY_DAYS)[0]!,
        ),
      ),
    db
      .delete(readAttempts)
      .where(
        and(
          lt(readAttempts.date, utcDate(clock())),
          lt(
            readAttempts.claimedAt,
            new Date(clock().getTime() - REFRESH_GAP_MS).toISOString(),
          ),
        ),
      ),
  ]);
  return totals;
}

/** Upserts the posts read and today's metrics of each, while the claim holds. */
function storePosts(
  profileId: string,
  day: string,
  kept: PostStats[],
  claimed: SQL,
) {
  const field = (key: keyof PostStats) =>
    sql.raw(`json_extract(value, '$.${key}')`);
  return statementChunks(kept).flatMap((chunk) => [
    db
      .insert(posts)
      .select((qb) =>
        qb
          .select(
            selected({
              profileId,
              postId: field("postId"),
              url: field("url"),
              text: field("text"),
              publishedAt: field("publishedAt"),
              views: field("views"),
              likes: field("likes"),
              comments: field("comments"),
              shares: field("shares"),
            }),
          )
          .from(sql`json_each(${JSON.stringify(chunk)})`)
          .where(claimed),
      )
      .onConflictDoUpdate({
        target: [posts.profileId, posts.postId],
        set: excluded(posts, ["text", "views", "likes", "comments", "shares"]),
      }),
    db
      .insert(postSnapshots)
      .select((qb) =>
        qb
          .select(
            selected({
              profileId,
              postId: field("postId"),
              date: day,
              views: field("views"),
              likes: field("likes"),
              comments: field("comments"),
              shares: field("shares"),
            }),
          )
          .from(sql`json_each(${JSON.stringify(chunk)})`)
          .where(claimed),
      )
      .onConflictDoUpdate({
        target: [
          postSnapshots.profileId,
          postSnapshots.postId,
          postSnapshots.date,
        ],
        set: excluded(postSnapshots, ["views", "likes", "comments", "shares"]),
      }),
  ]);
}

/** Inserts the replies read that aren't stored yet, while the claim holds. */
function storeReplies(profileId: string, read: ReplyStats[], claimed: SQL) {
  const field = (key: keyof ReplyStats) =>
    sql.raw(`json_extract(value, '$.${key}')`);
  return statementChunks(read).map((chunk) =>
    db
      .insert(replies)
      .select((qb) =>
        qb
          .select(
            selected({
              profileId,
              replyId: field("replyId"),
              conversationId: field("conversationId"),
              publishedAt: field("publishedAt"),
            }),
          )
          .from(sql`json_each(${JSON.stringify(chunk)})`)
          .where(claimed),
      )
      .onConflictDoNothing(),
  );
}

/** Rows in slices of POSTS_PER_STATEMENT, one INSERT each. */
const statementChunks = <T>(rows: T[]) =>
  Array.from({ length: Math.ceil(rows.length / POSTS_PER_STATEMENT) }, (_, i) =>
    rows.slice(i * POSTS_PER_STATEMENT, (i + 1) * POSTS_PER_STATEMENT),
  );

/** The selected columns of an INSERT … SELECT, each named after the column it fills. */
function selected<T extends Record<string, unknown>>(row: T) {
  return Object.fromEntries(
    Object.entries(row).map(([key, value]) => [key, sql`${value}`.as(key)]),
  ) as { [K in keyof T]: SQL.Aliased };
}

/** An upsert's `SET column = excluded.column` for these columns of the table. */
function excluded<T extends SQLiteTable>(
  table: T,
  keys: (keyof T["_"]["columns"] & string)[],
) {
  const columns = getTableColumns(table);
  return Object.fromEntries(
    keys.map((key) => [
      key,
      sql`excluded.${sql.identifier(columns[key]!.name)}`,
    ]),
  );
}

/**
 * Whether a page reaches `until`: its last post, the oldest unless pinned
 * ones lead, is at or before it, or there is nothing after it.
 */
function endsBy(page: PostStats[], until: string, next: string | null) {
  const last = page.at(-1)?.publishedAt;
  return last ? last <= until : !next;
}

/**
 * A page without its pinned posts: those older than its last post. They
 * would stretch the days a read saw back to when they were posted.
 */
function withoutPinned(page: PostStats[]) {
  const last = page.at(-1)?.publishedAt;
  return last
    ? page.filter((post) => !post.publishedAt || post.publishedAt >= last)
    : page;
}

function newestFirst(list: PostStats[]): PostStats[] {
  return [...list].sort((a, b) =>
    (b.publishedAt ?? "").localeCompare(a.publishedAt ?? ""),
  );
}
