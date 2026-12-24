import {
  and,
  asc,
  eq,
  exists,
  gte,
  isNotNull,
  isNull,
  lt,
  inArray,
  max,
  min,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import { z } from "zod";
import { db } from "@/db";
import {
  competitors,
  postSnapshots,
  posts,
  profileSnapshots,
  profiles,
  replies,
} from "@/db/schema";
import { profileUrl } from "@/lib/handles";
import type { AccountView, BrandView } from "@/lib/competition";
import {
  accountPeriod,
  dailyEngagement,
  dailyPosts,
  growthSeries,
  localDate,
  localize,
  postEngagementRate,
  sumOrNull,
  withDays,
} from "@/lib/metrics";
import { periodDates, periodSchema, type Period } from "@/lib/periods";
import { PLATFORMS, PLATFORM_SPECS, readPlan } from "@/lib/platforms";
import type { Profile } from "./profiles";
import { NotFound, assertProfile, findProject, listProjects } from "./projects";
import { getSettings, type Settings } from "./settings";
import { lastRead, nextRefreshAt, utcDate, isBackfilling } from "./snapshot";

// The numbers every page and tool shows, from one set of queries. Readings
// are dated by UTC day, posts by calendar day in the organization's time
// zone; a period is its last `days` of each. Rows are found through their
// profile's organization and project, never through a list of ids, so a
// query stays within D1's 100 bound parameters at any number of accounts.

export const tabInput = z
  .object({ projectId: z.string().uuid(), days: periodSchema })
  .strict();

interface PeriodInfo {
  days: Period;
  /** Each day of the period, oldest first, without the starting level, ending on the local date. */
  dates: string[];
  timezone: string;
  weekStart: Settings["weekStart"];
}

/** A period's dates: UTC ones for readings, local ones for posts, each with the period before. */
function periodsOf(days: Period, settings: Settings, now: Date) {
  const current = periodDates(utcDate(now), days);
  const currentLocal = periodDates(
    localDate(now.toISOString(), settings.timezone),
    days,
  );
  return {
    current,
    previous: periodDates(current[0]!, days),
    currentLocal,
    previousLocal: periodDates(currentLocal[0]!, days),
  };
}

/**
 * Two periods of readings and posts for the profiles `scope` selects, one
 * query per table, so a period's change against the one before can be shown.
 */
async function accountViews(
  rows: Profile[],
  scope: SQL | undefined,
  days: Period,
  settings: Settings,
  now: Date,
): Promise<{ views: AccountView[]; period: PeriodInfo }> {
  const { current, previous, currentLocal, previousLocal } = periodsOf(
    days,
    settings,
    now,
  );
  const [readings, postRows, older] = rows.length
    ? await Promise.all([
        db
          .select({
            profileId: profileSnapshots.profileId,
            date: profileSnapshots.date,
            followers: profileSnapshots.followers,
            postsCount: profileSnapshots.postsCount,
            postsRead: profileSnapshots.postsRead,
          })
          .from(profileSnapshots)
          .innerJoin(profiles, eq(profiles.id, profileSnapshots.profileId))
          .where(and(scope, gte(profileSnapshots.date, previous[0]!)))
          .orderBy(asc(profileSnapshots.date)),
        db
          .select({
            profileId: posts.profileId,
            publishedAt: posts.publishedAt,
            views: posts.views,
            likes: posts.likes,
            comments: posts.comments,
            shares: posts.shares,
          })
          .from(posts)
          .innerJoin(profiles, eq(profiles.id, posts.profileId))
          // A day early: the time zone can move a post onto the period's first day.
          .where(
            and(
              scope,
              gte(posts.publishedAt, periodDates(previousLocal[0]!, 1)[0]!),
            ),
          ),
        // The last known followers of an account with no reading in either period.
        // SQLite takes the other columns from the row with the newest date.
        db
          .select({
            profileId: profileSnapshots.profileId,
            followers: profileSnapshots.followers,
            postsCount: profileSnapshots.postsCount,
            date: max(profileSnapshots.date),
          })
          .from(profileSnapshots)
          .innerJoin(profiles, eq(profiles.id, profileSnapshots.profileId))
          .where(
            and(
              scope,
              isNotNull(profileSnapshots.followers),
              lt(profileSnapshots.date, previous[0]!),
            ),
          )
          .groupBy(profileSnapshots.profileId),
      ])
    : [[], [], []];
  const backfilling = rows.filter((row) => isBackfilling(row.backfillAt, now));
  const oldest = backfilling.length
    ? await db
        .select({ profileId: posts.profileId, from: min(posts.publishedAt) })
        .from(posts)
        .where(
          inArray(
            posts.profileId,
            backfilling.map((row) => row.id),
          ),
        )
        .groupBy(posts.profileId)
    : [];
  const views = rows.map((row): AccountView => {
    const recent = readings.filter((reading) => reading.profileId === row.id);
    const last = older.find((reading) => reading.profileId === row.id);
    const account = localize(
      {
        platform: row.platform,
        readings:
          recent.length || !last?.date
            ? recent
            : [
                {
                  date: last.date,
                  followers: last.followers,
                  postsCount: last.postsCount,
                  postsRead: false,
                },
              ],
        posts: postRows.filter((post) => post.profileId === row.id),
        postsFrom: row.postsFrom,
      },
      settings.timezone,
    );
    return {
      id: row.id,
      platform: row.platform,
      handle: row.handle,
      url: profileUrl(row.platform, row.handle),
      displayName: row.displayName,
      avatarUrl: row.avatarUrl,
      lastSnapshotAt: row.lastSnapshotAt,
      lastError: row.lastError,
      readingHistory: isBackfilling(row.backfillAt, now),
      historyFrom:
        oldest.find((post) => post.profileId === row.id)?.from ?? null,
      current: accountPeriod(account, current, currentLocal),
      previous: accountPeriod(account, previous, previousLocal),
      growth: growthSeries(account.readings, current),
      daily: dailyPosts(account, currentLocal.slice(1)),
    };
  });
  views.sort(
    (a, b) => (b.current.followers ?? -1) - (a.current.followers ?? -1),
  );
  return {
    views,
    period: {
      days,
      dates: currentLocal.slice(1),
      timezone: settings.timezone,
      weekStart: settings.weekStart,
    },
  };
}

const inProject = (orgId: string, projectId: string) =>
  and(eq(profiles.orgId, orgId), eq(profiles.projectId, projectId));

export async function accountsTab(
  orgId: string,
  input: z.infer<typeof tabInput>,
  now = new Date(),
) {
  const own = and(
    inProject(orgId, input.projectId),
    isNull(profiles.competitorId),
  );
  const [project, settings, rows, competitorRows] = await Promise.all([
    findProject(orgId, input.projectId),
    getSettings(orgId),
    db.select().from(profiles).where(own),
    db
      .select({ id: competitors.id })
      .from(competitors)
      .where(
        and(
          eq(competitors.orgId, orgId),
          eq(competitors.projectId, input.projectId),
        ),
      ),
  ]);
  if (!project) throw new NotFound("project");
  const { views, period } = await accountViews(
    rows,
    own,
    input.days,
    settings,
    now,
  );
  return {
    project: { id: project.id, name: project.name },
    period,
    accounts: views,
    missingPlatforms: PLATFORMS.filter(
      (platform) => !rows.some((row) => row.platform === platform),
    ),
    competitorCount: competitorRows.length,
    lastReadAt: lastRead(rows),
  };
}

export async function competitionTab(
  orgId: string,
  input: z.infer<typeof tabInput>,
  now = new Date(),
) {
  const scope = inProject(orgId, input.projectId);
  const [project, settings, rows, brands] = await Promise.all([
    findProject(orgId, input.projectId),
    getSettings(orgId),
    db.select().from(profiles).where(scope),
    db
      .select()
      .from(competitors)
      .where(
        and(
          eq(competitors.orgId, orgId),
          eq(competitors.projectId, input.projectId),
        ),
      )
      .orderBy(asc(competitors.createdAt), asc(competitors.id)),
  ]);
  if (!project) throw new NotFound("project");
  const { views, period } = await accountViews(
    rows,
    scope,
    input.days,
    settings,
    now,
  );
  const byId = new Map(rows.map((row) => [row.id, row]));
  const replyCounts = new Map(
    await Promise.all(
      rows
        .filter((row) => row.platform === "x")
        .map(
          async (row) =>
            [
              row.id,
              await countReplies(
                row,
                and(eq(profiles.orgId, orgId), eq(profiles.id, row.id)),
                input.days,
                settings,
                now,
              ),
            ] as const,
        ),
    ),
  );
  const of = (competitorId: string | null) =>
    views
      .filter((view) => byId.get(view.id)!.competitorId === competitorId)
      .map((view) =>
        replyCounts.has(view.id)
          ? { ...view, replies: replyCounts.get(view.id) }
          : view,
      );
  const brand = (
    id: string,
    name: string,
    isOwn: boolean,
    accounts: AccountView[],
  ): BrandView => ({
    id,
    name,
    isOwn,
    avatarUrl:
      accounts.find((account) => account.avatarUrl)?.avatarUrl ??
      (isOwn ? project.iconUrl : null),
    accounts,
  });
  return {
    project: { id: project.id, name: project.name },
    period,
    ownCount: of(null).length,
    brands: [
      brand("own", project.name, true, of(null)),
      ...brands.map((competitor) =>
        brand(competitor.id, competitor.name, false, of(competitor.id)),
      ),
    ],
    lastReadAt: lastRead(rows),
  };
}

export const accountInput = z
  .object({ profileId: z.string().uuid(), days: periodSchema })
  .strict();

/**
 * One account: its period, its engagement per day, its best posts and the
 * period's newest.
 */
async function accountDetail(
  orgId: string,
  row: Profile,
  days: Period,
  now: Date,
) {
  const scope = and(eq(profiles.orgId, orgId), eq(profiles.id, row.id));
  const settings = await getSettings(orgId);
  const [project, { views, period }, gains, replyCounts] = await Promise.all([
    findProject(orgId, row.projectId),
    accountViews([row], scope, days, settings, now),
    periodGains(scope, days, settings, now),
    countReplies(row, scope, days, settings, now),
  ]);
  const account = views[0]!;
  const newest = withDays(
    gains.flatMap(
      ({
        platform: _platform,
        handle: _handle,
        gainedViews: _views,
        gainedEngagement: _engagement,
        ...post
      }) => (post.publishedInPeriod ? [post] : []),
    ),
    settings.timezone,
  ).sort((a, b) => b.publishedAt!.localeCompare(a.publishedAt!));
  const lastPostAt =
    newest[0]?.publishedAt ??
    (
      await db
        .select({ publishedAt: max(posts.publishedAt) })
        .from(posts)
        .innerJoin(profiles, eq(profiles.id, posts.profileId))
        .where(scope)
    )[0]?.publishedAt ??
    null;
  const rated = <T extends Parameters<typeof postEngagementRate>[0]>(
    post: T,
    inPeriod = true,
  ) => ({
    ...post,
    engagementRate: inPeriod
      ? postEngagementRate(post, account.current.followers)
      : null,
  });
  return {
    project: { id: project!.id, name: project!.name },
    isOwn: row.competitorId === null,
    period,
    account,
    engagement: dailyEngagement(
      newest,
      period.dates,
      account.current.followers,
    ),
    bestPosts: withDays(bestPosts(gains).slice(0, 10), settings.timezone).map(
      (post) => rated(post, post.publishedInPeriod),
    ),
    newestPosts: newest.slice(0, 10).map((post) => rated(post)),
    lastPostAt,
    replies: replyCounts,
  };
}

/**
 * An X account's replies to other people's posts in the period and the one
 * before, by local day; a period the replies read so far don't cover has no
 * count. Null before its replies were first read.
 */
async function countReplies(
  row: Profile,
  scope: SQL | undefined,
  days: Period,
  settings: Settings,
  now: Date,
) {
  if (!row.repliesFrom) return null;
  const { currentLocal, previousLocal } = periodsOf(days, settings, now);
  const rows = await db
    .select({ publishedAt: replies.publishedAt })
    .from(replies)
    .innerJoin(profiles, eq(profiles.id, replies.profileId))
    .where(
      and(
        scope,
        // A day early: the time zone can move a reply onto the period's first day.
        gte(replies.publishedAt, periodDates(previousLocal[0]!, 1)[0]!),
        // Not in a thread under the account's own post.
        sql`NOT EXISTS (SELECT 1 FROM ${posts} WHERE ${posts.profileId} = ${replies.profileId} AND ${posts.postId} = ${replies.conversationId})`,
      ),
    );
  const local = rows.map((reply) =>
    localDate(reply.publishedAt, settings.timezone),
  );
  const count = (dates: string[]) => {
    const inPeriod = new Set(dates.slice(1));
    return local.filter((date) => inPeriod.has(date)).length;
  };
  // Known for the whole period: read since before its first day began, and
  // through the day before its last, which today's read may still be due on.
  const from = localDate(row.repliesFrom, settings.timezone);
  const through = localDate(row.repliesReadAt!, settings.timezone);
  const covers = (dates: string[]) =>
    from < dates[1]! && through >= dates.at(-2)!;
  const current = covers(currentLocal) ? count(currentLocal) : null;
  return {
    current,
    previous: covers(previousLocal) ? count(previousLocal) : null,
    perDay: current === null ? null : current / days,
  };
}

/** The account page: the account, and what Refresh now would cost and when it can run. */
export async function accountPage(
  orgId: string,
  input: z.infer<typeof accountInput>,
  now = new Date(),
) {
  const row = await assertProfile(orgId, input.profileId);
  const [detail, nextAt] = await Promise.all([
    accountDetail(orgId, row, input.days, now),
    nextRefreshAt(orgId, row.id, now),
  ]);
  return {
    ...detail,
    refresh: {
      dollars: readPlan(row.platform, row.handle).dollars,
      nextAt,
    },
  };
}

/** The account with its daily follower counts, for the tools. */
export async function accountHistory(
  orgId: string,
  input: z.infer<typeof accountInput>,
  now = new Date(),
) {
  const row = await assertProfile(orgId, input.profileId);
  const [detail, followers] = await Promise.all([
    accountDetail(orgId, row, input.days, now),
    db
      .select({
        date: profileSnapshots.date,
        value: profileSnapshots.followers,
      })
      .from(profileSnapshots)
      .innerJoin(profiles, eq(profiles.id, profileSnapshots.profileId))
      .where(
        and(
          eq(profiles.orgId, orgId),
          eq(profiles.id, row.id),
          isNotNull(profileSnapshots.followers),
          gte(profileSnapshots.date, periodDates(utcDate(now), input.days)[0]!),
        ),
      )
      .orderBy(asc(profileSnapshots.date)),
  ]);
  return {
    ...detail,
    followers: followers as { date: string; value: number }[],
  };
}

export const topPostsInput = z
  .object({
    projectId: z.string().uuid().describe("The project, from list_projects"),
    days: periodSchema
      .default(7)
      .describe("The period: 7, 30 or 90 days, ending today"),
    whose: z
      .enum(["own", "competitors", "all"])
      .default("all")
      .describe("own: the project's accounts; competitors: its competitors'"),
    sort: z
      .enum(["engagement", "views"])
      .default("engagement")
      .describe(
        "engagement: likes + comments + shares gained in the period; views: views gained",
      ),
    limit: z.number().int().min(1).max(50).default(10),
  })
  .strict();

interface RankedPost {
  profileId: string;
  postId: string;
  platform: Profile["platform"];
  handle: string;
  url: string;
  text: string | null;
  publishedAt: string | null;
  /** What the post has, or for one published before the period what it gained in it. */
  views: number | null;
  likes: number | null;
  comments: number | null;
  shares: number | null;
  /** What the period added: all of it for a post published in it. Null where the platform doesn't give it. */
  gainedViews: number | null;
  gainedEngagement: number | null;
  publishedInPeriod: boolean;
}

/** Likes, comments and shares; null when the post carries none of them. */
const engagement = (row: {
  likes: number | null;
  comments: number | null;
  shares: number | null;
}) => sumOrNull([row.likes, row.comments, row.shares]);

const minus = (a: number | null, b: number | null) =>
  a === null || b === null ? null : a - b;

type Sort = "engagement" | "views";

/**
 * What the period gave the posts of the profiles `scope` selects. A post
 * published in the period counts with everything it has; an older one with
 * what it gained since the period began, which needs its metrics from the
 * period's first day, or its second when that read was missed, as the
 * followers' growth does.
 */
async function periodGains(
  scope: SQL | undefined,
  days: Period,
  settings: Settings,
  now: Date,
): Promise<RankedPost[]> {
  const { current, currentLocal } = periodsOf(days, settings, now);
  const start = current[0]!;
  const latestStart = current[1] ?? start;
  const inPeriod = new Set(currentLocal.slice(1));
  const earliestLocal = periodDates(currentLocal[0]!, 1)[0]!;
  const seenSinceStart = exists(
    db
      .select({ one: sql`1` })
      .from(postSnapshots)
      .where(
        and(
          eq(postSnapshots.profileId, posts.profileId),
          eq(postSnapshots.postId, posts.postId),
          gte(postSnapshots.date, start),
        ),
      ),
  );
  const [latest, history] = await Promise.all([
    db
      .select({
        post: posts,
        platform: profiles.platform,
        handle: profiles.handle,
      })
      .from(posts)
      .innerJoin(profiles, eq(profiles.id, posts.profileId))
      .where(
        and(scope, or(gte(posts.publishedAt, earliestLocal), seenSinceStart)),
      ),
    db
      .select({ snapshot: postSnapshots })
      .from(postSnapshots)
      .innerJoin(profiles, eq(profiles.id, postSnapshots.profileId))
      .where(and(scope, gte(postSnapshots.date, start)))
      .orderBy(asc(postSnapshots.date)),
  ]);
  const pointsOf = new Map<string, (typeof history)[number]["snapshot"][]>();
  for (const { snapshot } of history) {
    const key = `${snapshot.profileId}:${snapshot.postId}`;
    pointsOf.set(key, [...(pointsOf.get(key) ?? []), snapshot]);
  }
  return latest.flatMap(({ post, platform, handle }): RankedPost[] => {
    const publishedInPeriod =
      !!post.publishedAt &&
      inPeriod.has(localDate(post.publishedAt, settings.timezone));
    if (publishedInPeriod)
      return [
        {
          ...post,
          platform,
          handle,
          gainedViews: post.views,
          gainedEngagement: engagement(post),
          publishedInPeriod,
        },
      ];
    const points = pointsOf.get(`${post.profileId}:${post.postId}`) ?? [];
    const baseline = points.find((point) => point.date <= latestStart);
    const last = points.at(-1);
    if (!baseline || !last || baseline === last) return [];
    const gained = {
      views: minus(last.views, baseline.views),
      likes: minus(last.likes, baseline.likes),
      comments: minus(last.comments, baseline.comments),
      shares: minus(last.shares, baseline.shares),
    };
    return [
      {
        ...post,
        ...gained,
        platform,
        handle,
        gainedViews: gained.views,
        gainedEngagement: minus(engagement(last), engagement(baseline)),
        publishedInPeriod,
      },
    ];
  });
}

/** Posts that gained by `sort`, most first; a post whose metric is unknown isn't ranked. */
function ranked(gains: RankedPost[], sort: Sort): RankedPost[] {
  const scoreOf = (post: RankedPost) =>
    (sort === "views" ? post.gainedViews : post.gainedEngagement) ?? 0;
  return gains
    .filter((post) => scoreOf(post) > 0)
    .sort((a, b) => scoreOf(b) - scoreOf(a));
}

/** One account's best posts: by engagement, else by views, for a platform that gives views only. */
function bestPosts(gains: RankedPost[]): RankedPost[] {
  const byEngagement = ranked(gains, "engagement");
  return byEngagement.length ? byEngagement : ranked(gains, "views");
}

/** A project's posts that did best in the period. */
export async function topPosts(
  orgId: string,
  input: z.input<typeof topPostsInput>,
  now = new Date(),
) {
  const { projectId, days, whose, sort, limit } = topPostsInput.parse(input);
  const project = await findProject(orgId, projectId);
  if (!project) throw new NotFound("project");
  const scope = and(
    inProject(orgId, projectId),
    whose === "own"
      ? isNull(profiles.competitorId)
      : whose === "competitors"
        ? isNotNull(profiles.competitorId)
        : undefined,
  );
  return ranked(
    await periodGains(scope, days, await getSettings(orgId), now),
    sort,
  ).slice(0, limit);
}

/** Each account's best post in the period, by engagement, else by views. */
export async function bestPostByAccount(
  orgId: string,
  projectId: string,
  days: Period,
  now = new Date(),
) {
  const gains = await periodGains(
    inProject(orgId, projectId),
    days,
    await getSettings(orgId),
    now,
  );
  const byProfile = new Map<string, RankedPost[]>();
  for (const post of gains)
    byProfile.set(post.profileId, [
      ...(byProfile.get(post.profileId) ?? []),
      post,
    ]);
  const best = new Map<string, RankedPost>();
  for (const [profileId, list] of byProfile) {
    const [top] = bestPosts(list);
    if (top) best.set(profileId, top);
  }
  return best;
}

/** The sidebar: projects in the order they were made, each with its biggest account's picture, else its website's icon, and its own accounts. */
export async function shellProjects(orgId: string) {
  const ownOf = and(eq(profiles.orgId, orgId), isNull(profiles.competitorId));
  const [list, own, latest] = await Promise.all([
    listProjects(orgId),
    db
      .select({
        projectId: profiles.projectId,
        avatarUrl: profiles.avatarUrl,
        id: profiles.id,
        platform: profiles.platform,
      })
      .from(profiles)
      .where(ownOf),
    // SQLite takes `followers` from the row with the newest date.
    db
      .select({
        profileId: profileSnapshots.profileId,
        followers: profileSnapshots.followers,
        date: max(profileSnapshots.date),
      })
      .from(profileSnapshots)
      .innerJoin(profiles, eq(profiles.id, profileSnapshots.profileId))
      .where(
        and(
          ownOf,
          gte(profileSnapshots.date, periodDates(utcDate(new Date()), 7)[0]!),
        ),
      )
      .groupBy(profileSnapshots.profileId),
  ]);
  const followers = new Map(
    latest.map((row) => [row.profileId, row.followers]),
  );
  return list.map((project) => {
    const accounts = own.filter((row) => row.projectId === project.id);
    const biggest = accounts
      .filter((row) => row.avatarUrl)
      .sort(
        (a, b) => (followers.get(b.id) ?? -1) - (followers.get(a.id) ?? -1),
      )[0];
    return {
      id: project.id,
      name: project.name,
      avatarUrl: biggest?.avatarUrl ?? project.iconUrl ?? null,
      channels: accounts
        .map((row) => ({ id: row.id, platform: row.platform }))
        .sort(
          (a, b) =>
            PLATFORMS.indexOf(a.platform) - PLATFORMS.indexOf(b.platform),
        ),
    };
  });
}
