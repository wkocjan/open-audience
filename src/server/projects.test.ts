import { getSettings } from "./settings";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import * as schema from "@/db/schema";
import { testDatabase, type TestDatabase } from "@/test/database";
import { ScrapeError, type Source } from "./scrape";
import type { Platform } from "@/db/schema";
import { MAX_PROFILES } from "./profiles";
import xProfile from "./fixtures/x-profile.json";
import xTweets from "./fixtures/x-tweets.json";
import tiktokProfile from "./fixtures/tiktok-profile.json";

const testDb = vi.hoisted(() => ({ current: null as unknown }));
vi.mock("@/db", () => ({
  get db() {
    return testDb.current;
  },
}));

const projects = await import("./projects");
const snapshot = await import("./snapshot");
const settings = await import("./settings");
const exporter = await import("./export");
const tabs = await import("./tabs");

let db: TestDatabase;
let dispose: (() => Promise<void>) | undefined;
beforeAll(async () => {
  ({ db, dispose } = await testDatabase());
  testDb.current = db;
});
afterAll(() => dispose?.());

/** An X account's Replies tab with no replies. */
const noReplies = { data: { timeline: [], next_cursor: null } };

const counting = () => {
  const calls: string[] = [];
  const fetcher: typeof fetch = async (input) => {
    const { pathname } = new URL(String(input));
    calls.push(pathname);
    const body = pathname.endsWith("profile")
      ? xProfile
      : pathname.endsWith("tweet-replies")
        ? noReplies
        : xTweets;
    return new Response(JSON.stringify(body), { status: 200 });
  };
  return { fetcher, calls };
};

const addAccount = async (
  orgId: string,
  input: { projectId: string; platform: Platform; handle: string },
) =>
  (
    await projects.addAccounts(orgId, {
      projectId: input.projectId,
      handles: { [input.platform]: input.handle },
    })
  )[0]!;

const direct = (fetcher: typeof fetch): Source => ({ fetch: fetcher });
const asSource = (source: typeof fetch | Source) =>
  typeof source === "function" ? direct(source) : source;

const readAt = async (
  fetcher: typeof fetch | Source,
  orgId: string,
  profileId: string,
  now: Date,
) =>
  (
    await snapshot.readMany(async () => asSource(fetcher), orgId, [profileId], {
      clock: () => now,
    })
  ).results[profileId];

const admin = (orgId: string) => ({ orgId, orgRole: "admin" });

describe("accounts", () => {
  it("keeps one own account per platform in a project", async () => {
    const project = await projects.createProject("org-1", {
      name: "Routeloop",
    });
    await addAccount("org-1", {
      projectId: project.id,
      platform: "x",
      handle: "@Route",
    });
    await expect(
      addAccount("org-1", {
        projectId: project.id,
        platform: "x",
        handle: "other",
      }),
    ).rejects.toThrow(/already has a X account/);
  });

  it("keeps the browser's time zone from the first project, and no later one", async () => {
    await projects.createProject("org-tz", {
      name: "A",
      timezone: "Europe/Warsaw",
    });
    await projects.createProject("org-tz", {
      name: "B",
      timezone: "America/New_York",
    });
    expect((await getSettings("org-tz")).timezone).toBe("Europe/Warsaw");
  });

  it("tracks a handle in one place per organization", async () => {
    const a = await projects.createProject("org-2", { name: "A" });
    const b = await projects.createProject("org-2", { name: "B" });
    await addAccount("org-2", {
      projectId: a.id,
      platform: "tiktok",
      handle: "shared",
    });
    await expect(
      addAccount("org-2", {
        projectId: b.id,
        platform: "tiktok",
        handle: "shared",
      }),
    ).rejects.toThrow(/already tracked in A/);
    await expect(
      projects.upsertCompetitor("org-2", {
        projectId: b.id,
        name: "Rival",
        handles: { tiktok: "shared" },
      }),
    ).rejects.toThrow(/already tracked in A/);
  });

  it("adds several own accounts in one save", async () => {
    const project = await projects.createProject("org-50", {
      name: "Routeloop",
    });
    const added = await projects.addAccounts("org-50", {
      projectId: project.id,
      handles: {
        x: "@Route",
        instagram: "https://instagram.com/route.ig",
        tiktok: " ",
      },
    });
    expect(
      added
        .map((row) => [
          row.platform,
          row.handle,
          row.competitorId,
          row.projectId,
        ])
        .sort(),
    ).toEqual([
      ["instagram", "route.ig", null, project.id],
      ["x", "route", null, project.id],
    ]);
  });

  it("saves none of the accounts when one handle is refused", async () => {
    const a = await projects.createProject("org-51", { name: "A" });
    const b = await projects.createProject("org-51", { name: "B" });
    await addAccount("org-51", {
      projectId: a.id,
      platform: "tiktok",
      handle: "shared",
    });
    await addAccount("org-51", {
      projectId: b.id,
      platform: "youtube",
      handle: "bee",
    });
    await expect(
      projects.addAccounts("org-51", {
        projectId: b.id,
        handles: { x: "fresh", tiktok: "shared", youtube: "other" },
      }),
    ).rejects.toMatchObject({
      fields: {
        tiktok: expect.stringMatching(/already tracked in A/),
        youtube: "This project already has a YouTube account.",
      },
    });
    const inB = await db
      .select()
      .from(schema.profiles)
      .where(eq(schema.profiles.projectId, b.id));
    expect(inB.map((row) => row.handle)).toEqual(["bee"]);
  });

  it("keeps history when a handle is fixed", async () => {
    const project = await projects.createProject("org-3", { name: "P" });
    const profile = await addAccount("org-3", {
      projectId: project.id,
      platform: "youtube",
      handle: "typo",
    });
    await db.insert(schema.profileSnapshots).values({
      profileId: profile.id,
      date: "2026-12-01",
      followers: 5,
      postsRead: true,
    });
    const fixed = await projects.editAccountHandle("org-3", {
      profileId: profile.id,
      handle: "right",
    });
    expect(fixed).toMatchObject({
      id: profile.id,
      handle: "right",
      lastSnapshotAt: null,
    });
    expect(await db.select().from(schema.profileSnapshots)).toHaveLength(1);
  });

  it("deletes a project with its accounts, competitors and history", async () => {
    const project = await projects.createProject("org-4", { name: "Gone" });
    const keep = await projects.createProject("org-4", { name: "Kept" });
    const own = await addAccount("org-4", {
      projectId: project.id,
      platform: "x",
      handle: "gone",
    });
    await addAccount("org-4", {
      projectId: keep.id,
      platform: "x",
      handle: "kept",
    });
    await projects.upsertCompetitor("org-4", {
      projectId: project.id,
      name: "Rival",
      handles: { instagram: "rival4" },
    });
    await db.insert(schema.profileSnapshots).values({
      profileId: own.id,
      date: "2026-12-01",
      followers: 5,
      postsRead: true,
    });
    await expect(
      projects.deleteProject({ orgId: "org-4", orgRole: "member" }, project.id),
    ).rejects.toThrow(/owner or admin/);
    await projects.deleteProject(admin("org-4"), project.id);
    const left = await db.select().from(schema.profiles);
    expect(
      left.filter((row) => row.orgId === "org-4").map((row) => row.handle),
    ).toEqual(["kept"]);
    expect(await db.select().from(schema.competitors)).toEqual(
      expect.not.arrayContaining([
        expect.objectContaining({ projectId: project.id }),
      ]),
    );
  });

  it("renames a project", async () => {
    const project = await projects.createProject("org-r", {
      name: "My project",
    });
    await projects.renameProject("org-r", {
      projectId: project.id,
      name: " Personal ",
    });
    expect((await projects.findProject("org-r", project.id))?.name).toBe(
      "Personal",
    );
  });

  it("rejects ids from another organization", async () => {
    const project = await projects.createProject("org-5", { name: "Mine" });
    const profile = await addAccount("org-5", {
      projectId: project.id,
      platform: "x",
      handle: "five",
    });
    const { competitor } = await projects.upsertCompetitor("org-5", {
      projectId: project.id,
      name: "Rival",
      handles: { x: "rival5" },
    });
    await expect(
      projects.deleteProject(admin("org-6"), project.id),
    ).rejects.toThrow(projects.NotFound);
    await expect(
      projects.renameProject("org-6", {
        projectId: project.id,
        name: "Theirs",
      }),
    ).rejects.toThrow(projects.NotFound);
    await expect(projects.removeAccount("org-6", profile.id)).rejects.toThrow(
      projects.NotFound,
    );
    await expect(
      addAccount("org-6", {
        projectId: project.id,
        platform: "tiktok",
        handle: "x",
      }),
    ).rejects.toThrow(projects.NotFound);
    await expect(
      projects.removeCompetitor("org-6", {
        projectId: project.id,
        competitorId: competitor.id,
      }),
    ).rejects.toThrow(projects.NotFound);
    const other = await projects.createProject("org-6", { name: "Theirs" });
    await expect(
      projects.upsertCompetitor("org-6", {
        projectId: other.id,
        competitorId: competitor.id,
        name: "Taken",
        handles: { x: "y" },
      }),
    ).rejects.toThrow(projects.NotFound);
  });
});

