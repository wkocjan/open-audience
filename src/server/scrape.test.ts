import { describe, expect, it } from "vitest";
import facebookPostsBody from "./fixtures/facebook-posts.json";
import facebookProfileBody from "./fixtures/facebook-profile.json";
import instagramProfileBody from "./fixtures/instagram-profile.json";
import linkedinCompanyBody from "./fixtures/linkedin-company.json";
import linkedinPersonBody from "./fixtures/linkedin-person.json";
import linkedinPostsBody from "./fixtures/linkedin-posts.json";
import tiktokProfileBody from "./fixtures/tiktok-profile.json";
import tiktokVideosBody from "./fixtures/tiktok-videos.json";
import xProfileBody from "./fixtures/x-profile.json";
import xTweetsBody from "./fixtures/x-tweets.json";
import youtubeChannelBody from "./fixtures/youtube-channel.json";
import youtubeVideosBody from "./fixtures/youtube-videos.json";
import {
  ScrapeError,
  facebookPosts,
  facebookProfile,
  linkedinPosts,
  linkedinProfile,
  instagramPosts,
  instagramProfile,
  scrapeOlderPosts,
  scrapeProfile,
  tiktokPosts,
  tiktokProfile,
  xPosts,
  xProfile,
  youtubePosts,
  youtubeProfile,
} from "./scrape";

