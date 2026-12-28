import { describe, expect, it } from "vitest";
import { parseHandle, profileUrl } from "./handles";

describe("parseHandle", () => {
  it("takes a handle, an @handle or a profile URL", () => {
    expect(parseHandle("@Route_Loop", "x")).toEqual({
      platform: "x",
      handle: "route_loop",
    });
    expect(parseHandle("https://x.com/route_loop/", "tiktok")).toEqual({
      platform: "x",
      handle: "route_loop",
    });
    expect(parseHandle("youtube.com/@routeloop", "x")).toEqual({
      platform: "youtube",
      handle: "routeloop",
    });
    expect(parseHandle("https://www.tiktok.com/@someone", "x")).toEqual({
      platform: "tiktok",
      handle: "someone",
    });
  });

  it("keeps dotted handles and reads subdomains", () => {
    expect(parseHandle("route.loop", "instagram")).toEqual({
      platform: "instagram",
      handle: "route.loop",
    });
    expect(parseHandle("https://m.youtube.com/@RouteLoop", "x")).toEqual({
      platform: "youtube",
      handle: "routeloop",
    });
    expect(parseHandle("vm.tiktok.com/@Someone/", "x")).toEqual({
      platform: "tiktok",
      handle: "someone",
    });
  });

  it("refuses what isn't one", () => {
    expect(parseHandle("hello world", "x")).toBeNull();
    expect(parseHandle("https://example.com/a", "x")).toBeNull();
    expect(parseHandle("https://a b", "x")).toBeNull();
    expect(parseHandle("https://x.com:99999/someone", "x")).toBeNull();
  });

  it("refuses links to posts", () => {
    expect(parseHandle("https://x.com/company/status/1", "x")).toBeNull();
    expect(parseHandle("https://x.com/route_loop/status/1", "x")).toBeNull();
    expect(
      parseHandle("https://www.instagram.com/p/C1abc/", "instagram"),
    ).toBeNull();
    expect(
      parseHandle("https://www.instagram.com/reel/C1abc/", "instagram"),
    ).toBeNull();
    expect(
      parseHandle("https://www.youtube.com/watch?v=abc", "youtube"),
    ).toBeNull();
    expect(
      parseHandle("https://www.tiktok.com/@someone/video/123", "tiktok"),
    ).toBeNull();
  });

  it("refuses share buttons and pages of the platform itself", () => {
    expect(parseHandle("https://x.com/intent/tweet?text=hi", "x")).toBeNull();
    expect(
      parseHandle("https://twitter.com/intent/follow?screen_name=someone", "x"),
    ).toBeNull();
    expect(
      parseHandle("https://www.facebook.com/sharer/sharer.php?u=a", "facebook"),
    ).toBeNull();
    expect(
      parseHandle("https://www.facebook.com/sharer.php?u=a", "facebook"),
    ).toBeNull();
    // A reserved word is still a handle when it is typed bare.
    expect(parseHandle("intent", "x")).toEqual({
      platform: "x",
      handle: "intent",
    });
    expect(parseHandle("@music", "tiktok")).toEqual({
      platform: "tiktok",
      handle: "music",
    });
  });

  it("takes a URL in any case", () => {
    expect(parseHandle("HTTPS://X.COM/Someone", "tiktok")).toEqual({
      platform: "x",
      handle: "someone",
    });
  });

  it("reads path prefixes only on their own platform", () => {
    expect(parseHandle("https://www.youtube.com/c/SomeName", "x")).toEqual({
      platform: "youtube",
      handle: "somename",
    });
    expect(parseHandle("https://x.com/channel", "x")).toEqual({
      platform: "x",
      handle: "channel",
    });
    expect(parseHandle("https://www.instagram.com/c/", "x")).toEqual({
      platform: "instagram",
      handle: "c",
    });
    expect(parseHandle("https://www.youtube.com/c/Status", "x")).toEqual({
      platform: "youtube",
      handle: "status",
    });
    expect(parseHandle("https://www.linkedin.com/company/video/", "x")).toEqual(
      { platform: "linkedin", handle: "video" },
    );
  });
});