describe("competitors", () => {
  it("adds, changes and removes accounts by platform", async () => {
    const project = await projects.createProject("org-7", { name: "P" });
    await expect(
      projects.upsertCompetitor("org-7", {
        projectId: project.id,
        name: "Empty",
        handles: { x: " " },
      }),
    ).rejects.toThrow(/at least one/);
    const first = await projects.upsertCompetitor("org-7", {
      projectId: project.id,
      name: "Stridemap",
      handles: { x: "stride", instagram: "stride" },
    });
    expect(first.added.map((p) => p.platform).sort()).toEqual([
      "instagram",
      "x",
    ]);
    const second = await projects.upsertCompetitor("org-7", {
      projectId: project.id,
      competitorId: first.competitor.id,
      name: "Stridemap Inc",
      handles: { instagram: "", tiktok: "stride", x: "stride_hq" },
      before: { x: "stride", instagram: "stride" },
    });
    expect(second.added.map((p) => p.platform)).toEqual(["tiktok"]);
    expect(second.changed.map((p) => [p.platform, p.handle])).toEqual([
      ["x", "stride_hq"],
    ]);
    // A save that leaves a platform out keeps that account as it is.
    await projects.upsertCompetitor("org-7", {
      projectId: project.id,
      competitorId: first.competitor.id,
      name: "Stridemap",
      handles: {},
    });
    const accounts = await db.select().from(schema.profiles);
    expect(
      accounts
        .filter((row) => row.competitorId === first.competitor.id)
        .map((row) => [row.platform, row.handle])
        .sort(),
    ).toEqual([
      ["tiktok", "stride"],
      ["x", "stride_hq"],
    ]);
    await projects.removeCompetitor("org-7", {
      projectId: project.id,
      competitorId: first.competitor.id,
    });
    expect(
      (await db.select().from(schema.profiles)).filter(
        (row) => row.orgId === "org-7",
      ),
    ).toEqual([]);
  });
});

describe("limits", () => {
  it("keeps one own account per platform when two adds race", async () => {
    const project = await projects.createProject("org-30", { name: "P" });
    const results = await Promise.allSettled([
      addAccount("org-30", {
        projectId: project.id,
        platform: "facebook",
        handle: "one",
      }),
      addAccount("org-30", {
        projectId: project.id,
        platform: "facebook",
        handle: "two",
      }),
    ]);
    expect(
      results.filter((result) => result.status === "fulfilled"),
    ).toHaveLength(1);
    const [refused] = results.filter((result) => result.status === "rejected");
    expect((refused as PromiseRejectedResult).reason.message).toMatch(
      /already has a Facebook account/,
    );
  });

  it("stops at the profile cap at insert time, and a competitor save lands whole or not at all", async () => {
    const project = await projects.createProject("org-31", { name: "P" });
    for (let i = 0; i < MAX_PROFILES - 1; i++) {
      await projects.upsertCompetitor("org-31", {
        projectId: project.id,
        name: `R${i}`,
        handles: { x: `r${i}` },
      });
    }
    const before = await db.select().from(schema.competitors);
    await expect(
      projects.upsertCompetitor("org-31", {
        projectId: project.id,
        name: "Two more",
        handles: { x: "late1", tiktok: "late2" },
      }),
    ).rejects.toThrow(new RegExp(`tracks ${MAX_PROFILES} accounts`));
    expect(await db.select().from(schema.competitors)).toHaveLength(
      before.length,
    );
    await addAccount("org-31", {
      projectId: project.id,
      platform: "x",
      handle: "last",
    });
    await expect(
      addAccount("org-31", {
        projectId: project.id,
        platform: "tiktok",
        handle: "over",
      }),
    ).rejects.toThrow(new RegExp(`tracks ${MAX_PROFILES} accounts`));
  });

  it("won't let the tools replace a competitor's account on a platform", async () => {
    const project = await projects.createProject("org-32", { name: "P" });
    const first = await projects.addProfile("org-32", {
      projectId: project.id,
      platform: "x",
      handle: "acme",
      competitor: "Acme",
    });
    await projects.upsertCompetitor("org-32", {
      projectId: project.id,
      competitorId: first.profile.competitorId!,
      name: "Acme",
      handles: { x: "acme_support" },
      before: { x: "acme" },
    });
    await expect(
      projects.addProfile("org-32", {
        projectId: project.id,
        platform: "x",
        handle: "acme",
        competitor: "Acme",
      }),
    ).rejects.toThrow(/already has a X account, @acme_support/);
    const [kept] = await db
      .select()
      .from(schema.profiles)
      .where(eq(schema.profiles.id, first.profile.id));
    expect(kept!.handle).toBe("acme_support");
  });

  it("saves none of a competitor edit when a teammate changed one of its accounts meanwhile", async () => {
    const project = await projects.createProject("org-edit-race", {
      name: "P",
    });
    const { competitor, added } = await projects.upsertCompetitor(
      "org-edit-race",
      {
        projectId: project.id,
        name: "Rival",
        handles: { x: "rival", instagram: "rival.ig" },
      },
    );
    const x = added.find((profile) => profile.platform === "x")!;
    const batch = db.batch.bind(db);
    vi.spyOn(db, "batch").mockImplementationOnce(async (queries) => {
      await projects.editAccountHandle("org-edit-race", {
        profileId: x.id,
        handle: "teammate",
      });
      return batch(queries);
    });
    await expect(
      projects.upsertCompetitor("org-edit-race", {
        projectId: project.id,
        competitorId: competitor.id,
        name: "Renamed",
        handles: { x: "mine", instagram: "" },
        before: { x: "rival", instagram: "rival.ig" },
      }),
    ).rejects.toThrow(/changed while you edited it/);
    const [kept] = await db
      .select()
      .from(schema.competitors)
      .where(eq(schema.competitors.id, competitor.id));
    expect(kept!.name).toBe("Rival");
    const accounts = await db
      .select()
      .from(schema.profiles)
      .where(eq(schema.profiles.competitorId, competitor.id));
    expect(accounts.map((profile) => profile.handle).sort()).toEqual([
      "rival.ig",
      "teammate",
    ]);
  });

  it("refuses a form opened before a teammate corrected the account it removes", async () => {
    const orgId = "org-stale-form";
    const project = await projects.createProject(orgId, { name: "P" });
    const { competitor, added } = await projects.upsertCompetitor(orgId, {
      projectId: project.id,
      name: "Rival",
      handles: { x: "typo", instagram: "rival.ig" },
    });
    const opened = { x: "typo", instagram: "rival.ig" };
    await projects.upsertCompetitor(orgId, {
      projectId: project.id,
      competitorId: competitor.id,
      name: "Rival",
      handles: { x: "rival" },
      before: opened,
    });
    await expect(
      projects.upsertCompetitor(orgId, {
        projectId: project.id,
        competitorId: competitor.id,
        name: "Rival",
        handles: { x: "" },
        before: opened,
      }),
    ).rejects.toThrow(/changed while you edited it/);
    const [x] = await db
      .select()
      .from(schema.profiles)
      .where(
        eq(
          schema.profiles.id,
          added.find((profile) => profile.platform === "x")!.id,
        ),
      );
    expect(x!.handle).toBe("rival");
  });

  it("keeps a competitor's last account when two saves remove the others at once", async () => {
    const orgId = "org-remove-race";
    const project = await projects.createProject(orgId, { name: "P" });
    const before = { x: "rival", instagram: "rival.ig" };
    const { competitor } = await projects.upsertCompetitor(orgId, {
      projectId: project.id,
      name: "Rival",
      handles: before,
    });
    const results = await Promise.allSettled(
      (["x", "instagram"] as const).map((platform) =>
        projects.upsertCompetitor(orgId, {
          projectId: project.id,
          competitorId: competitor.id,
          name: "Rival",
          handles: { [platform]: "" },
          before,
        }),
      ),
    );
    expect(results.map((result) => result.status).sort()).toEqual([
      "fulfilled",
      "rejected",
    ]);
    const accounts = await db
      .select()
      .from(schema.profiles)
      .where(eq(schema.profiles.competitorId, competitor.id));
    expect(accounts).toHaveLength(1);
  });

  it("adds two accounts for a new competitor at once under one name", async () => {
    const orgId = "org-same-name";
    const project = await projects.createProject(orgId, { name: "P" });
    await Promise.all(
      (["x", "instagram"] as const).map((platform) =>
        projects.addProfile(orgId, {
          projectId: project.id,
          platform,
          handle: "rival",
          competitor: "Rival",
        }),
      ),
    );
    const list = await db
      .select()
      .from(schema.competitors)
      .where(eq(schema.competitors.orgId, orgId));
    expect(list).toHaveLength(1);
    const accounts = await db
      .select()
      .from(schema.profiles)
      .where(eq(schema.profiles.competitorId, list[0]!.id));
    expect(accounts).toHaveLength(2);
  });

  it("never lets the tools replace an account a teammate adds meanwhile", async () => {
    const project = await projects.createProject("org-add-race", {
      name: "P",
    });
    const { competitor } = await projects.upsertCompetitor("org-add-race", {
      projectId: project.id,
      name: "Rival",
      handles: { x: "rival" },
    });
    // The teammate's account lands right after the tools checked the platform was free.
    const select = db.select.bind(db);
    let selects = 0;
    vi.spyOn(db, "select").mockImplementation(((...args: []) => {
      const builder = select(...args);
      if (++selects !== 4) return builder;
      const from = builder.from.bind(builder);
      return Object.assign(builder, {
        from: (table: typeof schema.profiles) => {
          const query = from(table);
          const then = query.then.bind(query);
          return Object.assign(query, {
            then: (resolve: never, reject: never) =>
              then(async (rows) => {
                await projects.upsertCompetitor("org-add-race", {
                  projectId: project.id,
                  competitorId: competitor.id,
                  name: "Rival",
                  handles: { tiktok: "theirs" },
                });
                return rows;
              }).then(resolve, reject),
          });
        },
      });
    }) as typeof db.select);
    try {
      await expect(
        projects.addProfile("org-add-race", {
          projectId: project.id,
          platform: "tiktok",
          handle: "mine",
          competitor: "Rival",
        }),
      ).rejects.toThrow(/already has a TikTok account/);
    } finally {
      vi.mocked(db.select).mockRestore();
    }
    const accounts = await db
      .select()
      .from(schema.profiles)
      .where(eq(schema.profiles.competitorId, competitor.id));
    expect(accounts.map((profile) => profile.handle).sort()).toEqual([
      "rival",
      "theirs",
    ]);
  });

  it("removes a competitor with its last account", async () => {
    const project = await projects.createProject("org-33", { name: "P" });
    const { competitor, added: toRead } = await projects.upsertCompetitor(
      "org-33",
      {
        projectId: project.id,
        name: "Rival",
        handles: { x: "rv33", tiktok: "rv33" },
      },
    );
    await projects.removeAccount("org-33", toRead[0]!.id);
    expect(
      await db
        .select()
        .from(schema.competitors)
        .where(eq(schema.competitors.id, competitor.id)),
    ).toHaveLength(1);
    await projects.removeAccount("org-33", toRead[1]!.id);
    expect(
      await db
        .select()
        .from(schema.competitors)
        .where(eq(schema.competitors.id, competitor.id)),
    ).toEqual([]);
  });
});

