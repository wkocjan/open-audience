import { eq } from "drizzle-orm";
import { isAdmin } from "@every-app/sdk/server";
import { z } from "zod";
import { db } from "@/db";
import { competitors, orgSettings, profiles, projects } from "@/db/schema";
import { readPlan } from "@/lib/platforms";
import type { Platform } from "@/db/schema";
import {
  BUDGET_SLACK,
  HISTORY_PAGES_PER_DAY,
  PAGES_PER_ACCOUNT,
  isClaimable,
  lastRead,
  triedOn,
  utcDate,
} from "./snapshot";

export type Settings = Pick<
  typeof orgSettings.$inferSelect,
  "timezone" | "weekStart"
>;

export const DEFAULT_SETTINGS: Settings = {
  timezone: "UTC",
  weekStart: "monday",
};

export function isTimeZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat("en", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

/** Only the settings that changed, so two saves at once can't undo each other. */
export const settingsInput = z
  .object({
    timezone: z.string().refine(isTimeZone, "Pick a time zone from the list"),
    weekStart: z.enum(["monday", "sunday"]),
  })
  .partial()
  .strict();

export async function getSettings(orgId: string): Promise<Settings> {
  const [row] = await db
    .select()
    .from(orgSettings)
    .where(eq(orgSettings.orgId, orgId));
  return row
    ? {
        timezone: row.timezone,
        weekStart: row.weekStart,
      }
    : DEFAULT_SETTINGS;
}

/** A signed-in person: settings belong to their organization, and some need an owner or admin. */
export interface Member {
  orgId: string;
  orgRole: string;
}

export async function updateSettings(
  user: Member,
  input: Partial<Settings>,
): Promise<void> {
  await db
    .insert(orgSettings)
    .values({ orgId: user.orgId, ...input })
    .onConflictDoUpdate({ target: orgSettings.orgId, set: input });
}

interface ReadState {
  accounts: number;
  /** Accounts not read or tried today (UTC): what "Read now" would read. */
  unread: number;
  lastReadAt: string | null;
  /** The daily read's baseline: every account read once a day for 30 days. */
  requestsPerMonth: number;
  dollarsPerMonth: number;
  /** Requests sent today (UTC), and the most the day allows. */
  requestsToday: number;
  dailyCap: number;
  /** The monthly estimate per project and account, for the cost breakdown. */
  costs: ProjectCost[];
}

interface ProjectCost {
  projectId: string;
  project: string;
  dollarsPerMonth: number;
  accounts: {
    id: string;
    /** The competitor's name; null for the project's own account. */
    competitor: string | null;
    platform: Platform;
    handle: string;
    paused: boolean;
    dollarsPerMonth: number;
  }[];
}

const monthly = (dollarsPerDay: number) =>
  Math.round(dollarsPerDay * 30 * 100) / 100;

export async function readState(
  orgId: string,
  now = new Date(),
): Promise<ReadState> {
  const [rows, [budget]] = await Promise.all([
    db
      .select({
        id: profiles.id,
        platform: profiles.platform,
        handle: profiles.handle,
        projectId: projects.id,
        project: projects.name,
        competitor: competitors.name,
        paused: profiles.paused,
        lastSnapshotAt: profiles.lastSnapshotAt,
        lastAttemptAt: profiles.lastAttemptAt,
        triedOn,
      })
      .from(profiles)
      .innerJoin(projects, eq(projects.id, profiles.projectId))
      .leftJoin(competitors, eq(competitors.id, profiles.competitorId))
      .where(eq(profiles.orgId, orgId))
      .orderBy(projects.name, competitors.name, profiles.platform),
    db
      .select({
        date: orgSettings.requestsDate,
        requests: orgSettings.requests,
      })
      .from(orgSettings)
      .where(eq(orgSettings.orgId, orgId)),
  ]);
  const perDay = rows
    .filter((row) => !row.paused)
    .reduce(
      (total, row) => total + readPlan(row.platform, row.handle).requests,
      0,
    );
  const dollarsPerDay = rows
    .filter((row) => !row.paused)
    .reduce(
      (total, row) => total + readPlan(row.platform, row.handle).dollars,
      0,
    );
  return {
    accounts: rows.length,
    unread: rows.filter((row) => isClaimable(row, now)).length,
    lastReadAt: lastRead(rows),
    requestsPerMonth: perDay * 30,
    dollarsPerMonth: monthly(dollarsPerDay),
    requestsToday: budget?.date === utcDate(now) ? budget.requests : 0,
    dailyCap:
      2 * perDay +
      PAGES_PER_ACCOUNT * rows.filter((row) => !row.paused).length +
      BUDGET_SLACK +
      HISTORY_PAGES_PER_DAY,
    costs: costsByProject(rows),
  };
}

function costsByProject(
  rows: {
    id: string;
    platform: Platform;
    handle: string;
    projectId: string;
    project: string;
    competitor: string | null;
    paused: boolean;
  }[],
): ProjectCost[] {
  const byProject = new Map<string, ProjectCost>();
  for (const row of rows) {
    const cost = row.paused ? 0 : readPlan(row.platform, row.handle).dollars;
    let entry = byProject.get(row.projectId);
    if (!entry) {
      entry = {
        projectId: row.projectId,
        project: row.project,
        dollarsPerMonth: 0,
        accounts: [],
      };
      byProject.set(row.projectId, entry);
    }
    entry.dollarsPerMonth += cost;
    entry.accounts.push({
      id: row.id,
      competitor: row.competitor,
      platform: row.platform,
      handle: row.handle,
      paused: row.paused,
      dollarsPerMonth: monthly(cost),
    });
  }
  return [...byProject.values()].map((entry) => ({
    ...entry,
    dollarsPerMonth: monthly(entry.dollarsPerMonth),
  }));
}

/** Every project, account, competitor, reading and setting of the organization. */
export async function deleteAllData(user: Member): Promise<void> {
  if (!isAdmin(user))
    throw new Error("Only an owner or admin of the team can delete all data.");
  const orgId = user.orgId;
  // Projects cascade to their accounts and history. The settings row keeps
  // the day's request count, so deleting everything doesn't reset the budget.
  await db.batch([
    db.delete(projects).where(eq(projects.orgId, orgId)),
    db
      .update(orgSettings)
      .set({ timezone: "UTC", weekStart: "monday" })
      .where(eq(orgSettings.orgId, orgId)),
  ]);
}
