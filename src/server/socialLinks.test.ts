import { describe, expect, it } from "vitest";
import { parseSocials } from "./socialLinks";

describe("parseSocials", () => {
  it("finds a site's accounts from JSON-LD sameAs and its biggest icon", () => {
    const html = `
      <link rel="icon" href="/icon.png?v=2" sizes="192x192" type="image/png">
      <link rel="icon" href="/icon.svg?v=2" sizes="any" type="image/svg+xml">
      <script type="application/ld+json">{"@context":"https://schema.org","@graph":[{"@type":"WebSite","name":"Routeloop"},{"@type":"Organization","sameAs":["https://www.facebook.com/routeloop","https://www.instagram.com/routeloop/","https://www.linkedin.com/company/routeloop","https://www.tiktok.com/@routeloop","https://x.com/RouteloopApp"]}]}</script>
      <footer><a href="https://www.facebook.com/routeloop">f</a><a href="https://x.com/RouteloopApp">x</a></footer>`;
    expect(parseSocials(html, "https://example.com/")).toEqual({
      handles: {
        x: "routeloopapp",
        instagram: "routeloop",
        tiktok: "routeloop",
        facebook: "routeloop",
        linkedin: "routeloop",
      },
      iconUrl: "https://example.com/icon.png?v=2",
    });
  });

  it("takes the apple-touch-icon when the page links no accounts", () => {
    const html = `
      <link rel="preload" href="/badges/icon-launch.png" as="image">
      <link rel="icon" href="/favicon.ico?v=3" sizes="48x48" type="image/x-icon">
      <link rel="icon" href="/icon.svg?v=3" sizes="any" type="image/svg+xml">
      <link rel="apple-touch-icon" href="/apple-icon.png?v=3" sizes="180x180" type="image/png">
      <script type="application/ld+json">{"@context":"https://schema.org","@graph":[{"@type":"Organization","name":"Routeloop","url":"https://example.com/"}]}</script>`;
    expect(parseSocials(html, "https://example.com/")).toEqual({
      handles: {},
      iconUrl: "https://example.com/apple-icon.png?v=3",
    });
  });

  it("prefers a sameAs account over the one linked most often", () => {
    const html = `
      <a href="https://x.com/often">1</a><a href="https://x.com/often">2</a>
      <script type="application/ld+json">{"@graph":[{"@type":"Organization","sameAs":"https://twitter.com/Official"}]}</script>`;
    expect(parseSocials(html, "https://example.com/").handles).toEqual({
      x: "official",
    });
  });

  it("finds a person's LinkedIn only where the site names it as its own, and a company first", () => {
    const url = "https://www.linkedin.com/in/nefer.lopez/";
    const handles = (html: string) =>
      parseSocials(html, "https://example.com/").handles;
    const me = `<a rel="me noopener" href="${url}">me</a>`;
    expect(handles(me)).toEqual({ linkedin: "in/nefer.lopez" });
    expect(
      handles(
        `${me}${me}<a href="https://www.linkedin.com/company/routeloop/">l</a>`,
      ),
    ).toEqual({ linkedin: "routeloop" });
    // An article's author isn't the site's own account.
    expect(
      handles(
        `<meta property="article:author" content="${url}"><script type="application/ld+json">{"author":{"sameAs":"${url}"}}</script>`,
      ),
    ).toEqual({});
  });

  it("finds a Facebook profile known by its number", () => {
    const html = `<a href="https://www.facebook.com/profile.php?id=100044377571572">f</a>`;
    expect(parseSocials(html, "https://example.com/").handles).toEqual({
      facebook: "100044377571572",
    });
  });

  it("takes the account linked most often, the first one on a tie", () => {
    const html = `
      <a href="https://www.instagram.com/first/">a</a>
      <a href='https://instagram.com/second'>b</a>
      <a href=https://instagram.com/second>c</a>
      <a href="https://www.youtube.com/@One">d</a>
      <a href="https://www.youtube.com/@Two">e</a>`;
    expect(parseSocials(html, "https://example.com/").handles).toEqual({
      instagram: "second",
      youtube: "one",
    });
  });

  it("skips share buttons, embeds, posts and pages of the platform", () => {
    const html = `
      <a href="https://twitter.com/intent/tweet?text=hi">t</a>
      <a href="https://x.com/share?url=a">s</a>
      <a href="https://www.facebook.com/sharer/sharer.php?u=a">f</a>
      <a href="https://www.facebook.com/sharer.php?u=a">f2</a>
      <a href="https://www.facebook.com/share.php?u=a">f3</a>
      <a href="https://www.facebook.com/policy.php">f4</a>
      <a href="https://x.com/tos">tos</a>
      <a href="https://www.instagram.com/tv/abc/">tv</a>
      <a href="https://www.youtube.com/t/terms">yt terms</a>
      <a href="https://www.linkedin.com/shareArticle?url=a">l</a>
      <a href="https://www.linkedin.com/in/someone">person</a>
      <a href="https://www.youtube.com/embed/abc">e</a>
      <a href="https://www.youtube.com/watch?v=abc">w</a>
      <a href="https://www.instagram.com/p/Cabc/">post</a>
      <a href="https://x.com/brand/status/1">tweet</a>
      <a href="https://pinterest.com/pin/create/button/?url=a">pin</a>
      <a href="https://www.facebook.com/groups/fans">group</a>
      <a href="https://example.com/about">own page</a>
      <a href="mailto:hi@example.com">mail</a>`;
    expect(parseSocials(html, "https://example.com/").handles).toEqual({});
  });

  it("reads twitter:site, publisher meta, rel=me links, protocol-relative and encoded hrefs", () => {
    const html = `
      <meta name="twitter:site" content="@Brand">
      <meta property="article:publisher" content="https://www.facebook.com/brandpage">
      <link rel="me" href="https://www.tiktok.com/@brandtok">
      <a href="https://www.linkedin.com/company/brand-co/?trk=a&amp;b=c">l</a>`;
    expect(parseSocials(html, "https://example.com/").handles).toEqual({
      x: "brand",
      tiktok: "brandtok",
      facebook: "brandpage",
      linkedin: "brand-co",
    });
  });

  it("survives broken JSON-LD", () => {
    const html = `<script type="application/ld+json">{"sameAs": [</script><a href="https://x.com/kept">x</a>`;
    expect(parseSocials(html, "https://example.com/").handles).toEqual({
      x: "kept",
    });
  });

  it("orders icons: apple-touch-icon, then the biggest icon link, then /favicon.ico", () => {
    const base = "https://example.com/blog/post";
    expect(
      parseSocials(
        `<link rel="icon" href="/small.png" sizes="16x16"><link rel="apple-touch-icon-precomposed" href="touch.png">`,
        base,
      ).iconUrl,
    ).toBe("https://example.com/blog/touch.png");
    expect(
      parseSocials(
        `<link rel="shortcut icon" href="/a.ico" sizes="16x16"><link rel="icon" href="https://cdn.example.com/b.png" sizes="64x64">`,
        base,
      ).iconUrl,
    ).toBe("https://cdn.example.com/b.png");
    expect(
      parseSocials(`<link rel="icon" href="data:image/png;base64,AAAA">`, base)
        .iconUrl,
    ).toBe("https://example.com/favicon.ico");
    expect(
      parseSocials(`<link rel="icon" href="javascript:alert(1)">`, base)
        .iconUrl,
    ).toBe("https://example.com/favicon.ico");
  });

  it("resolves against <base href>", () => {
    const html = `<base href="https://static.example.net/assets/"><link rel="icon" href="logo.png">`;
    expect(parseSocials(html, "https://example.com/").iconUrl).toBe(
      "https://static.example.net/assets/logo.png",
    );
  });
});