describe("reads", () => {
  const answering =
    (status: number, body: unknown = {}, calls: string[] = []): typeof fetch =>
    async (input) => {
      calls.push(new URL(String(input)).pathname);
      return new Response(JSON.stringify(body), { status });
    };
  const counter = async (orgId: string) =>
    (
      await db
        .select()
        .from(schema.orgSettings)
        .where(eq(schema.orgSettings.orgId, orgId))
    )[0]?.requests ?? 0;
  const row = async (id: string) =>
    (
      await db.select().from(schema.profiles).where(eq(schema.profiles.id, id))
    )[0]!;

  it("claims a profile once a day, even for two callers at once", async () => {
    const project = await projects.createProject("org-8", { name: "P" });
    const profile = await addAccount("org-8", {
      projectId: project.id,
      platform: "x",
      handle: "eight",
    });
    const { fetcher, calls } = counting();
    const now = new Date("2026-12-11T06:00:00Z");
    const [a, b] = await Promise.all([
      readAt(fetcher, "org-8", profile.id, now),
      readAt(fetcher, "org-8", profile.id, now),
    ]);
    expect(
      [a, b].filter((result) => result?.ok && "posts" in result),
    ).toHaveLength(1);
    expect(calls).toHaveLength(3);
    expect(await counter("org-8")).toBe(3);
    expect(
      await readAt(
        fetcher,
        "org-8",
        profile.id,
        new Date("2026-12-11T20:00:00Z"),
      ),
    ).toMatchObject({
      skipped: "readToday",
    });
    expect(
      await readAt(
        fetcher,
        "org-8",
        profile.id,
        new Date("2026-12-12T06:00:00Z"),
      ),
    ).toMatchObject({
      ok: true,
      requests: 3,
    });
    expect(calls).toHaveLength(6);
  });

  it("tries a failed account once a day", async () => {
    const project = await projects.createProject("org-9", { name: "P" });
    const profile = await addAccount("org-9", {
      projectId: project.id,
      platform: "x",
      handle: "nine",
    });
    const calls: string[] = [];
    const failing = answering(400, {}, calls);
    expect(
      await readAt(
        failing,
        "org-9",
        profile.id,
        new Date("2026-12-11T06:00:00Z"),
      ),
    ).toMatchObject({
      ok: false,
      kind: "account",
    });
    expect(
      await readAt(
        failing,
        "org-9",
        profile.id,
        new Date("2026-12-11T23:59:00Z"),
      ),
    ).toMatchObject({
      skipped: "readToday",
    });
    expect(
      await settings.readState("org-9", new Date("2026-12-11T12:00:00Z")),
    ).toMatchObject({ unread: 0, requestsToday: 1 });
    expect(calls).toHaveLength(1);
    expect(
      await readAt(
        failing,
        "org-9",
        profile.id,
        new Date("2026-12-12T06:00:00Z"),
      ),
    ).toMatchObject({ ok: false });
    expect(calls).toHaveLength(2);
  });

  it.each([
    [401, "stop", 1],
    [402, "stop", 1],
    [403, "stop", 1],
    [429, "stop", 1],
    [404, "missing", 1],
    [500, "transient", 1],
    [400, "account", 1],
  ] as const)(
    "counts what a %i sends and nothing more",
    async (status, kind, sent) => {
      const again = status === 429 || status >= 500;
      const orgId = `org-status-${status}`;
      const project = await projects.createProject(orgId, { name: "P" });
      const profile = await addAccount(orgId, {
        projectId: project.id,
        platform: "x",
        handle: "acct",
      });
      const calls: string[] = [];
      const report = await snapshot.readMany(
        async () => direct(answering(status, { message: "no" }, calls)),
        orgId,
        [profile.id],
        {
          clock: () => new Date("2026-12-11T06:00:00Z"),
        },
      );
      expect(report.results[profile.id]).toMatchObject({
        ok: false,
        kind,
        requests: sent,
      });
      expect(calls).toHaveLength(sent);
      // The day's budget counts only what treg charged for.
      expect(await counter(orgId)).toBe(again ? 0 : sent);
      const after = await row(profile.id);
      // A request treg charged for is the day's attempt; a 5xx or a 429 leaves the day to a later read.
      expect(after.lastAttemptAt === null).toBe(again);
      expect(after.lastError).not.toBeNull();
      expect(after.paused).toBe(kind === "missing");
      expect(report.stopped !== null).toBe(kind === "stop");
      const later = await readAt(
        answering(200, xProfile, calls),
        orgId,
        profile.id,
        new Date("2026-12-11T13:00:00Z"),
      );
      expect(later && "skipped" in later ? later.skipped : null).toBe(
        again ? null : kind === "missing" ? "paused" : "readToday",
      );
    },
  );

  it("stops the run at the first failure no account can get past", async () => {
    const project = await projects.createProject("org-stop", { name: "P" });
    const added = await projects.addAccounts("org-stop", {
      projectId: project.id,
      handles: { x: "a", tiktok: "b", youtube: "c" },
    });
    const calls: string[] = [];
    const report = await snapshot.readMany(
      async () => direct(answering(402, {}, calls)),
      "org-stop",
      added.map((profile) => profile.id),
      { clock: () => new Date("2026-12-11T06:00:00Z") },
    );
    expect(calls).toHaveLength(1);
    expect(report).toMatchObject({
      read: 0,
      failed: 1,
      remaining: 2,
      requests: 1,
    });
    expect(report.stopped).toMatch(/balance/i);
  });

  it("goes on to the other accounts when treg asks too much for one", async () => {
    const project = await projects.createProject("org-dear", { name: "P" });
    const added = await projects.addAccounts("org-dear", {
      projectId: project.id,
      handles: { linkedin: "dear", tiktok: "fine" },
    });
    const id = (platform: Platform) =>
      added.find((profile) => profile.platform === platform)!.id;
    const calls: string[] = [];
    const report = await snapshot.readMany(
      async () =>
        direct(async (input) => {
          const { pathname } = new URL(String(input));
          calls.push(pathname);
          return pathname.includes("linkedin")
            ? new Response("{}", {
                status: 402,
                headers: { "X-Treg-Error-Code": "route_max_cost" },
              })
            : new Response(JSON.stringify(tiktokProfile), { status: 200 });
        }),
      "org-dear",
      [id("linkedin"), id("tiktok")],
      { clock: () => new Date("2026-12-11T06:00:00Z"), concurrency: 1 },
    );
    expect(report.stopped).toBeFalsy();
    expect(report.results[id("linkedin")]).toMatchObject({ kind: "account" });
    expect(calls).toContain("/call/scrapecreators/v1/tiktok/profile");
  });

  it("sends nothing more once another account's read stopped the run", async () => {
    const project = await projects.createProject("org-halt", { name: "P" });
    const added = await projects.addAccounts("org-halt", {
      projectId: project.id,
      handles: { x: "broke", tiktok: "pending" },
    });
    const broke = added.find((profile) => profile.platform === "x");
    const pending = added.find((profile) => profile.platform === "tiktok");
    const calls: string[] = [];
    let refusedYet = false;
    let started!: () => void;
    const pendingStarted = new Promise<void>((resolve) => (started = resolve));
    const fetcher: typeof fetch = async (input) => {
      const url = new URL(String(input));
      calls.push(url.pathname);
      if (url.pathname === "/call/getxapi.x.user.profile") {
        await pendingStarted;
        refusedYet = true;
        return new Response("{}", { status: 402 });
      }
      started();
      await storing;
      return new Response(JSON.stringify(tiktokProfile), { status: 200 });
    };
    // The other read's profile request is out when the refusal comes, and is
    // answered once the refused read starts storing its failure.
    let stored!: () => void;
    const storing = new Promise<void>((resolve) => (stored = resolve));
    const batch = db.batch.bind(db);
    vi.spyOn(db, "batch").mockImplementation(async (queries) => {
      if (refusedYet) stored();
      return batch(queries);
    });
    const report = await snapshot.readMany(
      async () => direct(fetcher),
      "org-halt",
      [broke!.id, pending!.id],
      { clock: () => new Date("2026-12-11T06:00:00Z"), concurrency: 2 },
    );
    vi.mocked(db.batch).mockRestore();
    expect(report.stopped).toMatch(/balance/);
    expect(calls).toEqual([
      "/call/getxapi.x.user.profile",
      "/call/scrapecreators/v1/tiktok/profile",
    ]);
  });

  it("gives the day back to a read the stopped run sent nothing for", async () => {
    const project = await projects.createProject("org-halt-back", {
      name: "P",
    });
    const added = await projects.addAccounts("org-halt-back", {
      projectId: project.id,
      handles: { tiktok: "broke", x: "unsent" },
    });
    const calls: string[] = [];
    // The second claim waits until the first read is storing its refusal.
    let storing!: () => void;
    const refused = new Promise<void>((resolve) => (storing = resolve));
    const batch = db.batch.bind(db);
    let batches = 0;
    vi.spyOn(db, "batch").mockImplementation(async (queries) => {
      batches += 1;
      if (batches === 2) await refused;
      if (batches === 3) storing();
      return batch(queries);
    });
    const report = await snapshot.readMany(
      async () =>
        direct(async (input) => {
          calls.push(new URL(String(input)).pathname);
          return new Response("{}", { status: 402 });
        }),
      "org-halt-back",
      (["tiktok", "x"] as const).map(
        (platform) =>
          added.find((profile) => profile.platform === platform)!.id,
      ),
      { clock: () => new Date("2026-12-11T06:00:00Z"), concurrency: 2 },
    );
    vi.mocked(db.batch).mockRestore();
    expect(report.stopped).toMatch(/balance/);
    expect(report).toMatchObject({ failed: 1, remaining: 1 });
    expect(calls).toEqual(["/call/scrapecreators/v1/tiktok/profile"]);
    expect(
      await db
        .select()
        .from(schema.readAttempts)
        .where(eq(schema.readAttempts.orgId, "org-halt-back")),
    ).toMatchObject([{ handle: "broke" }]);
  });

  it.each([401, 402, 403, 429])(
    "sends nothing more once a %i comes back, before its body is read",
    async (status) => {
      const orgId = `org-halt-body-${status}`;
      const project = await projects.createProject(orgId, { name: "P" });
      const added = await projects.addAccounts(orgId, {
        projectId: project.id,
        handles: { x: "paid", tiktok: "refused" },
      });
      const paid = added.find((profile) => profile.platform === "x")!;
      const refused = added.find((profile) => profile.platform === "tiktok")!;
      const calls: string[] = [];
      let answered!: () => void;
      const refusalOut = new Promise<void>((resolve) => (answered = resolve));
      let asked!: () => void;
      const profileOut = new Promise<void>((resolve) => (asked = resolve));
      let finish!: () => void;
      const bodyHeld = new Promise<void>((resolve) => (finish = resolve));
      const fetcher: typeof fetch = async (input) => {
        const { pathname } = new URL(String(input));
        calls.push(pathname);
        if (pathname === "/call/scrapecreators/v1/tiktok/profile") {
          await profileOut;
          answered();
          const body = new ReadableStream({
            async pull(controller) {
              await bodyHeld;
              controller.enqueue(new TextEncoder().encode("{}"));
              controller.close();
            },
          });
          return new Response(body, { status });
        }
        if (pathname === "/call/getxapi.x.user.profile") {
          asked();
          await refusalOut;
          await new Promise((resolve) => setTimeout(resolve, 0));
          return new Response(JSON.stringify(xProfile), { status: 200 });
        }
        finish();
        return new Response(JSON.stringify(xTweets), { status: 200 });
      };
      const batch = db.batch.bind(db);
      vi.spyOn(db, "batch").mockImplementation(async (queries) => {
        const result = await batch(queries);
        if (calls.length === 2) finish();
        return result;
      });
      const report = await snapshot.readMany(
        async () => direct(fetcher),
        orgId,
        [refused.id, paid.id],
        { clock: () => new Date("2026-12-11T06:00:00Z"), concurrency: 2 },
      );
      vi.mocked(db.batch).mockRestore();
      expect(report.stopped).toMatch(/treg/);
      expect(calls).toEqual([
        "/call/scrapecreators/v1/tiktok/profile",
        "/call/getxapi.x.user.profile",
      ]);
      // Its profile was paid for and kept. Its posts wait for tomorrow, or,
      // after a rate limit, for the history workflow a minute later.
      expect(await row(paid.id)).toMatchObject(
        status === 429
          ? { lastError: null, backfillAt: expect.any(String) }
          : {
              lastError: expect.stringMatching(
                /^Read the profile, not its posts/,
              ),
            },
      );
    },
  );

  it("stops the run on a refused posts request even when the handle changed meanwhile", async () => {
    const project = await projects.createProject("org-halt-edit", {
      name: "P",
    });
    const added = await projects.addAccounts("org-halt-edit", {
      projectId: project.id,
      handles: { x: "edited", tiktok: "next" },
    });
    const edited = added.find((profile) => profile.platform === "x");
    const next = added.find((profile) => profile.platform === "tiktok");
    const calls: string[] = [];
    const fetcher: typeof fetch = async (input) => {
      const { pathname } = new URL(String(input));
      calls.push(pathname);
      if (pathname === "/call/getxapi.x.user.profile")
        return new Response(JSON.stringify(xProfile), { status: 200 });
      await projects.editAccountHandle("org-halt-edit", {
        profileId: edited!.id,
        handle: "renamed",
      });
      return new Response("{}", { status: 402 });
    };
    const report = await snapshot.readMany(
      async () => direct(fetcher),
      "org-halt-edit",
      [edited!.id, next!.id],
      { clock: () => new Date("2026-12-11T06:00:00Z") },
    );
    expect(report.stopped).toMatch(/balance/);
    expect(calls).toEqual([
      "/call/getxapi.x.user.profile",
      "/call/getxapi.x.user.posts",
    ]);
  });

  it("stops the run after three failed answers in a row", async () => {
    const project = await projects.createProject("org-flaky", { name: "P" });
    const rivals = await Promise.all(
      ["a", "b", "c", "d", "e"].map((handle) =>
        projects.upsertCompetitor("org-flaky", {
          projectId: project.id,
          name: handle,
          handles: { tiktok: handle },
        }),
      ),
    );
    const calls: string[] = [];
    const report = await snapshot.readMany(
      async () => direct(answering(503, {}, calls)),
      "org-flaky",
      rivals.map(({ added }) => added[0]!.id),
      { clock: () => new Date("2026-12-11T06:00:00Z") },
    );
    expect(calls).toHaveLength(3);
    expect(report).toMatchObject({ failed: 3, remaining: 2 });
    expect(report.stopped).toMatch(/3 reads in a row failed/);
  });

  it("sends no more requests for a read still running when three failures stop the run", async () => {
    const orgId = "org-flaky-running";
    const project = await projects.createProject(orgId, { name: "P" });
    const [slow] = await projects.addAccounts(orgId, {
      projectId: project.id,
      handles: { x: "slow" },
    });
    const rivals = await Promise.all(
      ["a", "b", "c"].map((handle) =>
        projects.upsertCompetitor(orgId, {
          projectId: project.id,
          name: handle,
          handles: { tiktok: handle },
        }),
      ),
    );
    const failing = rivals.map(({ added }) => added[0]!);
    const calls: string[] = [];
    const fetcher: typeof fetch = async (input) => {
      const { pathname } = new URL(String(input));
      calls.push(pathname);
      if (pathname === "/call/getxapi.x.user.profile") {
        await vi.waitFor(
          async () => {
            expect((await row(failing[2]!.id)).lastError).not.toBeNull();
          },
          { timeout: 2000 },
        );
        return new Response(JSON.stringify(xProfile), { status: 200 });
      }
      if (pathname === "/call/getxapi.x.user.posts")
        return new Response(JSON.stringify(xTweets), { status: 200 });
      return new Response("{}", { status: 503 });
    };
    const report = await snapshot.readMany(
      async () => direct(fetcher),
      orgId,
      [slow!.id, ...failing.map((profile) => profile.id)],
      { clock: () => new Date("2026-12-11T06:00:00Z"), concurrency: 2 },
    );
    expect(report.stopped).toMatch(/3 reads in a row failed/);
    expect(calls.filter((path) => path.startsWith("/call/getxapi"))).toEqual([
      "/call/getxapi.x.user.profile",
    ]);
    expect(await row(slow!.id)).toMatchObject({
      lastError:
        "Read the profile, not its posts: The run stopped before they were sent. Next try: tomorrow.",
    });
  });

  it("reads nothing without a source", async () => {
    const project = await projects.createProject("org-nokey", { name: "P" });
    const profile = await addAccount("org-nokey", {
      projectId: project.id,
      platform: "x",
      handle: "a",
    });
    const report = await snapshot.readMany(
      async () => {
        throw new ScrapeError("Profile data isn't set up.", "stop");
      },
      "org-nokey",
      [profile.id],
    );
    expect(report).toMatchObject({
      read: 0,
      remaining: 1,
      stopped: "Profile data isn't set up.",
    });
    expect((await row(profile.id)).lastAttemptAt).toBeNull();
  });

  it("refuses a read past the day's budget and starts over the next day", async () => {
    const project = await projects.createProject("org-budget", { name: "P" });
    const profile = await addAccount("org-budget", {
      projectId: project.id,
      platform: "x",
      handle: "a",
    });
    // One X account: 3 requests a day, so the cap is 2 * 3 + 100 pages + 20 + 1500 for older posts.
    expect(
      await settings.readState("org-budget", new Date("2026-12-11T06:00:00Z")),
    ).toMatchObject({ dailyCap: 1626 });
    await db.insert(schema.orgSettings).values({
      orgId: "org-budget",
      requestsDate: "2026-12-11",
      requests: 1624,
    });
    const { fetcher, calls } = counting();
    expect(
      await readAt(
        fetcher,
        "org-budget",
        profile.id,
        new Date("2026-12-11T07:00:00Z"),
      ),
    ).toMatchObject({
      skipped: "budget",
    });
    expect(calls).toEqual([]);
    expect(await counter("org-budget")).toBe(1624);
    expect(
      await readAt(
        fetcher,
        "org-budget",
        profile.id,
        new Date("2026-12-12T07:00:00Z"),
      ),
    ).toMatchObject({ ok: true });
    expect(await counter("org-budget")).toBe(3);
  });

  it("refuses a claim dated before the day the budget already counts", async () => {
    const project = await projects.createProject("org-midnight", {
      name: "P",
    });
    const [a, b, c] = await Promise.all(
      ["a", "b", "c"].map((handle) =>
        projects.upsertCompetitor("org-midnight", {
          projectId: project.id,
          name: handle,
          handles: { x: handle },
        }),
      ),
    );
    const { fetcher, calls } = counting();
    await readAt(
      fetcher,
      "org-midnight",
      a!.added[0]!.id,
      new Date("2026-12-12T00:00:01Z"),
    );
    expect(
      await readAt(
        fetcher,
        "org-midnight",
        b!.added[0]!.id,
        new Date("2026-12-11T23:59:59Z"),
      ),
    ).toMatchObject({ requests: 0 });
    await readAt(
      fetcher,
      "org-midnight",
      c!.added[0]!.id,
      new Date("2026-12-12T00:00:02Z"),
    );
    expect(calls).toHaveLength(6);
    const [budget] = await db
      .select()
      .from(schema.orgSettings)
      .where(eq(schema.orgSettings.orgId, "org-midnight"));
    expect(budget).toMatchObject({ requestsDate: "2026-12-12", requests: 6 });
  });

  it("tries a handle once a day, even when its account is removed and added again", async () => {
    const project = await projects.createProject("org-readd", { name: "P" });
    const { fetcher, calls } = counting();
    const now = new Date("2026-12-11T06:00:00Z");
    const first = await addAccount("org-readd", {
      projectId: project.id,
      platform: "x",
      handle: "again",
    });
    await readAt(fetcher, "org-readd", first.id, now);
    await projects.removeAccount("org-readd", first.id);
    const second = await addAccount("org-readd", {
      projectId: project.id,
      platform: "x",
      handle: "again",
    });
    expect(await readAt(fetcher, "org-readd", second.id, now)).toMatchObject({
      skipped: "readToday",
    });
    const renamed = await projects.editAccountHandle("org-readd", {
      profileId: second.id,
      handle: "other",
    });
    await readAt(fetcher, "org-readd", renamed!.id, now);
    await projects.editAccountHandle("org-readd", {
      profileId: second.id,
      handle: "again",
    });
    expect(await readAt(fetcher, "org-readd", second.id, now)).toMatchObject({
      skipped: "readToday",
    });
    expect(calls).toHaveLength(6);
    expect(
      await settings.readState("org-readd", new Date("2026-12-11T12:00:00Z")),
    ).toMatchObject({ unread: 0 });
  });

  it("shows no other handle's numbers after a handle is changed and changed back the same day", async () => {
    const orgId = "org-back";
    const project = await projects.createProject(orgId, { name: "P" });
    const { fetcher, calls } = counting();
    const now = new Date("2026-12-11T06:00:00Z");
    const profile = await addAccount(orgId, {
      projectId: project.id,
      platform: "x",
      handle: "first",
    });
    await db.insert(schema.profileSnapshots).values({
      profileId: profile.id,
      date: "2026-12-10",
      followers: 100,
      postsRead: true,
    });
    await readAt(fetcher, orgId, profile.id, now);
    await projects.editAccountHandle(
      orgId,
      { profileId: profile.id, handle: "second" },
      now,
    );
    await readAt(fetcher, orgId, profile.id, now);
    expect(await row(profile.id)).toMatchObject({
      avatarUrl: expect.any(String),
    });
    await projects.editAccountHandle(
      orgId,
      { profileId: profile.id, handle: "first" },
      now,
    );
    expect(await readAt(fetcher, orgId, profile.id, now)).toMatchObject({
      skipped: "readToday",
    });
    expect(calls).toHaveLength(6);
    expect(await row(profile.id)).toMatchObject({
      handle: "first",
      avatarUrl: null,
      displayName: null,
    });
    expect(
      await db
        .select({ date: schema.profileSnapshots.date })
        .from(schema.profileSnapshots)
        .where(eq(schema.profileSnapshots.profileId, profile.id)),
    ).toEqual([{ date: "2026-12-10" }]);
    expect(
      await db
        .select()
        .from(schema.posts)
        .where(eq(schema.posts.profileId, profile.id)),
    ).toEqual([]);
  });

  it("never reads a paused account, and reads it again once its handle is fixed", async () => {
    const project = await projects.createProject("org-paused", { name: "P" });
    const profile = await addAccount("org-paused", {
      projectId: project.id,
      platform: "x",
      handle: "gone",
    });
    await readAt(
      answering(404),
      "org-paused",
      profile.id,
      new Date("2026-12-11T06:00:00Z"),
    );
    const { fetcher, calls } = counting();
    expect(
      await readAt(
        fetcher,
        "org-paused",
        profile.id,
        new Date("2026-12-12T06:00:00Z"),
      ),
    ).toMatchObject({
      skipped: "paused",
    });
    expect(calls).toEqual([]);
    await projects.editAccountHandle("org-paused", {
      profileId: profile.id,
      handle: "found",
    });
    expect(
      await readAt(
        fetcher,
        "org-paused",
        profile.id,
        new Date("2026-12-13T07:00:00Z"),
      ),
    ).toMatchObject({ ok: true });
  });
});

