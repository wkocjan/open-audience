import type { APIRoute } from "astro";
import { comparisons } from "../compare";

const PAGES = [
  "/",
  ...comparisons.map(({ path }) => path),
  "/changelog/",
  "/privacy/",
  "/terms/",
];

export const GET: APIRoute = ({ site }) =>
  new Response(
    `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${PAGES.map((page) => `  <url><loc>${new URL(page, site)}</loc></url>`).join("\n")}
</urlset>
`,
    { headers: { "Content-Type": "application/xml" } },
  );
