import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import * as schema from "@/db/schema";
import { testDatabase, type TestDatabase } from "@/test/database";
import { MAX_PROFILES } from "./profiles";
import { ScrapeError, type Source } from "./scrape";
import linkedinPerson from "./fixtures/linkedin-person.json";
import linkedinPersonPosts from "./fixtures/linkedin-person-posts.json";
import xProfile from "./fixtures/x-profile.json";
import xTweets from "./fixtures/x-tweets.json";

const testDb = vi.hoisted(() => ({ current: null as unknown }));
vi.mock("@/db", () => ({
  get db() {
    return testDb.current;
  },
}));

const projects = await import("./projects");
const { readFirst, readHistory, readMany, refreshOne, snapshotAll } =
  await import("./snapshot");
const tabs = await import("./tabs");
const { exportData } = await import("./export");
const settings = await import("./settings");

let db: TestDatabase;
let dispose: (() => Promise<void>) | undefined;
beforeAll(async () => {
  ({ db, dispose } = await testDatabase());
  testDb.current = db;
});
afterAll(() => dispose?.());

/** An X account's Replies tab with no replies. */
const noReplies = () =>
  new Response(JSON.stringify({ data: { timeline: [], next_cursor: null } }), {
    status: 200,
  });
const isReplies = (input: RequestInfo | URL) =>
  new URL(String(input)).pathname.endsWith("tweet-replies");

/** The providers' answers through treg, served by path. */
const fixtures: typeof fetch = async (input) => {
  if (isReplies(input)) return noReplies();
  const { pathname } = new URL(String(input));
  const body = pathname.endsWith("profile") ? xProfile : xTweets;
  return new Response(JSON.stringify(body), { status: 200 });
};
const direct = (fetcher: typeof fetch): Source => ({
  fetch: fetcher,
});

describe("daily run", () => {
  it("reads a LinkedIn personal profile's newest posts and no older history", async () => {
    const project = await projects.createProject("org-linkedin", { name: "L" });
    const [profile] = await projects.addAccounts("org-linkedin", {
      projectId: project.id,
      handles: { linkedin: "https://www.linkedin.com/in/routeloop/" },
    });
    expect(profile!.handle).toBe("in/routeloop");
    const calls: string[] = [];
    const source: typeof fetch = async (input) => {
      const { pathname } = new URL(String(input));
      calls.push(pathname);
      return new Response(
        JSON.stringify(
          pathname.endsWith("get-user-profile")
            ? linkedinPerson
            : linkedinPersonPosts,
        ),
        { status: 200 },
      );
    };
    const now = new Date("2026-12-16T06:00:00Z");
    const report = await readMany(
      async () => direct(source),
      "org-linkedin",
      [profile!.id],
      { clock: () => now },
    );
    expect(report).toMatchObject({ read: 1, requests: 2 });
    expect(calls).toEqual([
      "/call/tikhub.x.linkedin-web-v2-get-user-profile",
      "/call/tikhub.x.linkedin-web-v2-get-user-posts",
    ]);
    const [row] = await db
      .select()
      .from(schema.profiles)
      .where(eq(schema.profiles.id, profile!.id));
    expect(row).toMatchObject({
      displayName: "Routeloop",
      postsFrom: "2026-12-10T17:53:17.000Z",
      historyCursor: null,
    });
    expect(
      await db
        .select()
        .from(schema.posts)
        .where(eq(schema.posts.profileId, profile!.id)),
    ).toHaveLength(2);
  });

  it("stores a day once, reads each organization through its own source and prunes old post metrics", async () => {
    const a = await projects.createProject("org-a", { name: "A" });
    const b = await projects.createProject("org-b", { name: "B" });
    const [mine] = await projects.addAccounts("org-a", {
      projectId: a.id,
      handles: { x: "a" },
    });
    await projects.addAccounts("org-b", {
      projectId: b.id,
      handles: { x: "b" },
    });
    await db.insert(schema.posts).values({
      profileId: mine!.id,
      postId: "old",
      url: "https://x.com/a/status/1",
    });
    await db.insert(schema.postSnapshots).values([
      { profileId: mine!.id, postId: "old", date: "2026-09-01", likes: 1 },
      { profileId: mine!.id, postId: "old", date: "2026-12-01", likes: 2 },
    ]);
    const now = new Date("2026-12-11T06:00:00Z");
    const sourceFor = (orgId: string) => async () => {
      if (orgId === "org-b") throw new ScrapeError("No key.", "stop");
      return direct(fixtures);
    };
    expect(await snapshotAll(sourceFor, { clock: () => now })).toMatchObject({
      read: 1,
      requests: 3,
      stopped: ["org-b: No key."],
    });
    expect(await snapshotAll(sourceFor, { clock: () => now })).toMatchObject({
      read: 0,
      requests: 0,
    });
    const days = await db
      .select()
      .from(schema.profileSnapshots)
      .where(eq(schema.profileSnapshots.profileId, mine!.id));
    expect(days.map((day) => [day.date, day.postsRead])).toEqual([
      ["2026-12-11", true],
    ]);
    const kept = await db
      .select()
      .from(schema.postSnapshots)
      .where(eq(schema.postSnapshots.postId, "old"));
    expect(kept.map((snap) => snap.date)).toEqual(["2026-12-01"]);
  });

  it("reads an account once when the cron and Read now claim it together", async () => {
    const project = await projects.createProject("org-race", { name: "Race" });
    const [profile] = await projects.addAccounts("org-race", {
      projectId: project.id,
      handles: { x: "race" },
    });
    const calls: string[] = [];
    const counted: typeof fetch = (input, init) => {
      calls.push(String(input));
      return fixtures(input, init);
    };
    const now = () => new Date("2026-12-14T06:00:00Z");
    const [, manual] = await Promise.all([
      snapshotAll(() => async () => direct(counted), { clock: now }),
      readMany(async () => direct(counted), "org-race", [profile!.id], {
        clock: now,
      }),
    ]);
    const forThis = calls.filter((url) => url.includes("race"));
    expect(forThis).toHaveLength(3);
    expect(manual.results[profile!.id]).toBeDefined();
    const [counter] = await db
      .select()
      .from(schema.orgSettings)
      .where(eq(schema.orgSettings.orgId, "org-race"));
    expect(counter).toMatchObject({ requestsDate: "2026-12-14", requests: 3 });
  });

  it("keeps going when one organization's reads throw", async () => {
    const down = await projects.createProject("org-down", { name: "Down" });
    const up = await projects.createProject("org-up", { name: "Up" });
    await projects.addAccounts("org-down", {
      projectId: down.id,
      handles: { x: "down" },
    });
    await projects.addAccounts("org-up", {
      projectId: up.id,
      handles: { x: "up" },
    });
    const broken: typeof fetch = async () => {
      throw new Error("network down");
    };
    vi.spyOn(console, "error").mockImplementation(() => {});
    const totals = await snapshotAll(
      (orgId) => async () => direct(orgId === "org-down" ? broken : fixtures),
      { clock: () => new Date("2026-12-12T06:00:00Z") },
    );
    expect(totals).toMatchObject({ failed: 1 });
    expect(totals.read).toBeGreaterThanOrEqual(1);
  });
});