describe("stale reads", () => {
  it("lets one of two edits from the same handle through", async () => {
    const project = await projects.createProject("org-43", { name: "P" });
    const profile = await addAccount("org-43", {
      projectId: project.id,
      platform: "x",
      handle: "start",
    });
    const results = await Promise.allSettled([
      projects.editAccountHandle("org-43", {
        profileId: profile.id,
        handle: "first",
      }),
      projects.editAccountHandle("org-43", {
        profileId: profile.id,
        handle: "second",
      }),
    ]);
    const kept = results.flatMap((result) =>
      result.status === "fulfilled" ? [result.value!.handle] : [],
    );
    expect(kept).toHaveLength(1);
    const [refused] = results.filter((result) => result.status === "rejected");
    expect((refused as PromiseRejectedResult).reason.message).toMatch(
      /changed while you edited it/,
    );
    const [stored] = await db
      .select()
      .from(schema.profiles)
      .where(eq(schema.profiles.id, profile.id));
    expect(stored!.handle).toBe(kept[0]);
  });

  it("drops a read that finishes after the handle changed, without asking for its posts", async () => {
    const project = await projects.createProject("org-40", { name: "P" });
    const profile = await addAccount("org-40", {
      projectId: project.id,
      platform: "x",
      handle: "old",
    });
    let release!: () => void;
    let started!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const begun = new Promise<void>((resolve) => (started = resolve));
    const { fetcher: answer, calls: oldCalls } = counting();
    const slow: typeof fetch = async (input) => {
      started();
      await gate;
      return answer(input);
    };
    const oldRead = readAt(
      slow,
      "org-40",
      profile.id,
      new Date("2026-12-11T06:00:00Z"),
    );
    await begun;
    await projects.editAccountHandle("org-40", {
      profileId: profile.id,
      handle: "new",
    });
    const fresh: typeof fetch = async (input) => {
      const { pathname } = new URL(String(input));
      const body = pathname.endsWith("profile")
        ? {
            ...xProfile,
            data: { ...xProfile.data, name: "New Name", followers: 42 },
          }
        : pathname.endsWith("tweet-replies")
          ? noReplies
          : { tweets: [] };
      return new Response(JSON.stringify(body), { status: 200 });
    };
    expect(
      await readAt(
        fresh,
        "org-40",
        profile.id,
        new Date("2026-12-11T06:01:00Z"),
      ),
    ).toMatchObject({
      ok: true,
      requests: 3,
    });
    release();
    expect(await oldRead).toMatchObject({
      ok: true,
      skipped: "changed",
      requests: 1,
    });
    expect(oldCalls).toEqual(["/call/getxapi.x.user.profile"]);
    const [stored] = await db
      .select()
      .from(schema.profiles)
      .where(eq(schema.profiles.id, profile.id));
    expect(stored).toMatchObject({
      handle: "new",
      displayName: "New Name",
      lastError: null,
    });
    const [day] = await db
      .select()
      .from(schema.profileSnapshots)
      .where(eq(schema.profileSnapshots.profileId, profile.id));
    expect(day!.followers).toBe(42);
    expect(
      await db
        .select()
        .from(schema.posts)
        .where(eq(schema.posts.profileId, profile.id)),
    ).toEqual([]);
  });

  it("keeps the profile when only the posts request fails, and counts every request", async () => {
    const project = await projects.createProject("org-41", { name: "P" });
    const profile = await addAccount("org-41", {
      projectId: project.id,
      platform: "x",
      handle: "half",
    });
    const halfway: typeof fetch = async (input) => {
      const { pathname } = new URL(String(input));
      if (pathname.endsWith("tweet-replies"))
        return new Response(JSON.stringify(noReplies), { status: 200 });
      return pathname.endsWith("profile")
        ? new Response(JSON.stringify(xProfile), { status: 200 })
        : new Response(JSON.stringify({ message: "Upstream timed out" }), {
            status: 404,
          });
    };
    expect(
      await readAt(
        halfway,
        "org-41",
        profile.id,
        new Date("2026-12-11T06:00:00Z"),
      ),
    ).toMatchObject({
      ok: false,
      requests: 3,
      kind: "account",
    });
    const [stored] = await db
      .select()
      .from(schema.profiles)
      .where(eq(schema.profiles.id, profile.id));
    expect(stored).toMatchObject({ paused: false });
    expect(stored!.lastSnapshotAt).not.toBeNull();
    expect(stored!.lastError).toMatch(/not its posts/);
    const days = await db
      .select()
      .from(schema.profileSnapshots)
      .where(eq(schema.profileSnapshots.profileId, profile.id));
    expect(days.map((day) => [day.followers, day.postsRead])).toEqual([
      [377608, false],
    ]);
    expect(
      await readAt(
        halfway,
        "org-41",
        profile.id,
        new Date("2026-12-11T06:30:00Z"),
      ),
    ).toMatchObject({
      skipped: "readToday",
    });
  });

  it("keeps a corrected account when a 404 for its old handle comes back late", async () => {
    const project = await projects.createProject("org-late-404", {
      name: "P",
    });
    const profile = await addAccount("org-late-404", {
      projectId: project.id,
      platform: "x",
      handle: "typo",
    });
    let release!: () => void;
    let started!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const begun = new Promise<void>((resolve) => (started = resolve));
    const late: typeof fetch = async () => {
      started();
      await gate;
      return new Response("{}", { status: 404 });
    };
    const first = projects.readNew(async () => direct(late), "org-late-404", {
      added: [profile],
    });
    await begun;
    const fixed = await projects.editAccountHandle("org-late-404", {
      profileId: profile.id,
      handle: "fixed",
    });
    expect(
      await projects.readNew(
        async () => direct(counting().fetcher),
        "org-late-404",
        {
          changed: [fixed!],
        },
      ),
    ).toMatchObject({ readError: null });
    release();
    await first;
    const [stored] = await db
      .select()
      .from(schema.profiles)
      .where(eq(schema.profiles.id, profile.id));
    expect(stored).toMatchObject({
      handle: "fixed",
      paused: false,
      lastError: null,
    });
    expect(
      await db
        .select()
        .from(schema.profileSnapshots)
        .where(eq(schema.profileSnapshots.profileId, profile.id)),
    ).toHaveLength(1);
  });
});

