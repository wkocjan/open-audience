// The app's tools for AI clients (Claude, Cursor, ...). The Gateway serves
// them at /mcp and calls each with the signed-in user; the app never speaks
// MCP itself. Every tool reads or writes the caller's organization only, and
// reads the same queries as the pages.
import { ToolError, defineTools } from "@every-app/sdk/server";
import { z } from "zod";
import { brandTotals, type AccountView } from "@/lib/competition";
import { engagementRate, followerGrowth } from "@/lib/metrics";
import { periodSchema } from "@/lib/periods";
import { openSource } from "@/server/gateway";
import { MAX_PROFILES, ProfileError, profileIdInput } from "@/server/profiles";
import * as projects from "@/server/projects";
import { readOne } from "@/server/snapshot";
import * as tabs from "@/server/tabs";

const periodInput = z
  .object({
    projectId: z.string().uuid().describe("The project, from list_projects"),
    days: periodSchema
      .default(30)
      .describe("The period: 7, 30 or 90 days, ending today"),
  })
  .strict();

const round = (value: number | null, digits = 2) =>
  value === null ? null : Math.round(value * 10 ** digits) / 10 ** digits;

/** An account's period as a model reads it: the numbers, and the period before where it is covered. */
function accountSummary(account: AccountView) {
  const { current, previous } = account;
  return {
    id: account.id,
    platform: account.platform,
    handle: account.handle,
    url: account.url,
    name: account.displayName,
    followers: current.followers,
    newFollowers: current.newFollowers,
    growthPercent: round(followerGrowth(current)),
    posts: current.posts,
    engagementRatePercent: round(engagementRate(current), 3),
    viewsPerPost: round(current.viewsPerPost, 0),
    likesPerPost: round(current.likesPerPost, 1),
    commentsPerPost: round(current.commentsPerPost, 1),
    previousPeriod: previous.covered
      ? {
          newFollowers: previous.newFollowers,
          posts: previous.posts,
          engagementRatePercent: round(engagementRate(previous), 3),
        }
      : null,
    lastReadAt: account.lastSnapshotAt,
    lastError: account.lastError,
  };
}