describe("older posts", () => {
  const now = new Date("2026-12-15T06:00:00Z");
  /**
   * An X timeline of a post every `hours`, newest first, 20 a page, behind a
   * pinned post from long ago, and no replies; `calls` leaves out the replies.
   */
  const timeline = (hours: number, pages = 100) => {
    const calls: string[] = [];
    const tweet = (i: number) => ({
      id: String(100_000 - i),
      text: `post ${i}`,
      createdAt: new Date(now.getTime() - i * hours * 3_600_000).toISOString(),
      likeCount: 1,
    });
    const fetcher: typeof fetch = async (input) => {
      if (isReplies(input)) return noReplies();
      const url = new URL(String(input));
      calls.push(url.searchParams.get("cursor") ?? url.pathname);
      if (url.pathname.endsWith("profile"))
        return new Response(JSON.stringify(xProfile), { status: 200 });
      const page = Number(url.searchParams.get("cursor") ?? 0);
      const tweets = Array.from({ length: 20 }, (_, i) => tweet(page * 20 + i));
      if (!page)
        tweets.unshift({ ...tweet(5000), id: "pinned", text: "pinned" });
      return new Response(
        JSON.stringify({
          tweets,
          has_more: page + 1 < pages,
          next_cursor: String(page + 1),
        }),
        { status: 200 },
      );
    };
    return { calls, fetcher };
  };
  const account = async (orgId: string) => {
    const project = await projects.createProject(orgId, { name: "Older" });
    const [profile] = await projects.addAccounts(orgId, {
      projectId: project.id,
      handles: { x: "older" },
    });
    return profile!.id;
  };
  const stored = async (id: string) =>
    (await db.select().from(schema.posts).where(eq(schema.posts.profileId, id)))
      .length;
  /** The profile, with the pages bought for its handle as `historyPages`. */
  const row = async (id: string) => {
    const profile = (
      await db.select().from(schema.profiles).where(eq(schema.profiles.id, id))
    )[0]!;
    const [bought] = await db
      .select({ pages: schema.handleHistory.pages })
      .from(schema.handleHistory)
      .where(
        and(
          eq(schema.handleHistory.orgId, profile.orgId),
          eq(schema.handleHistory.handle, profile.handle),
        ),
      );
    return { ...profile, historyPages: bought?.pages ?? 0 };
  };
  /** An earlier read that bought `pages` of the handle's history and stopped at `cursor`. */
  const boughtAlready = async (
    orgId: string,
    id: string,
    cursor: string,
    pages: number,
  ) => {
    await db
      .update(schema.profiles)
      .set({ historyCursor: cursor, lastSnapshotAt: "2026-12-14T06:00:00Z" })
      .where(eq(schema.profiles.id, id));
    await db
      .insert(schema.handleHistory)
      .values({ orgId, platform: "x", handle: "older", pages });
  };

  it("reads back to the longest period on the first read, and only new posts after it", async () => {
    const orgId = "org-older-window";
    const id = await account(orgId);
    // A post every 12 hours, 20 a page: page 9 reaches back past 90 days.
    const { calls, fetcher } = timeline(12);
    const first = await readMany(async () => direct(fetcher), orgId, [id], {
      clock: () => now,
    });
    expect(first).toMatchObject({ read: 1, requests: 12 });
    expect(calls.slice(2)).toEqual([
      "1",
      "2",
      "3",
      "4",
      "5",
      "6",
      "7",
      "8",
      "9",
    ]);
    // The pinned post from long ago isn't kept.
    expect(await stored(id)).toBe(200);
    expect(await row(id)).toMatchObject({
      historyCursor: null,
      historyPages: 9,
      postsFrom: "2026-09-16T06:00:00.000Z",
    });
    expect(await settings.readState(orgId, now)).toMatchObject({
      requestsToday: 12,
    });

    calls.length = 0;
    const next = new Date(now.getTime() + 86_400_000);
    await readMany(async () => direct(fetcher), orgId, [id], {
      clock: () => next,
    });
    // The first page reaches the newest stored post: nothing more to send.
    expect(calls).toHaveLength(2);
  });

  it("goes on from where a read ran out of time, at the next day's read", async () => {
    const orgId = "org-older-resume";
    const id = await account(orgId);
    const { calls, fetcher } = timeline(12);
    await readMany(async () => direct(fetcher), orgId, [id], {
      clock: () => now,
      pagingMs: -1,
    });
    expect(calls).toHaveLength(2);
    expect(await row(id)).toMatchObject({
      historyCursor: "1",
      historyPages: 0,
      postsFrom: null,
    });

    calls.length = 0;
    await readMany(async () => direct(fetcher), orgId, [id], {
      clock: () => new Date(now.getTime() + 86_400_000),
    });
    // A day later, the period starts a day later: page 8 reaches it.
    expect(calls.slice(2)).toEqual(["1", "2", "3", "4", "5", "6", "7", "8"]);
    expect(await row(id)).toMatchObject({
      historyCursor: null,
      historyPages: 8,
      postsFrom: "2026-09-17T06:00:00.000Z",
    });
  });

  it("goes on with the history of an account with no post stored yet, never over again", async () => {
    const orgId = "org-older-undated";
    const id = await account(orgId);
    // Nothing stored, 1513 of the 1515 pages $0.50 buys already read.
    await boughtAlready(orgId, id, "5", 1513);
    const { calls, fetcher } = timeline(1);
    await readMany(async () => direct(fetcher), orgId, [id], {
      clock: () => now,
    });
    expect(calls.slice(2)).toEqual(["5", "6"]);
    // The cursor stays for a page another reader may have in flight; at the
    // cap it buys nothing more.
    expect(await row(id)).toMatchObject({
      historyCursor: "7",
      historyPages: 1515,
    });
  });

  /** The timeline, answering `status` to the page at `cursor` on the first try only. */
  const failingOnce = (
    fetcher: typeof fetch,
    cursor: string,
    status: number,
  ) => {
    let failed = false;
    const wrapped: typeof fetch = async (input, init) => {
      if (
        !failed &&
        new URL(String(input)).searchParams.get("cursor") === cursor
      ) {
        failed = true;
        return new Response("{}", { status });
      }
      return fetcher(input, init);
    };
    return wrapped;
  };
  const storeKnown = (id: string, publishedAt: string) =>
    db.insert(schema.posts).values({
      profileId: id,
      postId: "known",
      url: "https://x.com/older/status/1",
      text: "known",
      publishedAt,
    });

  it("goes back for new posts a catch-up missed, at the next read", async () => {
    const orgId = "org-older-catchup";
    const id = await account(orgId);
    // Read before, its newest post 20 days old: two pages of new posts since.
    const known = new Date(now.getTime() - 40 * 12 * 3_600_000).toISOString();
    await storeKnown(id, known);
    await boughtAlready(orgId, id, "", 1515);
    const { calls, fetcher } = timeline(12);
    await readMany(
      async () => direct(failingOnce(fetcher, "1", 503)),
      orgId,
      [id],
      { clock: () => now },
    );
    expect(await row(id)).toMatchObject({ catchUpUntil: known });

    calls.length = 0;
    await readMany(async () => direct(fetcher), orgId, [id], {
      clock: () => new Date(now.getTime() + 86_400_000),
    });
    expect(calls.slice(2)).toEqual(["1", "2"]);
    expect(await row(id)).toMatchObject({ catchUpUntil: null });
    // Posts 0-59 from the pages, and the known one.
    expect(await stored(id)).toBe(61);
  });

  it("doesn't buy a handle's history again when it's removed and added back", async () => {
    const orgId = "org-older-readd";
    const id = await account(orgId);
    await db
      .insert(schema.handleHistory)
      .values({ orgId, platform: "x", handle: "older", pages: 1515 });
    const { calls, fetcher } = timeline(12);
    await readMany(async () => direct(fetcher), orgId, [id], {
      clock: () => now,
    });
    // The profile and the first page of posts; no page of history.
    expect(calls).toHaveLength(2);
    expect(await row(id)).toMatchObject({ historyPages: 1515 });
  });

  it("stores what it read and stops the run when a page of history is refused", async () => {
    const orgId = "org-older-refused";
    const id = await account(orgId);
    const project = await projects.createProject(orgId, { name: "Second" });
    const [other] = await projects.addAccounts(orgId, {
      projectId: project.id,
      handles: { x: "other" },
    });
    const { calls, fetcher } = timeline(12);
    const report = await readMany(
      async () => direct(failingOnce(fetcher, "3", 402)),
      orgId,
      [id, other!.id],
      { clock: () => now },
    );
    expect(report.results[id]).toMatchObject({ ok: false, kind: "stop" });
    expect(report).toMatchObject({ remaining: 1 });
    expect(report.stopped).toBeTruthy();
    // The first page and pages 1-2 are stored; the other account isn't tried.
    expect(await stored(id)).toBe(60);
    expect(calls.filter((call) => call.endsWith("profile"))).toHaveLength(1);
  });

  it("sends nothing past the hard stop and gives the day back", async () => {
    const orgId = "org-older-hardstop";
    const id = await account(orgId);
    const { calls, fetcher } = timeline(12);
    const report = await readMany(async () => direct(fetcher), orgId, [id], {
      clock: () => now,
      hardStop: Date.now() - 1,
    });
    expect(calls).toEqual([]);
    expect(report).toMatchObject({ requests: 0, failed: 1 });
    expect(await settings.readState(orgId, now)).toMatchObject({
      requestsToday: 0,
      unread: 1,
    });
  });

  it("stops at the handle's cost cap however many posts are left", async () => {
    const orgId = "org-older-cap";
    const id = await account(orgId);
    // X pages cost $0.00033: $0.50 buys 1515 of them, 1512 already read.
    await boughtAlready(orgId, id, "1", 1512);
    await db.insert(schema.posts).values({
      profileId: id,
      postId: "known",
      url: "https://x.com/older/status/1",
      publishedAt: now.toISOString(),
    });
    const { calls, fetcher } = timeline(0.01, 10_000);
    await readMany(async () => direct(fetcher), orgId, [id], {
      clock: () => now,
    });
    expect(calls.slice(2)).toEqual(["1", "2", "3"]);
    expect(await row(id)).toMatchObject({
      historyCursor: "4",
      historyPages: 1515,
    });
    calls.length = 0;
    await readMany(async () => direct(fetcher), orgId, [id], {
      clock: () => new Date(now.getTime() + 86_400_000),
    });
    expect(calls.slice(2).filter((cursor) => cursor === "4")).toEqual([]);
  });

  it("sends no more pages once the handle changed during the read", async () => {
    const orgId = "org-older-edit";
    const id = await account(orgId);
    const { calls, fetcher } = timeline(12);
    const editing: typeof fetch = async (input, init) => {
      if (new URL(String(input)).searchParams.get("cursor") === "3")
        await db
          .update(schema.profiles)
          .set({ handle: "renamed" })
          .where(eq(schema.profiles.id, id));
      return fetcher(input, init);
    };
    const report = await readMany(async () => direct(editing), orgId, [id], {
      clock: () => now,
    });
    expect(calls.slice(2)).toEqual(["1", "2", "3"]);
    expect(report.results[id]).toMatchObject({ skipped: "changed" });
    expect(await stored(id)).toBe(0);
  });

  it("stops paging at the day's budget and goes on another day", async () => {
    const orgId = "org-older-budget";
    const id = await account(orgId);
    // The cap for one X account is 1626: the read's 3 leave room for 2 pages.
    await db
      .insert(schema.orgSettings)
      .values({ orgId, requestsDate: "2026-12-15", requests: 1621 });
    const { calls, fetcher } = timeline(12);
    await readMany(async () => direct(fetcher), orgId, [id], {
      clock: () => now,
    });
    expect(calls.slice(2)).toEqual(["1", "2"]);
    expect(await row(id)).toMatchObject({
      historyCursor: "3",
      historyPages: 2,
    });
    expect(await settings.readState(orgId, now)).toMatchObject({
      requestsToday: 1626,
    });
  });
  describe("in the background", () => {
    /** A first read that ran out of time before any page of history: the cursor is at page 1. */
    const firstReadCutShort = async (orgId: string) => {
      const id = await account(orgId);
      const { calls, fetcher } = timeline(12);
      await readMany(async () => direct(fetcher), orgId, [id], {
        clock: () => now,
        pagingMs: -1,
      });
      calls.length = 0;
      return { id, calls, fetcher };
    };

    it("waits for the account's first read", async () => {
      const orgId = "org-history-wait";
      const id = await account(orgId);
      const { calls, fetcher } = timeline(12);
      expect(
        await readHistory(async () => direct(fetcher), orgId, id, {
          clock: () => now,
        }),
      ).toEqual({ state: "waiting" });
      expect(calls).toEqual([]);
    });

    it("goes on from where the first read stopped, back to the longest period", async () => {
      const orgId = "org-history-on";
      const { id, calls, fetcher } = await firstReadCutShort(orgId);
      expect(
        await readHistory(async () => direct(fetcher), orgId, id, {
          clock: () => now,
        }),
      ).toEqual({ state: "done", pages: 9 });
      expect(calls).toEqual(["1", "2", "3", "4", "5", "6", "7", "8", "9"]);
      expect(await stored(id)).toBe(200);
      expect(await row(id)).toMatchObject({
        historyCursor: null,
        backfillAt: null,
        historyPages: 9,
        postsFrom: "2026-09-16T06:00:00.000Z",
      });
      // Nothing left: a second step sends nothing.
      calls.length = 0;
      expect(
        await readHistory(async () => direct(fetcher), orgId, id, {
          clock: () => now,
        }),
      ).toEqual({ state: "done", pages: 0 });
      expect(calls).toEqual([]);
    });

    it("leaves the history to a running step at the daily read", async () => {
      const orgId = "org-history-daily";
      const { id, calls, fetcher } = await firstReadCutShort(orgId);
      const next = new Date(now.getTime() + 86_400_000);
      await db
        .update(schema.profiles)
        .set({ backfillAt: next.toISOString() })
        .where(eq(schema.profiles.id, id));
      await readMany(async () => direct(fetcher), orgId, [id], {
        clock: () => next,
      });
      // The profile and its first page of posts; no page of history.
      expect(calls).toHaveLength(2);
      expect(await row(id)).toMatchObject({
        historyCursor: "1",
        historyPages: 0,
      });
    });

    it("stops at the day's budget and leaves the rest to the daily read", async () => {
      const orgId = "org-history-budget";
      const { id, fetcher } = await firstReadCutShort(orgId);
      // The cap for one X account is 1626: room for 2 pages.
      await db
        .update(schema.orgSettings)
        .set({ requests: 1624 })
        .where(eq(schema.orgSettings.orgId, orgId));
      expect(
        await readHistory(async () => direct(fetcher), orgId, id, {
          clock: () => now,
        }),
      ).toMatchObject({ state: "stopped", pages: 2 });
      expect(await row(id)).toMatchObject({
        historyCursor: "3",
        backfillAt: null,
        historyPages: 2,
      });
    });

    it("tries a failed page again at the next step", async () => {
      const orgId = "org-history-retry";
      const { id, calls, fetcher } = await firstReadCutShort(orgId);
      const flaky = failingOnce(fetcher, "3", 503);
      expect(
        await readHistory(async () => direct(flaky), orgId, id, {
          clock: () => now,
        }),
      ).toMatchObject({ state: "retry", pages: 3 });
      expect(await row(id)).toMatchObject({
        historyCursor: "3",
        backfillAt: now.toISOString(),
      });
      expect(
        await readHistory(async () => direct(flaky), orgId, id, {
          clock: () => now,
        }),
      ).toEqual({ state: "done", pages: 7 });
      expect(calls).toEqual(["1", "2", "3", "4", "5", "6", "7", "8", "9"]);
      expect(await stored(id)).toBe(200);
    });

    it("never buys past the handle's cap, even with two steps at once", async () => {
      const orgId = "org-history-race";
      const { id, calls, fetcher } = await firstReadCutShort(orgId);
      await db
        .insert(schema.handleHistory)
        .values({ orgId, platform: "x", handle: "older", pages: 1513 })
        .onConflictDoUpdate({
          target: [
            schema.handleHistory.orgId,
            schema.handleHistory.platform,
            schema.handleHistory.handle,
          ],
          set: { pages: 1513 },
        });
      const step = () =>
        readHistory(async () => direct(fetcher), orgId, id, {
          clock: () => now,
        });
      await Promise.all([step(), step()]);
      expect(calls.length).toBeLessThanOrEqual(2);
      expect(await row(id)).toMatchObject({ historyPages: 1515 });
    });

    it("stops when the platform hands back a cursor it gave before", async () => {
      const orgId = "org-history-circle";
      const { id, calls, fetcher } = await firstReadCutShort(orgId);
      const circling: typeof fetch = async (input, init) => {
        const answer = await fetcher(input, init);
        if (new URL(String(input)).searchParams.get("cursor") !== "2")
          return answer;
        return new Response(
          JSON.stringify({
            ...((await answer.json()) as object),
            next_cursor: "1",
          }),
          { status: 200 },
        );
      };
      expect(
        await readHistory(async () => direct(circling), orgId, id, {
          clock: () => now,
        }),
      ).toEqual({ state: "done", pages: 2 });
      expect(calls).toEqual(["1", "2"]);
      // Its posts aren't known back to the cutoff.
      expect(await row(id)).toMatchObject({
        historyCursor: "2",
        backfillAt: null,
        postsFrom: null,
      });
    });

    it("stops without trying again on a page the platform refuses for good", async () => {
      const orgId = "org-history-gone";
      const { id, fetcher } = await firstReadCutShort(orgId);
      expect(
        await readHistory(
          async () => direct(failingOnce(fetcher, "2", 404)),
          orgId,
          id,
          { clock: () => now },
        ),
      ).toMatchObject({ state: "stopped", pages: 2 });
    });

    it("leaves an edited handle to its own workflow", async () => {
      const orgId = "org-history-edited";
      const { id, calls, fetcher } = await firstReadCutShort(orgId);
      expect(
        await readHistory(async () => direct(fetcher), orgId, id, {
          clock: () => now,
          handle: "before-the-edit",
        }),
      ).toEqual({ state: "done", pages: 0 });
      expect(calls).toEqual([]);
    });

    it("waits out a rate limit instead of stopping", async () => {
      const orgId = "org-history-slow";
      const { id, fetcher } = await firstReadCutShort(orgId);
      expect(
        await readHistory(
          async () => direct(failingOnce(fetcher, "2", 429)),
          orgId,
          id,
          { clock: () => now },
        ),
      ).toMatchObject({ state: "retry", pages: 2, waitSeconds: 60 });
      expect(await row(id)).toMatchObject({ historyCursor: "2" });
    });

    it("stores nothing once another step or a new handle moved the account on", async () => {
      const orgId = "org-history-moved";
      const { id, fetcher } = await firstReadCutShort(orgId);
      const before = await stored(id);
      const moving: typeof fetch = async (input, init) => {
        if (new URL(String(input)).searchParams.get("cursor") === "2")
          await db
            .update(schema.profiles)
            .set({ historyCursor: "7" })
            .where(eq(schema.profiles.id, id));
        return fetcher(input, init);
      };
      expect(
        await readHistory(async () => direct(moving), orgId, id, {
          clock: () => now,
        }),
      ).toMatchObject({ state: "done" });
      expect(await stored(id)).toBe(before);
      expect(await row(id)).toMatchObject({ historyCursor: "7" });
    });
  });
});