// The fixtures are invented answers for a made-up brand, Routeloop, in the
// shape each provider returns through treg, cut to the fields the parsers read.
describe("parsers", () => {
  it("reads X", () => {
    expect(xProfile(xProfileBody)).toMatchObject({
      followers: 377608,
      postsCount: 1204,
    });
    const tweets = xPosts(xTweetsBody, "someone")!;
    // The repost is someone else's post.
    expect(tweets).toHaveLength(1);
    const [tweet] = tweets;
    expect(tweet).toMatchObject({
      postId: "1800000000000000001",
      views: 493762,
      likes: 1722,
      comments: 3186,
      shares: 76,
      publishedAt: "2024-08-27T12:02:20.000Z",
      url: "https://x.com/someone/status/1800000000000000001",
    });
  });

  it("reads TikTok", () => {
    expect(tiktokProfile(tiktokProfileBody)).toMatchObject({
      followers: 4100000,
      postsCount: 2017,
    });
    const [video] = tiktokPosts(tiktokVideosBody, "routeloop")!;
    expect(video!.postId).toMatch(/^\d+$/);
    expect(video!.views).toBeGreaterThan(0);
    expect(video!.url).toContain("tiktok.com");
  });

  it("reads Instagram from the profile alone", () => {
    expect(instagramProfile(instagramProfileBody).followers).not.toBeNull();
    const [post] = instagramPosts(instagramProfileBody)!;
    expect(post).toMatchObject({
      likes: expect.any(Number),
      comments: expect.any(Number),
    });
    expect(post!.url).toMatch(/^https:\/\/www\.instagram\.com\/p\//);
  });

  it("reads YouTube", () => {
    expect(youtubeProfile(youtubeChannelBody)).toMatchObject({
      followers: 2750000,
      postsCount: 9221,
    });
    expect(youtubePosts(youtubeVideosBody)![0]).toMatchObject({
      postId: "rLoop000001",
      views: 110447,
    });
  });
});

describe("scrapeProfile", () => {
  /** Answers by path, recording each one asked. */
  const serve = (
    answers: Record<string, readonly [number, unknown] | Response>,
  ) => {
    const asked: string[] = [];
    const fetcher: typeof fetch = async (input) => {
      const url = new URL(String(input));
      asked.push(`${url.pathname}?${url.searchParams}`);
      const answer = answers[url.pathname];
      if (!answer) throw new Error(`unexpected ${url.pathname}`);
      return answer instanceof Response
        ? answer.clone()
        : new Response(JSON.stringify(answer[1]), { status: answer[0] });
    };
    return { fetcher, asked };
  };

  it("asks for the posts only after the profile was read", async () => {
    const { fetcher, asked } = serve({
      "/call/getxapi.x.user.profile": [200, xProfileBody],
      "/call/getxapi.x.user.posts": [200, xTweetsBody],
    });
    const scrape = await scrapeProfile(fetcher, "x", "someone");
    expect(asked.map((path) => path.split("?")[0])).toEqual([
      "/call/getxapi.x.user.profile",
      "/call/getxapi.x.user.posts",
    ]);
    expect(scrape.posts.length).toBeGreaterThan(0);
  });

  it("reads a Facebook personal profile by its numeric id", async () => {
    const { fetcher, asked } = serve({
      "/call/scrapecreators/v1/facebook/profile": [200, facebookProfileBody],
      "/call/scrapecreators/v1/facebook/profile/posts": [
        200,
        facebookPostsBody,
      ],
    });
    const scrape = await scrapeProfile(fetcher, "facebook", "100044377571572");
    expect(asked.map((path) => path.split("?")[0])).toEqual([
      "/call/scrapecreators/v1/facebook/profile",
      "/call/scrapecreators/v1/facebook/profile/posts",
    ]);
    expect(new URLSearchParams(asked[0]!.split("?")[1]).get("url")).toBe(
      "https://www.facebook.com/profile.php?id=100044377571572",
    );
    expect(scrape.profile.followers).toBe(13062);
    expect(scrape.posts).toHaveLength(3);
  });

  it("pauses a private or age-restricted Facebook profile without asking for its posts", async () => {
    const { fetcher, asked } = serve({
      "/call/scrapecreators/v1/facebook/profile": [
        200,
        { success: true, isPrivate: true },
      ],
    });
    await expect(scrapeProfile(fetcher, "facebook", "a")).rejects.toMatchObject(
      {
        kind: "missing",
        message: expect.stringMatching(/private or age-restricted/),
      },
    );
    expect(asked).toHaveLength(1);
  });

  it.each([
    [401, "stop"],
    [402, "stop"],
    [403, "stop"],
    [429, "stop"],
    [404, "missing"],
    [500, "transient"],
    [400, "account"],
  ] as const)(
    "sends no posts request after a %i, and names it %s",
    async (status, kind) => {
      const { fetcher, asked } = serve({
        "/call/scrapecreators/v1/tiktok/profile": [
          status,
          { success: false, message: "no" },
        ],
      });
      const failure = await scrapeProfile(fetcher, "tiktok", "a").catch(
        (error: unknown) => error,
      );
      expect(failure).toBeInstanceOf(ScrapeError);
      expect((failure as ScrapeError).kind).toBe(kind);
      expect(asked).toHaveLength(1);
    },
  );

  it("says how long a rate limit asks to wait", async () => {
    const { fetcher } = serve({
      "/call/getxapi.x.user.profile": new Response("{}", {
        status: 429,
        headers: { "Retry-After": "60" },
      }),
    });
    await expect(scrapeProfile(fetcher, "x", "a")).rejects.toThrow(
      /60 seconds/,
    );
  });

  it("treats a 200 without the profile as a failure, not an empty read", async () => {
    for (const body of [{}, [], { data: null }]) {
      const { fetcher, asked } = serve({
        "/call/getxapi.x.user.profile": [200, body],
      });
      await expect(scrapeProfile(fetcher, "x", "a")).rejects.toMatchObject({
        kind: "transient",
      });
      expect(asked).toHaveLength(1);
    }
  });

  it("keeps the paid profile when the posts answer is malformed or refused", async () => {
    for (const posts of [
      [200, {}],
      [200, { tweets: [null] }],
      [500, {}],
    ] as const) {
      const { fetcher } = serve({
        "/call/getxapi.x.user.profile": [200, xProfileBody],
        "/call/getxapi.x.user.posts": posts,
      });
      const scrape = await scrapeProfile(fetcher, "x", "a");
      expect(scrape.profile.followers).toBe(377608);
      expect(scrape.posts).toEqual([]);
      expect(scrape.postsError).toBeInstanceOf(ScrapeError);
    }
    const { fetcher } = serve({
      "/call/getxapi.x.user.profile": [200, xProfileBody],
      "/call/getxapi.x.user.posts": [402, {}],
    });
    expect((await scrapeProfile(fetcher, "x", "a")).postsError?.kind).toBe(
      "stop",
    );
  });

  it("asks for no posts once the claim is gone", async () => {
    const { fetcher, asked } = serve({
      "/call/getxapi.x.user.profile": [200, xProfileBody],
    });
    await scrapeProfile(fetcher, "x", "a", async () => false);
    expect(asked).toHaveLength(1);
  });

  it("treats Instagram's 200 for a private profile as a missing account", async () => {
    const { fetcher } = serve({
      "/call/scrapecreators/v1/instagram/profile": [
        200,
        { success: true, error: "not_found", message: "Profile is private" },
      ],
    });
    await expect(
      scrapeProfile(fetcher, "instagram", "a"),
    ).rejects.toMatchObject({ kind: "missing" });
  });

  it("treats treg's own 404 as a stop, and a gone LinkedIn page as missing", async () => {
    const gone = serve({
      "/call/getxapi.x.user.profile": new Response("{}", {
        status: 404,
        headers: { "X-Treg-Error": "1" },
      }),
    });
    await expect(scrapeProfile(gone.fetcher, "x", "a")).rejects.toMatchObject({
      kind: "stop",
    });
    const dead = serve({
      "/call/harvestapi.linkedin.company.profile": [
        200,
        { error: "Company not found", status: 404, element: null },
      ],
    });
    await expect(
      scrapeProfile(dead.fetcher, "linkedin", "a"),
    ).rejects.toMatchObject({ kind: "missing" });
  });

  it("fails only this account when treg asks more than the ceiling", async () => {
    const { fetcher } = serve({
      "/call/harvestapi.linkedin.company.profile": new Response("{}", {
        status: 402,
        headers: { "X-Treg-Error": "1", "X-Treg-Error-Code": "route_max_cost" },
      }),
    });
    await expect(scrapeProfile(fetcher, "linkedin", "a")).rejects.toMatchObject(
      {
        kind: "account",
        message: expect.stringMatching(/asks more than/),
      },
    );
  });

  it.each([
    ["routeloop", "company", "company", linkedinCompanyBody, 7986],
    ["in/routeloop", "user", "profile", linkedinPersonBody, 4321],
  ])(
    "reads LinkedIn's %s and pages its posts",
    async (handle, kind, param, profileBody, followers) => {
      const profilePath = `/call/harvestapi.linkedin.${kind}.profile${kind === "user" ? ".main" : ""}`;
      const postsPath = `/call/harvestapi.linkedin.${kind}.posts`;
      const { fetcher, asked } = serve({
        [profilePath]: [200, profileBody],
        [postsPath]: [200, linkedinPostsBody],
      });
      const scrape = await scrapeProfile(fetcher, "linkedin", handle);
      expect(scrape.profile).toMatchObject({
        displayName: "Routeloop",
        followers,
      });
      // The repost is someone else's post.
      expect(scrape.posts).toHaveLength(2);
      expect(scrape.next).toBe("page2:dG9rZW4=");
      await scrapeOlderPosts(fetcher, "linkedin", handle, scrape.next!);
      // An offset stored for the provider read before.
      await scrapeOlderPosts(fetcher, "linkedin", handle, "20");
      const [, , second, restarted] = asked.map((path) =>
        Object.fromEntries(new URLSearchParams(path.split("?")[1])),
      );
      const page = `https://www.linkedin.com/${kind === "user" ? handle : `company/${handle}`}/`;
      expect(second).toEqual({
        [param]: page,
        page: "2",
        paginationToken: "dG9rZW4=",
      });
      expect(restarted).toEqual({ [param]: page, page: "1" });
    },
  );

  it("reads a YouTube channel id as channelId", async () => {
    const id = "UCrouteloop0000000000000";
    const { fetcher, asked } = serve({
      "/call/scrapecreators/v1/youtube/channel": [200, youtubeChannelBody],
      "/call/scrapecreators/v1/youtube/channel-videos": [
        200,
        youtubeVideosBody,
      ],
    });
    await scrapeProfile(fetcher, "youtube", id);
    expect(asked).toEqual([
      `/call/scrapecreators/v1/youtube/channel?channelId=${id}`,
      `/call/scrapecreators/v1/youtube/channel-videos?channelId=${id}&sort=latest`,
    ]);
  });
});

describe("parsers for Facebook and LinkedIn", () => {
  it("reads a Facebook Page and its posts, with views only on videos", () => {
    expect(facebookProfile(facebookProfileBody)).toMatchObject({
      followers: 13062,
      displayName: "Routeloop",
    });
    const posts = facebookPosts(facebookPostsBody)!;
    expect(posts).toHaveLength(3);
    expect(posts[0]).toMatchObject({
      views: 2985,
      likes: 1,
      comments: 0,
      shares: null,
    });
    expect(posts[1]).toMatchObject({ views: null });
    expect(posts[0]!.publishedAt).toMatch(/^2026-12-/);
  });

  it("reads LinkedIn's followers and its posts' likes, comments and shares", () => {
    expect(linkedinProfile(linkedinCompanyBody)).toMatchObject({
      followers: 7986,
    });
    expect(linkedinPosts(linkedinPostsBody)![0]).toMatchObject({
      postId: "7500000000000000001",
      likes: 42,
      comments: 5,
      shares: 3,
      views: null,
      publishedAt: "2026-12-14T21:49:19.259Z",
    });
  });
});
