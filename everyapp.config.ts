import { defineEveryApp } from "@every-app/sdk";

// defineEveryApp types the manifest. The Gateway keeps it; the Worker gets
// the bindings it lists (env.DB), never the file.
export default defineEveryApp({
  id: "openaudience",
  name: "OpenAudience",
  description:
    "Followers, posting and engagement for your brand's social accounts and your competitors', on X, Instagram, TikTok, YouTube, Facebook and LinkedIn.",
  icon: "/everyapp-icon.svg",
  resources: {
    d1: ["DB"],
    // Reads a new account's older posts in steps, past the half minute a
    // save's background work has (src/server/historyWorkflow.ts).
    workflows: [{ name: "HISTORY_WORKFLOW", className: "HistoryWorkflow" }],
  },
  // The team shares one list of profiles, so every member opens it.
  access: "everyone",
  // The Gateway holds the treg token; the app never sees it. An optional
  // feature, so the app installs without it and its pages say what to set.
  capabilities: {
    treg: {
      access: "read",
      why: "Reads public profiles and recent posts once a day, one or two paid calls per account, plus up to $0.50 once per new account for its last 90 days of posts. Ten accounts cost about $1.20 a month.",
    },
  },
  features: {
    treg: {
      name: "treg",
      why: "Reads your accounts and your competitors' once a day, paid per call from a prepaid treg balance.",
      steps: ["Create a team at https://treg.to and copy its API token."],
      capabilities: ["treg"],
    },
  },
});