describe("first read", () => {
  it("reads a new account in its workflow once, however slow the answer", async () => {
    const orgId = "org-first-workflow";
    const project = await projects.createProject(orgId, { name: "Workflow" });
    const [account] = await projects.addAccounts(orgId, {
      projectId: project.id,
      handles: { x: "patient" },
    });
    const calls: string[] = [];
    const slow: typeof fetch = async (input, init) => {
      calls.push(String(input));
      await new Promise((resolve) => setTimeout(resolve, 30));
      return fixtures(input, init);
    };
    const open = async () => direct(slow);
    expect(await readFirst(open, orgId, account!.id, "other")).toMatchObject({
      read: false,
      retry: false,
      error: null,
    });
    expect(calls).toHaveLength(0);
    expect(await readFirst(open, orgId, account!.id, "patient")).toMatchObject({
      read: true,
      retry: false,
      error: null,
    });
    const sent = calls.length;
    expect(sent).toBeGreaterThan(0);
    await readFirst(open, orgId, account!.id, "patient");
    expect(calls).toHaveLength(sent);
  });

  it("tries a first read again after an answer treg didn't charge for, not after one it did", async () => {
    const orgId = "org-first-again";
    const project = await projects.createProject(orgId, { name: "Again" });
    const [flaky, broken] = await projects
      .addAccounts(orgId, {
        projectId: project.id,
        handles: { x: "flaky" },
      })
      .then(async (first) => [
        first[0]!,
        (
          await projects.addAccounts(orgId, {
            projectId: (await projects.createProject(orgId, { name: "B" })).id,
            handles: { x: "broken" },
          })
        )[0]!,
      ]);
    let status = 503;
    const open = async () =>
      direct(async (input, init) =>
        status === 200 ? fixtures(input, init) : new Response("{}", { status }),
      );
    expect(await readFirst(open, orgId, flaky!.id, "flaky")).toMatchObject({
      read: false,
      retry: true,
    });
    // Shown as still being read while its workflow waits to try again.
    expect(
      (
        await db
          .select()
          .from(schema.profiles)
          .where(eq(schema.profiles.id, flaky!.id))
      )[0]!.lastError,
    ).toBeNull();
    status = 200;
    expect(await readFirst(open, orgId, flaky!.id, "flaky")).toMatchObject({
      read: true,
    });
    status = 400;
    expect(await readFirst(open, orgId, broken!.id, "broken")).toMatchObject({
      read: false,
      retry: false,
    });
  });

  it("doesn't read again a handle the day's read already tried", async () => {
    const orgId = "org-first-retry";
    const project = await projects.createProject(orgId, { name: "First" });
    const [profile] = await projects.addAccounts(orgId, {
      projectId: project.id,
      handles: { x: "first" },
    });
    const calls: string[] = [];
    const down: typeof fetch = async (input) => {
      calls.push(String(input));
      return new Response("{}", { status: 400 });
    };
    await readMany(async () => direct(down), orgId, [profile!.id]);
    expect(calls).toHaveLength(1);
    await projects.readNew(async () => direct(down), orgId, {
      added: [profile!],
    });
    expect(calls).toHaveLength(1);
  });

  it("leaves posts that timed out or got a 5xx to the history workflow", async () => {
    const orgId = "org-first-5xx";
    const project = await projects.createProject(orgId, { name: "5xx" });
    const [account] = await projects.addAccounts(orgId, {
      projectId: project.id,
      handles: { x: "flaky" },
    });
    const postsDown: typeof fetch = async (input, init) =>
      new URL(String(input)).pathname.endsWith("profile")
        ? fixtures(input, init)
        : new Response("{}", { status: 503 });
    await readMany(async () => direct(postsDown), orgId, [account!.id]);
    const profileRow = async () =>
      (
        await db
          .select()
          .from(schema.profiles)
          .where(eq(schema.profiles.id, account!.id))
      )[0]!;
    expect(await profileRow()).toMatchObject({ lastError: null });
    expect((await profileRow()).backfillAt).not.toBeNull();
    const requestsBefore = (
      await db
        .select()
        .from(schema.orgSettings)
        .where(eq(schema.orgSettings.orgId, orgId))
    )[0]!.requests;
    expect(
      await readHistory(async () => direct(postsDown), orgId, account!.id),
    ).toMatchObject({ state: "retry" });
    expect(
      (
        await db
          .select()
          .from(schema.orgSettings)
          .where(eq(schema.orgSettings.orgId, orgId))
      )[0]!.requests,
    ).toBe(requestsBefore);
    await readHistory(async () => direct(fixtures), orgId, account!.id);
    const stored = await db
      .select()
      .from(schema.posts)
      .where(eq(schema.posts.profileId, account!.id));
    expect(stored.length).toBeGreaterThan(0);
  });

  it("leaves posts a rate limit or the run's stop held back to the history workflow", async () => {
    const orgId = "org-first-slow";
    const project = await projects.createProject(orgId, { name: "Slow" });
    const added = await projects.addAccounts(orgId, {
      projectId: project.id,
      handles: { x: "slow" },
    });
    const more = await Promise.all(
      ["two", "three", "four"].map(async (name) => {
        const other = await projects.createProject(orgId, { name });
        return (
          await projects.addAccounts(orgId, {
            projectId: other.id,
            handles: { x: name },
          })
        )[0]!;
      }),
    );
    const accounts = [added[0]!, ...more];
    let limited = false;
    const slowOnce: typeof fetch = async (input, init) => {
      const url = String(input);
      if (
        !limited &&
        !new URL(url).pathname.endsWith("profile") &&
        url.includes("slow")
      ) {
        limited = true;
        return new Response("{}", {
          status: 429,
          headers: { "Retry-After": "60" },
        });
      }
      return fixtures(input, init);
    };
    const { readError } = await projects.readNew(
      async () => direct(slowOnce),
      orgId,
      { added: accounts },
    );
    expect(limited).toBe(true);
    expect(readError).toBeNull();
    for (const account of accounts) {
      await readHistory(async () => direct(fixtures), orgId, account.id);
      const [row] = await db
        .select()
        .from(schema.profiles)
        .where(eq(schema.profiles.id, account.id));
      expect(row!.lastError).toBeNull();
      const days = await db
        .select()
        .from(schema.profileSnapshots)
        .where(eq(schema.profileSnapshots.profileId, account.id));
      expect(days.map((day) => day.postsRead)).toEqual([true]);
      const stored = await db
        .select()
        .from(schema.posts)
        .where(eq(schema.posts.profileId, account.id));
      expect(stored.length).toBeGreaterThan(0);
    }
  });
});

