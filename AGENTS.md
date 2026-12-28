# Agent instructions

OpenAudience is an EveryApp app: social analytics for a brand's accounts and its competitors', running on the owner's Cloudflare account behind their EveryApp Gateway. What it does: `README.md` and `PRODUCT.md`. How it looks: `DESIGN.md`.

## Before you start

- To build or change the app, read the build-every-app skill first: `.agents/skills/build-every-app/SKILL.md`. Before running `everyapp` (dev, deploy, secrets, the database), read `.agents/skills/everyapp/SKILL.md`.
- Both skills are links into `node_modules/everyapp/skills/`. A broken link means `pnpm install` hasn't run. Don't edit them.
- The agent docs they point to: https://everyapp.com/llms.txt, or `pnpm everyapp docs <page>` offline.

## Map

- `src/routes/`: pages (TanStack Start). `_app.tsx` is the shell; projects, the account page and settings are under `_app/`.
- `src/serverFunctions/`: what pages call. Each one sits behind `ensureUserMiddleware` and calls a service in `src/server/`.
- `src/server/`: the services.
  - `projects.ts`: projects, accounts, competitors.
  - `tabs.ts`: everything the pages and tools show.
  - `snapshot.ts`: reads.
  - `historyWorkflow.ts`: a Workflow that reads a new account's older posts through `readHistory`.
  - `scrape.ts`: treg requests and parsers.
  - `gateway.ts`: data source.
  - `settings.ts`, `export.ts`, `discover.ts` and `socialLinks.ts` (a project's website), `fakeTreg.ts` (E2E only).
- `src/lib/`: pure code shared by server and client: `metrics.ts` (period numbers), `competition.ts`, `periods.ts`, `platforms.ts`, `handles.ts`.
- `src/tools.ts`: the MCP tools, through `defineTools`. The Gateway serves them at its `/mcp`.
- `src/db/schema.ts` and `drizzle/`: the D1 schema and its migrations.
- `src/client/components/`: app components; `ui/` holds the shadcn components.
- `site/`: the landing page (Astro), a package of its own: `pnpm install` and `pnpm dev` there. `pnpm preview` serves the built page on its Worker (`site/worker/`), as it ships; `pnpm run deploy` there publishes it. Its demo runs this app's pages from `src/` on sample data (`site/src/demo/`); after changing `tabs.ts` or what a page loads, run `pnpm demo:data` in `site/`.
- `src/entry.worker.ts`: the Worker, including the 06:00 daily read.

## Rules that are easy to break

- The Gateway signs people in. Read the user only as `context.user` behind `ensureUserMiddleware`, or the `user` a tool handler receives. No login, session or cookie of the app's own.
- Scope every query by the caller's organization: `org_id` in the `WHERE` of every read, write and claim.
- Every paid treg request goes through `src/server/snapshot.ts`: the claim, one attempt per handle per UTC day, the daily budget, page reservations and the per-handle history cap. Its header explains them. Never add another path to the API. Never call the real API from tests or scripts.
- D1 allows at most 100 bound parameters per query. Don't pass unbounded id lists to `inArray`; join `profiles` and filter by organization or project.
- One analytics path: pages and tools both read through `tabs.ts` and `lib/metrics.ts`. Don't compute the same number a second way.
- Admin-only actions are checked on the server with `isAdmin(user)`: deleting a project, deleting all data. Hiding a button is not enough.
- Schema change: edit `src/db/schema.ts`, then run `pnpm db:generate` for a new migration. Never edit a migration that has been applied.
- Deploy only with `pnpm run deploy` (everyapp). Never `cf deploy` or `wrangler deploy`.
- When identity, tools, secrets, public routes or queries change, review the diff against https://everyapp.com/docs/agent/security-review.md.

## UI

- Pages sit in `AppShell`. Project pages start with `ProjectHeader`, others with `PageHeader`.
- Build from `src/client/components/`:
  - `bits.tsx`, `blocks.tsx`, `charts.tsx`;
  - `Track` for segmented controls;
  - `ui/` for shadcn's `base-nova` components, which are built on Base UI: compose with the `render` prop, not `asChild`.
- A missing shadcn component: `pnpm dlx shadcn@4.21.4 add <name>`.
- Colours come from the tokens in `src/client/styles/app.css`, which switch with light and dark. No raw colours.
- Fonts: Instrument Sans for text, Geist Mono for labels and numbers. Don't add others.
- Every list and chart needs an empty state (`EmptyState`).

## Tests

- Tests run on a Miniflare D1 with the app's migrations (`src/test/database.ts`), so D1's limits apply in tests too.
- Provider answers are fixtures in `src/server/fixtures/`.
- Test behaviour at the public entry point: a service, a server function's service, or a tool through `callTool`.
- Add a test only for behaviour that matters or an edge case that can happen.
- Browser tests (`e2e/`, Playwright) run the app in `everyapp dev` from a copy of the checkout, with its own local D1. `TREG_API_TOKEN=e2e` swaps treg for `src/server/fakeTreg.ts` (development builds only), so they spend nothing. Run them after a UI change: `pnpm e2e` (first time: `pnpm exec playwright install chromium`).

## Before a pull request

```sh
pnpm test
pnpm types:check
pnpm knip
pnpm format:check
pnpm e2e
```

## Releasing

A GitHub release is published only from a `v*` tag, e.g. `v0.1.0` (`.github/workflows/release.yml`). Pushing to `main` publishes nothing. With each version, add its entry to `site/src/pages/changelog.astro` and deploy the site.
