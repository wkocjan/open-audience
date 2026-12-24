# OpenAudience: product

## Who it is for

Someone building one or more products who grows their reach on social media.
Each product has its own accounts on X, Instagram, TikTok, YouTube, Facebook
(Pages or public personal profiles) and LinkedIn (company pages), at most one
per platform.

## The question it answers

Am I growing on social media? If yes, what am I doing right; if not, what am I
doing wrong. Competitors matter less: how fast they grow compared to me, and
how often and where they post.

## Structure

- **Projects.** One per product. A project's website, when given, is read once
  for its social links and icon.
- **Accounts.** One social profile in exactly one project. At most 100 per team.
- **Competitors.** Brands inside a project, at most one account per platform.
  They show only in that project's Competition tab.

What each screen shows: `README.md`. Engagement rate is interactions per post
divided by followers, so it compares across platforms.

## Data

Accounts are read once a day through treg. Every read is paid, failed ones
too, so each account is read at most once a UTC day and each team has a daily
request budget. A read treg doesn't charge for (a 5xx or a 429) is tried again
that morning. A new account's last 90 days of posts cost at most $0.50, once.

## Not in scope

Bluesky, Pinterest and personal LinkedIn profiles, posting or scheduling.