describe("Refresh now", () => {
  const counting = (respond: typeof fetch = fixtures) => {
    const calls: string[] = [];
    const fetcher: typeof fetch = (input, init) => {
      calls.push(String(input));
      return respond(input, init);
    };
    return { calls, open: async () => direct(fetcher) };
  };
  const account = async (orgId: string) => {
    const project = await projects.createProject(orgId, { name: "Refresh" });
    const [profile] = await projects.addAccounts(orgId, {
      projectId: project.id,
      handles: { x: orgId },
    });
    return profile!.id;
  };
  const at = (time: string, day = 15) => new Date(`2026-12-${day}T${time}Z`);
  const profileRow = async (id: string) =>
    (
      await db.select().from(schema.profiles).where(eq(schema.profiles.id, id))
    )[0]!;
  const requestsOf = async (orgId: string) =>
    (
      await db
        .select()
        .from(schema.orgSettings)
        .where(eq(schema.orgSettings.orgId, orgId))
    )[0]?.requests;

  it("reads an account already read today once an hour, and the daily read doesn't pay for it again", async () => {
    const orgId = "org-refresh";
    const id = await account(orgId);
    const { calls, open } = counting();
    await readMany(open, orgId, [id], { clock: () => at("06:00:00") });
    expect(calls).toHaveLength(3);

    const [first, second] = await Promise.all([
      refreshOne(open, orgId, id, () => at("09:00:00")),
      refreshOne(open, orgId, id, () => at("09:00:00")),
    ]);
    expect([first.ok, second.ok].sort()).toEqual([false, true]);
    expect(await refreshOne(open, orgId, id, () => at("09:59:00"))).toEqual({
      ok: false,
      error: "Read less than an hour ago.",
    });
    expect(calls).toHaveLength(6);
    expect(await requestsOf(orgId)).toBe(6);

    expect((await refreshOne(open, orgId, id, () => at("10:00:00"))).ok).toBe(
      true,
    );
    expect(calls).toHaveLength(9);
    await snapshotAll(() => open, { clock: () => at("12:00:00") });
    expect(
      calls.filter(
        (url) => new URL(url).searchParams.get("userName") === orgId,
      ),
    ).toHaveLength(6);
  });

  it("counts a refresh that crosses midnight on the day its requests go out", async () => {
    const orgId = "org-refresh-midnight";
    const id = await account(orgId);
    const { calls, open } = counting();
    await readMany(open, orgId, [id], {
      clock: () => new Date("2026-12-14T06:00:00Z"),
    });
    let now = new Date("2026-12-14T23:59:59Z");
    const opening = async () => {
      now = new Date("2026-12-15T00:00:01Z");
      return open();
    };
    expect((await refreshOne(opening, orgId, id, () => now)).ok).toBe(true);
    expect(calls).toHaveLength(6);
    await readMany(open, orgId, [id], { clock: () => now });
    expect(calls).toHaveLength(6);
    const [counter] = await db
      .select()
      .from(schema.orgSettings)
      .where(eq(schema.orgSettings.orgId, orgId));
    expect(counter).toMatchObject({ requestsDate: "2026-12-15", requests: 3 });
  });

  it("waits an hour from the handle's last read, across removing it, adding it again and midnight", async () => {
    const orgId = "org-refresh-readd";
    const project = await projects.createProject(orgId, { name: "Readd" });
    const { calls, open } = counting();
    const readd = async () =>
      (
        await projects.addAccounts(orgId, {
          projectId: project.id,
          handles: { x: "readd" },
        })
      )[0]!.id;
    let id = await readd();
    expect(
      (await refreshOne(open, orgId, id, () => at("23:30:00", 14))).ok,
    ).toBe(true);
    await projects.removeAccount(orgId, id);
    id = await readd();
    expect(await refreshOne(open, orgId, id, () => at("00:10:00"))).toEqual({
      ok: false,
      error: "Read less than an hour ago.",
    });
    expect(calls).toHaveLength(3);
    expect(
      await tabs.accountPage(orgId, { profileId: id, days: 7 }, at("00:10:00")),
    ).toMatchObject({ refresh: { nextAt: "2026-12-15T00:30:00.000Z" } });
  });

  it("doesn't refresh over the first read or a read still running", async () => {
    const orgId = "org-refresh-busy";
    const id = await account(orgId);
    let letThrough!: () => void;
    const gate = new Promise<void>((resolve) => (letThrough = resolve));
    const { calls, open } = counting(async (input, init) => {
      await gate;
      return fixtures(input, init);
    });
    const daily = readMany(open, orgId, [id], { clock: () => at("06:00:00") });
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    expect((await refreshOne(open, orgId, id, () => at("06:00:30"))).ok).toBe(
      false,
    );
    letThrough();
    expect((await daily).read).toBe(1);
    expect(calls).toHaveLength(3);
    expect((await refreshOne(open, orgId, id, () => at("06:59:00"))).ok).toBe(
      false,
    );
    expect(calls).toHaveLength(3);
  });

  it("is the day's read before 06:00, and one treg answered 5xx is read again that day", async () => {
    const orgId = "org-refresh-early";
    const id = await account(orgId);
    let down = true;
    const { calls, open } = counting(async (input, init) =>
      down ? new Response("{}", { status: 503 }) : fixtures(input, init),
    );
    expect(await refreshOne(open, orgId, id, () => at("01:00:00"))).toEqual({
      ok: false,
      error: "treg answered 503. Next try: the next read.",
    });
    await snapshotAll(() => open, { clock: () => at("06:00:00") });
    down = false;
    await snapshotAll(() => open, { clock: () => at("06:20:00") });
    await snapshotAll(() => open, { clock: () => at("06:40:00") });
    expect(calls.filter((url) => url.includes(orgId)).length).toBe(5);
    expect(await profileRow(id)).toMatchObject({
      lastError: null,
      lastSnapshotAt: at("06:20:00").toISOString(),
    });
  });

  it("counts against the day's budget only what treg charged for", async () => {
    const orgId = "org-daily-partial";
    const id = await account(orgId);
    const { open } = counting(async (input, init) =>
      new URL(String(input)).pathname.endsWith("profile")
        ? fixtures(input, init)
        : new Response("{}", { status: 503 }),
    );
    await snapshotAll(() => open, { clock: () => at("06:00:00") });
    expect((await profileRow(id)).lastSnapshotAt).toBe(
      at("06:00:00").toISOString(),
    );
    expect(await requestsOf(orgId)).toBe(1);
  });

  it("doesn't read again the same day after an answer treg charges for", async () => {
    const orgId = "org-daily-charged";
    const id = await account(orgId);
    const { calls, open } = counting(
      async () => new Response("{}", { status: 400 }),
    );
    await snapshotAll(() => open, { clock: () => at("06:00:00") });
    await snapshotAll(() => open, { clock: () => at("06:20:00") });
    expect(calls.filter((url) => url.includes(orgId))).toHaveLength(1);
    expect((await profileRow(id)).lastError).toBe("treg answered 400.");
  });

  it("counts against the day's request budget", async () => {
    const orgId = "org-refresh-budget";
    const id = await account(orgId);
    await db.insert(schema.orgSettings).values({
      orgId,
      requestsDate: "2026-12-15",
      requests: 1624,
    });
    const { calls, open } = counting();
    expect(
      await refreshOne(open, orgId, id, () => new Date("2026-12-15T09:00:00Z")),
    ).toMatchObject({ ok: false, error: expect.stringMatching(/budget/) });
    expect(calls).toHaveLength(0);
    expect(await requestsOf(orgId)).toBe(1624);
  });

  it("stops at a refused key and isn't tried again within the hour", async () => {
    const orgId = "org-refresh-refused";
    const id = await account(orgId);
    const { calls, open } = counting(
      async () => new Response("{}", { status: 401 }),
    );
    const now = new Date("2026-12-15T09:00:00Z");
    expect(await refreshOne(open, orgId, id, () => now)).toMatchObject({
      ok: false,
    });
    expect(calls).toHaveLength(1);
    expect(await requestsOf(orgId)).toBe(1);
    expect((await refreshOne(open, orgId, id, () => now)).ok).toBe(false);
    expect(calls).toHaveLength(1);
  });
});