describe("settings", () => {
  const owner = (orgId: string) => ({ orgId, orgRole: "owner" });

  it("saves the defaults unchanged and refuses an unknown zone", async () => {
    expect(
      settings.settingsInput.safeParse(settings.DEFAULT_SETTINGS).success,
    ).toBe(true);
    expect(
      settings.settingsInput.safeParse({
        ...settings.DEFAULT_SETTINGS,
        timezone: "Mars/Olympus",
      }).success,
    ).toBe(false);
    await settings.updateSettings(owner("org-10"), {
      timezone: "Europe/Warsaw",
      weekStart: "sunday",
    });
    // A change to one setting leaves the others as they are.
    await settings.updateSettings(owner("org-10"), { weekStart: "monday" });
    expect(await settings.getSettings("org-10")).toEqual({
      timezone: "Europe/Warsaw",
      weekStart: "monday",
    });
  });

  it("lets only an owner or admin delete everything", async () => {
    const member = { orgId: "org-15", orgRole: "member" };

    await projects.createProject("org-15", { name: "P" });
    await expect(settings.deleteAllData(member)).rejects.toThrow(
      /owner or admin/,
    );
    expect(await projects.listProjects("org-15")).toHaveLength(1);
    await settings.deleteAllData({ orgId: "org-15", orgRole: "admin" });
    expect(await projects.listProjects("org-15")).toEqual([]);
  });

  it("deletes only the organization's own data", async () => {
    const mine = await projects.createProject("org-16", { name: "Mine" });
    await addAccount("org-16", {
      projectId: mine.id,
      platform: "x",
      handle: "a",
    });
    const theirs = await projects.createProject("org-17", { name: "Theirs" });
    await addAccount("org-17", {
      projectId: theirs.id,
      platform: "x",
      handle: "a",
    });
    await settings.deleteAllData(owner("org-16"));
    expect(await projects.listProjects("org-16")).toEqual([]);
    expect(await settings.readState("org-17")).toMatchObject({ accounts: 1 });
  });

  it("escapes CSV cells that a spreadsheet would run", () => {
    expect(exporter.csvCell("=HYPERLINK(1)")).toBe("'=HYPERLINK(1)");
    expect(exporter.csvCell("@SUM, x")).toBe(`"'@SUM, x"`);
    expect(exporter.csvCell("\tcmd")).toBe("'\tcmd");
    expect(exporter.csvCell(-5)).toBe("-5");
    expect(exporter.csvCell("plain")).toBe("plain");
  });

  it("estimates the monthly baseline and deletes everything", async () => {
    const project = await projects.createProject("org-11", { name: "P" });
    await addAccount("org-11", {
      projectId: project.id,
      platform: "x",
      handle: "a",
    });
    await addAccount("org-11", {
      projectId: project.id,
      platform: "instagram",
      handle: "a",
    });
    expect(await settings.readState("org-11")).toMatchObject({
      accounts: 2,
      unread: 2,
      requestsPerMonth: 120,
      dollarsPerMonth: 0.11,
      costs: [
        {
          project: "P",
          dollarsPerMonth: 0.11,
          accounts: [
            { platform: "instagram", handle: "a", dollarsPerMonth: 0.06 },
            { platform: "x", handle: "a", dollarsPerMonth: 0.05 },
          ],
        },
      ],
    });
    const [accountsCsv, followersCsv] = await exporter.exportData("org-11", {
      format: "csv",
    });
    expect(accountsCsv!.body).toMatch(/^id,project,competitor,platform,handle/);
    // No readings yet: the file still has its header.
    expect(followersCsv!.body).toBe(
      "profileId,date,followers,postsCount,postsRead",
    );
    await settings.deleteAllData(owner("org-11"));
    expect(await projects.listProjects("org-11")).toEqual([]);
    expect(await settings.readState("org-11")).toMatchObject({ accounts: 0 });
  });
});