describe("handles on Facebook and LinkedIn", () => {
  it("reads company pages and lowercases", () => {
    expect(
      parseHandle("https://www.linkedin.com/company/RouteLoop/", "x"),
    ).toEqual({ platform: "linkedin", handle: "routeloop" });
    expect(parseHandle("company/routeloop", "linkedin")).toEqual({
      platform: "linkedin",
      handle: "routeloop",
    });
    expect(parseHandle("facebook.com/RouteLoop", "x")).toEqual({
      platform: "facebook",
      handle: "routeloop",
    });
  });

  it("reads a personal LinkedIn profile and keeps its kind", () => {
    const person = { platform: "linkedin", handle: "in/nefer.lopez" };
    expect(
      parseHandle("https://www.linkedin.com/in/Nefer.Lopez/", "x"),
    ).toEqual(person);
    expect(parseHandle("in/Nefer.Lopez", "linkedin")).toEqual(person);
    for (const input of [
      "https://www.linkedin.com/in/Michał-Żak/",
      "https://www.linkedin.com/in/micha%C5%82-%C5%BCak/",
      "in/michał-żak",
    ])
      expect(parseHandle(input, "linkedin")).toEqual({
        platform: "linkedin",
        handle: "in/michał-żak",
      });
    expect(parseHandle("in/a%2Fb", "linkedin")).toBeNull();
    expect(profileUrl("linkedin", "in/nefer.lopez")).toBe(
      "https://www.linkedin.com/in/nefer.lopez/",
    );
    expect(profileUrl("linkedin", "routeloop")).toBe(
      "https://www.linkedin.com/company/routeloop/",
    );
  });

  it("refuses what can't be read", () => {
    expect(parseHandle("https://www.linkedin.com/in/", "linkedin")).toBeNull();
    expect(
      parseHandle("https://www.linkedin.com/school/some-school/", "linkedin"),
    ).toBeNull();
    expect(parseHandle("in/someone", "x")).toBeNull();
    expect(
      parseHandle("https://www.facebook.com/profile.php?id=abc", "facebook"),
    ).toBeNull();
    expect(
      parseHandle("https://www.facebook.com/people/Some-Name/", "facebook"),
    ).toBeNull();
    expect(
      parseHandle(
        "https://www.facebook.com/people/Some-Name/123/posts/456",
        "facebook",
      ),
    ).toBeNull();
    expect(
      parseHandle("https://www.facebook.com/p/Some-Page-100064/", "facebook"),
    ).toBeNull();
    expect(
      parseHandle("https://www.linkedin.com/school/some-school/", "linkedin"),
    ).toBeNull();
  });

  it("reads a Facebook profile known by its number", () => {
    const id = "100044377571572";
    expect(
      parseHandle(`https://www.facebook.com/profile.php?id=${id}`, "x"),
    ).toEqual({ platform: "facebook", handle: id });
    expect(
      parseHandle(`https://m.facebook.com/people/Nefer-Lopez/${id}/`, "x"),
    ).toEqual({ platform: "facebook", handle: id });
    expect(profileUrl("facebook", id)).toBe(
      `https://www.facebook.com/profile.php?id=${id}`,
    );
    expect(profileUrl("facebook", "routeloop")).toBe(
      "https://www.facebook.com/routeloop",
    );
  });

  it("keeps a YouTube channel id as it is and links it as a channel", () => {
    const id = "UCrouteloop0000000000000";
    expect(parseHandle(`https://www.youtube.com/channel/${id}`, "x")).toEqual({
      platform: "youtube",
      handle: id,
    });
    expect(profileUrl("youtube", id)).toBe(
      `https://www.youtube.com/channel/${id}`,
    );
    expect(profileUrl("youtube", "routeloop")).toBe(
      "https://www.youtube.com/@routeloop",
    );
  });
});