describe(`${MAX_PROFILES} accounts`, () => {
  it("reads, ranks, shows and exports a full organization within D1's 100 bound parameters", async () => {
    const orgId = "org-full";
    const project = await projects.createProject(orgId, { name: "Full" });
    const competitorIds = Array.from({ length: MAX_PROFILES - 1 }, () =>
      crypto.randomUUID(),
    );
    for (let i = 0; i < competitorIds.length; i += 10) {
      await db.insert(schema.competitors).values(
        competitorIds.slice(i, i + 10).map((id, j) => ({
          id,
          orgId,
          projectId: project.id,
          name: `Rival ${i + j}`,
        })),
      );
      await db.insert(schema.profiles).values(
        competitorIds.slice(i, i + 10).map((competitorId, j) => ({
          id: crypto.randomUUID(),
          orgId,
          projectId: project.id,
          competitorId,
          platform: "x" as const,
          handle: `rival${i + j}`,
        })),
      );
    }
    const [own] = await projects.addAccounts(orgId, {
      projectId: project.id,
      handles: { x: "own" },
    });
    await expect(
      projects.addAccounts(orgId, {
        projectId: project.id,
        handles: { tiktok: "over" },
      }),
    ).rejects.toThrow(/tracks 100 accounts/);
    const ids = (
      await db
        .select({ id: schema.profiles.id })
        .from(schema.profiles)
        .where(eq(schema.profiles.orgId, orgId))
    ).map((row) => row.id);
    expect(ids).toHaveLength(MAX_PROFILES);

    const day = (date: string) => () => new Date(`${date}T06:00:00Z`);
    const first = await readMany(async () => direct(fixtures), orgId, ids, {
      clock: day("2026-12-04"),
      concurrency: 3,
    });
    expect(first).toMatchObject({
      read: MAX_PROFILES,
      failed: 0,
      requests: 3 * MAX_PROFILES,
      stopped: null,
    });
    // A day later each post has one more like, so every post gained in the period.
    const liked: typeof fetch = async (input) => {
      if (!new URL(String(input)).pathname.endsWith("posts"))
        return fixtures(input);
      const tweets = xTweets.tweets.map((tweet) => ({
        ...tweet,
        likeCount: tweet.likeCount + 1,
      }));
      return new Response(JSON.stringify({ ...xTweets, tweets }), {
        status: 200,
      });
    };
    const second = await readMany(async () => direct(liked), orgId, ids, {
      clock: day("2026-12-11"),
      concurrency: 3,
    });
    expect(second.read).toBe(MAX_PROFILES);
    expect(
      await settings.readState(orgId, new Date("2026-12-11T12:00:00Z")),
    ).toMatchObject({
      accounts: MAX_PROFILES,
      requestsToday: 3 * MAX_PROFILES,
      dailyCap: 106 * MAX_PROFILES + 20 + 1500,
    });

    const now = new Date("2026-12-11T12:00:00Z");
    const accounts = await tabs.accountsTab(
      orgId,
      { projectId: project.id, days: 7 },
      now,
    );
    expect(accounts.accounts).toHaveLength(1);
    const competition = await tabs.competitionTab(
      orgId,
      { projectId: project.id, days: 7 },
      now,
    );
    expect(competition.brands).toHaveLength(MAX_PROFILES);
    expect(
      await tabs.topPosts(orgId, { projectId: project.id, limit: 50 }, now),
    ).toHaveLength(50);
    expect((await tabs.bestPostByAccount(orgId, project.id, 7, now)).size).toBe(
      MAX_PROFILES,
    );
    expect(
      (await tabs.accountHistory(orgId, { profileId: own!.id, days: 30 }, now))
        .followers,
    ).toHaveLength(2);
    const files = await exportData(orgId, { format: "json" });
    expect(JSON.parse(files[0]!.body).accounts).toHaveLength(MAX_PROFILES);
  }, 30_000);
});