describe("tabs", () => {
  it("shows a project with one day of readings without inventing growth", async () => {
    const project = await projects.createProject("org-12", {
      name: "Routeloop",
    });
    const own = await addAccount("org-12", {
      projectId: project.id,
      platform: "x",
      handle: "rl",
    });
    await projects.upsertCompetitor("org-12", {
      projectId: project.id,
      name: "Rival",
      handles: { x: "rv" },
    });
    await db.insert(schema.profileSnapshots).values({
      profileId: own.id,
      date: "2026-12-11",
      followers: 50,
      postsCount: 9,
      postsRead: true,
    });
    const now = new Date("2026-12-11T12:00:00Z");
    const accounts = await tabs.accountsTab(
      "org-12",
      { projectId: project.id, days: 7 },
      now,
    );
    expect(accounts.accounts).toHaveLength(1);
    expect(accounts.accounts[0]).toMatchObject({
      growth: null,
      current: { followers: 50, newFollowers: null },
    });
    expect(accounts.missingPlatforms).toEqual([
      "instagram",
      "tiktok",
      "youtube",
      "facebook",
      "linkedin",
    ]);
    expect(accounts.competitorCount).toBe(1);
    expect(accounts.period.dates).toHaveLength(7);
    const competition = await tabs.competitionTab(
      "org-12",
      { projectId: project.id, days: 30 },
      now,
    );
    expect(
      competition.brands.map((brand) => [
        brand.name,
        brand.isOwn,
        brand.accounts.length,
      ]),
    ).toEqual([
      ["Routeloop", true, 1],
      ["Rival", false, 1],
    ]);
    // Weeks of failed reads later, the last known count is still shown.
    const later = await tabs.competitionTab(
      "org-12",
      { projectId: project.id, days: 7 },
      new Date("2027-01-20T12:00:00Z"),
    );
    expect(later.brands[0]!.accounts[0]!.current.followers).toBe(50);
    await expect(
      tabs.accountsTab("org-13", { projectId: project.id, days: 7 }, now),
    ).rejects.toThrow(projects.NotFound);
  });

  it("ranks an older post only by what it gained within the period", async () => {
    const project = await projects.createProject("org-gain", { name: "P" });
    const own = await addAccount("org-gain", {
      projectId: project.id,
      platform: "x",
      handle: "rl",
    });
    const post = (postId: string) => ({
      profileId: own.id,
      postId,
      url: `https://x.com/rl/status/${postId}`,
      publishedAt: "2026-11-01T10:00:00.000Z",
      likes: 13,
    });
    await db.insert(schema.posts).values([post("stale"), post("fresh")]);
    await db.insert(schema.postSnapshots).values([
      { profileId: own.id, postId: "stale", date: "2026-12-04", likes: 0 },
      { profileId: own.id, postId: "stale", date: "2026-12-17", likes: 13 },
      { profileId: own.id, postId: "fresh", date: "2026-12-10", likes: 10 },
      { profileId: own.id, postId: "fresh", date: "2026-12-17", likes: 13 },
    ]);
    const ranked = await tabs.topPosts(
      "org-gain",
      { projectId: project.id, days: 7 },
      new Date("2026-12-17T12:00:00Z"),
    );
    expect(ranked.map((row) => [row.postId, row.gainedEngagement])).toEqual([
      ["fresh", 3],
    ]);
  });
});