export const tools = defineTools(
  {
    list_projects: {
      description:
        "List the team's projects (brands) with their ids. Every other tool takes a project id from here.",
      risk: "read",
      input: z.object({}).strict(),
      handler: async (_input, { user }) =>
        (await projects.listProjects(user.orgId)).map(
          ({ id, name, website }) => ({ id, name, website }),
        ),
    },
    project_accounts: {
      description:
        "A project's own accounts over the last 7, 30 or 90 days: followers, new followers, posts, engagement rate (interactions per post as % of followers) and views, likes and comments per post, each with its best post. Null means unknown, not 0.",
      risk: "read",
      input: periodInput,
      handler: (input, { user }) =>
        guard(async () => {
          const [tab, best] = await Promise.all([
            tabs.accountsTab(user.orgId, input),
            tabs.bestPostByAccount(user.orgId, input.projectId, input.days),
          ]);
          return {
            project: tab.project,
            dates: {
              from: tab.period.dates[0],
              to: tab.period.dates.at(-1),
              timezone: tab.period.timezone,
            },
            accounts: tab.accounts.map((account) => ({
              ...accountSummary(account),
              bestPost: best.get(account.id) ?? null,
            })),
          };
        }),
    },
    compare_competitors: {
      description:
        "A project against its competitors over the last 7, 30 or 90 days: each brand's totals across its accounts, and each account. Answers 'how do I compare to my competitors'.",
      risk: "read",
      input: periodInput,
      handler: (input, { user }) =>
        guard(async () => {
          const tab = await tabs.competitionTab(user.orgId, input);
          return {
            project: tab.project,
            dates: {
              from: tab.period.dates[0],
              to: tab.period.dates.at(-1),
              timezone: tab.period.timezone,
            },
            brands: tab.brands.map((brand) => {
              const { current, er } = brandTotals(brand.accounts);
              return {
                name: brand.name,
                isOwn: brand.isOwn,
                followers: current.followers,
                newFollowers: current.newFollowers,
                growthPercent: round(followerGrowth(current)),
                posts: current.posts,
                engagementRatePercent: round(er, 3),
                accounts: brand.accounts.map(accountSummary),
              };
            }),
          };
        }),
    },
    top_posts: {
      description:
        "A project's posts that did best in the last 7, 30 or 90 days, by engagement (likes + comments + shares) or views gained in the period. A post published in the period counts with all it has, an older one with what it gained.",
      risk: "read",
      input: tabs.topPostsInput,
      handler: (input, { user }) =>
        guard(() => tabs.topPosts(user.orgId, input)),
    },
    account_history: {
      description:
        "One account over the last 7, 30 or 90 days: its numbers, its daily follower counts, and its best and newest posts. Account ids come from project_accounts or compare_competitors.",
      risk: "read",
      input: tabs.accountInput.extend({ days: periodSchema.default(30) }),
      handler: (input, { user }) =>
        guard(async () => {
          const detail = await tabs.accountHistory(user.orgId, input);
          return { ...detail, account: accountSummary(detail.account) };
        }),
    },
    add_profile: {
      description: `Track a public account on X, Instagram, TikTok, YouTube, Facebook (a Page), or LinkedIn (a company page or personal profile) in a project, as its own account or a competitor's, and read it now. A handle the team already tracks is returned as it is, without a read. A read costs 1-3 paid requests a day; the first one also starts reading back through up to 90 days of posts, which go on in the background for a few minutes, for at most $0.50 per handle, and on X through 90 days of replies, for at most $0.10 more. A LinkedIn personal profile has no older pages: it reads its newest 20 posts. At most ${MAX_PROFILES} accounts for the team.`,
      risk: "write",
      input: projects.addProfileInput,
      handler: (input, { user, env }) =>
        guard(async () => {
          const { profile, added } = await projects.addProfile(
            user.orgId,
            input,
          );
          if (!added) return { profile, added, read: null };
          // Read here, then the workflow goes on with its older posts.
          const { readError } = await projects.readNew(
            () => openSource(env, user.orgId),
            user.orgId,
            { added: [profile] },
            { background: false },
          );
          await projects.startHistory(env, user.orgId, [profile]);
          return { profile, added, readError };
        }),
    },
    refresh_profile: {
      description:
        "Read an account now instead of waiting for the daily read. Each account is read at most once a day, and the team's reads at most a daily budget of requests. Costs 1-3 paid requests when it reads, plus a page per batch of posts, or of X replies, newer than the last read.",
      risk: "write",
      input: profileIdInput,
      handler: (input, { user, env }) =>
        guard(async () => {
          await projects.assertProfile(user.orgId, input.profileId);
          return readOne(
            () => openSource(env, user.orgId),
            user.orgId,
            input.profileId,
          );
        }),
    },
    remove_profile: {
      description: "Stop tracking an account and delete its history for good.",
      risk: "write",
      destructive: true,
      input: profileIdInput,
      handler: (input, { user }) =>
        guard(async () => {
          await projects.removeAccount(user.orgId, input.profileId);
          return { removed: input.profileId };
        }),
    },
  },
  {
    instructions:
      "Accounts are grouped in projects (brands), each with its own accounts and competitors. Never guess an id: call list_projects first, then project_accounts or compare_competitors. Numbers come from one read a day, so growth needs two days of reads. Reads cost money: call refresh_profile or add_profile only when asked.",
  },
);

/** A message the model may read; any other error reaches it as "Internal error". */
function raise(message: string): never {
  throw new ToolError(message);
}

async function guard<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof ProfileError) raise(error.message);
    if (error instanceof projects.NotFound)
      raise(`${error.message} Call list_projects for the ids.`);
    throw error;
  }
}
