# OpenAudience

Social analytics for your brand and your competitors on X, Instagram, TikTok, YouTube, Facebook and LinkedIn, running on your own [EveryApp](https://everyapp.com) Gateway.

[Website](https://openaudience.sh) · [Live demo](https://openaudience.sh/demo/)

![A project in OpenAudience: followers, growth and posting activity across six platforms](docs/screenshot.png)

- **Cheap.** Ten company-page accounts cost about $1.10 a month in API calls, billed by [treg](https://treg.to). A LinkedIn personal profile costs more: about $1.74 a month for its daily read.
- **No logins.** It reads public profiles with one token: no OAuth and no per-platform apps, so a competitor's accounts are tracked the same way as yours.
- **Yours.** It runs on your Gateway, in your Cloudflare account. The numbers stay there, and your agent can ask about them through MCP.

## You'll need

A **treg** team token ([treg.to](https://treg.to)) with a prepaid balance. treg bills each call to it.

## Install

On a Gateway (`npm install -g everyapp`, then `everyapp setup` makes one):

```sh
everyapp install https://github.com/wkocjan/open-audience
everyapp provider add treg   # paste the treg token
```

The Gateway holds the token and sends it only to treg; the app never sees it. Open OpenAudience from the Gateway, create a project and add its accounts: their numbers show up within a minute.

## What it does

- **Projects.** One project per brand. Add its accounts by handle or URL, or give its website and pick from the social links found there.
- **Daily read.** A cron reads every account once a day at 06:00 UTC, and tries again until 08:00 the ones treg answered with an error it doesn't charge for: followers, and views, likes, comments and shares of recent posts.
- **Accounts.** Followers, posts, engagement rate and views, follower growth per account, followers by platform and posting activity.
- **Competition.** Competitors are brands with accounts on several platforms. See followers by platform side by side, new followers, posts and engagement against them, and posting activity per brand.
- **Account.** One account's followers per day, posting calendar, engagement per post, and its best and newest posts. On X, also how many replies it wrote to other people's posts; replies in threads under its own posts don't count. Refresh now reads it again, an hour or more after its last read.
- **Export.** Accounts, their daily readings and their posts' latest numbers as CSV or JSON.
- **MCP tools.** Through your Gateway's MCP address an agent can answer "which of my posts did best this week" (`top_posts`) or "how do I compare to my competitors" (`compare_competitors`), read `list_projects`, `project_accounts` and `account_history`, and add, refresh or remove accounts. The tools read the same numbers as the pages. Settings → AI clients shows the address and the Claude Code command.

## Cost

One read per account per day, at treg's prices: about $0.0017 for X with its replies, $0.002 for Instagram, $0.004 for TikTok, YouTube and Facebook, $0.008 for a LinkedIn company page and $0.058 for a LinkedIn personal profile (its profile and newest posts). Ten company-page accounts across those platforms come to about $1.10 a month. Plus Cloudflare Workers, which an EveryApp Gateway already runs on. Settings shows the monthly estimate, per project and account.

A new account also gets its posts from the last 90 days, a page at a time: what fits in its first read, the rest in the background over the next minutes, as a Cloudflare Workflow. That costs at most $0.50 per account, once. A page holds about 20 posts on X, 10 to 30 on TikTok, YouTube, Instagram and LinkedIn, and 3 on Facebook, so on Facebook $0.50 reaches back about 800 posts. An X account's replies from the last 90 days come in its first reads too, at most $0.10 per account. A LinkedIn personal profile is the exception: its posts endpoint returns the 20 newest posts and no older pages, so there is no backfill.

What bounds the spend:

- Each handle is read at most once a UTC day, whether the read succeeds or not, by the cron, Read now or an agent, even if its account is removed and added again. Refresh now on an account's page reads it again on purpose, an hour or more after its last read, from the same daily budget.
- A day's requests per organization stop at twice what its accounts need, plus 100 pages of posts per account, plus 20, plus 1500 pages of older posts. What a new account's history doesn't fit into a day goes on at the next daily reads.
- Older posts cost at most $0.50 per handle. A day's read pages back only to the newest post it already has, at most 10 pages.
- A run stops at a refused token, an empty balance, a rate limit or three failed answers in a row.
- An account the platform says doesn't exist or is private is paused until its handle is edited.
- At most 100 accounts per organization, across its projects.

To change a limit, edit its constant and deploy again:

| Limit                       | Default | Constant                                          |
| --------------------------- | ------- | ------------------------------------------------- |
| Accounts per organization   | 100     | `MAX_PROFILES` in `src/server/profiles.ts`        |
| Older posts per new account | $0.50   | `HISTORY_USD` in `src/server/snapshot.ts`         |
| How far back posts go       | 90 days | `POSTS_WINDOW_DAYS` in `src/server/snapshot.ts`   |
| Older replies per X account | $0.10   | `REPLIES_HISTORY_USD` in `src/server/snapshot.ts` |

Page prices are `usdPerPage` in `src/lib/platforms.ts`; update them when treg's prices change, since the history cap and the cost estimate use them. A personal LinkedIn profile's two-call daily read and price are in `readPlan` there.

## Develop

Node.js 22.18 or newer and pnpm.

```sh
pnpm install
pnpm exec playwright install chromium   # once, for pnpm e2e
cp .dev.vars.example .dev.vars   # TREG_API_TOKEN=e2e for fake data, or a real token
pnpm dev        # http://openaudience.localhost:8787
pnpm test
pnpm e2e        # browser tests, against a fake treg
pnpm run deploy
```

Trigger the daily run locally with `curl -X POST http://openaudience.localhost:8787/__everyapp/cron -d '0,20,40 6 * * *'`. It reads your accounts with the token in `.dev.vars`, so it spends from the treg balance. Tests never call the real API.

## Limits

- Growth needs two daily reads; a new account shows its numbers today and lines from tomorrow.
- A failed read is tried again the next day. A new account's older posts held back by a rate limit are tried again after 2, 4 and 8 minutes.
- YouTube video lists carry views only, no likes or comments.
- Facebook reads Pages; LinkedIn reads company pages or public personal profiles. LinkedIn posts carry likes and comments, no shares or views. A personal LinkedIn profile reads only its newest 20 posts.

## License

MIT