describe("account page", () => {
  it("dates posts by the local day and shows an older post's gain in the period, without a rate", async () => {
    const orgId = "org-page-posts";
    const project = await projects.createProject(orgId, { name: "P" });
    const own = await addAccount(orgId, {
      projectId: project.id,
      platform: "instagram",
      handle: "page",
    });
    await settings.updateSettings(admin(orgId), { timezone: "Europe/Warsaw" });
    await db.insert(schema.profileSnapshots).values({
      profileId: own.id,
      date: "2026-12-17",
      followers: 1000,
      postsRead: true,
    });
    await db.insert(schema.posts).values([
      {
        profileId: own.id,
        postId: "late",
        url: "https://instagram.com/p/late",
        publishedAt: "2026-12-10T23:30:00.000Z",
        likes: 10,
        comments: 0,
      },
      {
        profileId: own.id,
        postId: "old",
        url: "https://instagram.com/p/old",
        publishedAt: "2026-10-01T10:00:00.000Z",
        likes: 50_000,
        comments: 900,
      },
    ]);
    await db.insert(schema.postSnapshots).values([
      {
        profileId: own.id,
        postId: "old",
        date: "2026-12-10",
        likes: 49_995,
        comments: 899,
      },
      {
        profileId: own.id,
        postId: "old",
        date: "2026-12-17",
        likes: 50_000,
        comments: 900,
      },
      {
        profileId: own.id,
        postId: "late",
        date: "2026-12-17",
        likes: 10,
        comments: 0,
      },
    ]);
    const page = await tabs.accountPage(
      orgId,
      { profileId: own.id, days: 7 },
      new Date("2026-12-17T12:00:00Z"),
    );
    expect(page.bestPosts).toMatchObject([
      { postId: "late", day: "2026-12-11", likes: 10, engagementRate: 1 },
      {
        postId: "old",
        day: "2026-10-01",
        likes: 5,
        comments: 1,
        engagementRate: null,
      },
    ]);
    expect(page.newestPosts).toMatchObject([
      { postId: "late", day: "2026-12-11" },
    ]);
  });
});

describe("addProfile", () => {
  it("adds to the named project, groups a competitor by name, and repeats nothing", async () => {
    const project = await projects.createProject("org-20", { name: "Mine" });
    const own = await projects.addProfile("org-20", {
      projectId: project.id,
      platform: "x",
      handle: "@mine",
    });
    const again = await projects.addProfile("org-20", {
      projectId: project.id,
      platform: "x",
      handle: "mine",
    });
    expect(again).toMatchObject({
      added: false,
      profile: { id: own.profile.id },
    });
    const rivalX = await projects.addProfile("org-20", {
      projectId: project.id,
      platform: "x",
      handle: "rival",
      competitor: "Rival",
    });
    const rivalIg = await projects.addProfile("org-20", {
      projectId: project.id,
      platform: "instagram",
      handle: "rival",
      competitor: "Rival",
    });
    expect(rivalIg.profile.competitorId).toBe(rivalX.profile.competitorId);
    expect([own, rivalX].map(({ profile }) => profile.projectId)).toEqual([
      project.id,
      project.id,
    ]);
    expect(own.profile.competitorId).toBeNull();
  });

  it("keeps a new account the platform says doesn't exist, paused with its error", async () => {
    const project = await projects.createProject("org-21", { name: "P" });
    const missing: typeof fetch = async () =>
      new Response("{}", { status: 404 });
    const { profile } = await projects.addProfile("org-21", {
      projectId: project.id,
      platform: "tiktok",
      handle: "nobody",
    });
    const { readError } = await projects.readNew(
      async () => direct(missing),
      "org-21",
      { added: [profile] },
    );
    expect(readError).toBeTruthy();
    const [stored] = await db
      .select()
      .from(schema.profiles)
      .where(eq(schema.profiles.id, profile.id));
    expect(stored).toMatchObject({ paused: true, lastError: readError });
  });
});

describe("an odd answer", () => {
  it("keeps a new account after a 200 that says only that the read failed", async () => {
    const project = await projects.createProject("org-odd", { name: "P" });
    const { profile } = await projects.addProfile("org-odd", {
      projectId: project.id,
      platform: "instagram",
      handle: "routeloop",
    });
    const odd: typeof fetch = async () =>
      new Response(JSON.stringify({ success: false, message: "Try later" }), {
        status: 200,
      });
    expect(
      await projects.readNew(async () => direct(odd), "org-odd", {
        added: [profile],
      }),
    ).toMatchObject({ readError: expect.any(String) });
    const [stored] = await db
      .select()
      .from(schema.profiles)
      .where(eq(schema.profiles.id, profile.id));
    expect(stored).toMatchObject({ paused: false });
  });
});

describe("website", () => {
  const site = (async (url: string) =>
    url.endsWith("/touch.png")
      ? new Response(new Uint8Array([137, 80, 78, 71]), {
          headers: { "content-type": "image/png" },
        })
      : new Response(
          `<link rel="apple-touch-icon" href="/touch.png"><a href="https://www.instagram.com/routeloop/">ig</a>`,
          { headers: { "content-type": "text/html" } },
        )) as unknown as typeof fetch;
  const ICON = "data:image/png;base64,iVBORw==";

  it("takes a bare domain or an http(s) URL and refuses anything else", () => {
    const parse = (website: string) =>
      projects.createProjectInput.safeParse({ name: "P", website });
    expect(parse("example.com").data?.website).toBe("https://example.com/");
    expect(parse(" http://example.com/a ").data?.website).toBe(
      "http://example.com/a",
    );
    expect(parse("httpbin.org").data?.website).toBe("https://httpbin.org/");
    expect(parse("").data?.website).toBeNull();
    for (const bad of [
      "ftp://example.com",
      "localhost:3000",
      "http://192.168.0.1",
      "not a site",
    ]) {
      expect(parse(bad).success).toBe(false);
    }
  });

  it("finds the accounts without adding them and uses the icon until an own account has a picture", async () => {
    const project = await projects.createProject("org-w", {
      name: "Routeloop",
      website: "https://example.com/",
    });
    const found = await projects.discoverProjectSocials(project, site);
    expect(found).toEqual({
      handles: { instagram: "routeloop" },
      iconUrl: ICON,
    });
    expect(
      await db
        .select()
        .from(schema.profiles)
        .where(eq(schema.profiles.orgId, "org-w")),
    ).toEqual([]);
    expect((await tabs.shellProjects("org-w"))[0]!.avatarUrl).toBe(ICON);

    const own = await addAccount("org-w", {
      projectId: project.id,
      platform: "x",
      handle: "routeloop",
    });
    await db
      .update(schema.profiles)
      .set({ avatarUrl: "https://pbs.twimg.com/a.jpg" })
      .where(eq(schema.profiles.id, own.id));
    expect((await tabs.shellProjects("org-w"))[0]!.avatarUrl).toBe(
      "https://pbs.twimg.com/a.jpg",
    );
  });

  it("reads nothing for a project without a website", async () => {
    const project = await projects.createProject("org-w2", { name: "P" });
    let fetched = false;
    const spy = (async () => {
      fetched = true;
      return new Response("");
    }) as unknown as typeof fetch;
    expect(await projects.discoverProjectSocials(project, spy)).toEqual({
      handles: {},
      iconUrl: null,
    });
    expect(fetched).toBe(false);
  });
});
