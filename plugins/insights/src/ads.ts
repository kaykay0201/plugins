import { z } from "zod";
import type { Warehouse } from "./database.js";
import { type Graph, GraphError, graphTime } from "./graph.js";
import { freshness } from "./status.js";
import { addDays, localDate, localTime, period } from "./time.js";

/** A sum that stays null when any day misses the value, so a partial total never looks whole. */
const sumIfAll = (column: string, alias = column) =>
  `CASE WHEN count(${column})=count(*) THEN sum(${column}) END AS ${alias}`;

function account(store: Warehouse, accountId: string) {
  const row = store.get("SELECT * FROM ad_accounts WHERE id=?", accountId);
  if (!row)
    throw new Error(
      "Chưa có tài khoản quảng cáo này trong kho; chạy insights_sync với dataset ads.",
    );
  return row;
}

/** Spend, delivery and results per action type with cost per result, per ad set and per ad. */
export function adsReport(
  store: Warehouse,
  input: {
    accountId: string;
    start?: string;
    end?: string;
    limit: number;
    offset: number;
  },
) {
  const acct = account(store, input.accountId);
  const p = period(String(acct.timezone), input.start, input.end);
  const args = [input.accountId, p.start, p.end] as const;
  const summary = store.get(
    `SELECT ${sumIfAll("spend_minor")},${sumIfAll("impressions")},${sumIfAll("clicks")},count(*) AS ad_days
    FROM ad_days WHERE account_id=? AND date>=? AND date<?`,
    ...args,
  );
  const spend = Number(summary?.spend_minor);
  const results = store.all(
    `SELECT a.key AS action,sum(a.value) AS count FROM ad_days d,json_each(d.actions) a
    WHERE d.account_id=? AND d.date>=? AND d.date<? GROUP BY a.key ORDER BY count DESC`,
    ...args,
  );
  const adsets = store.all(
    `SELECT d.adset_id,s.name,s.effective_status,s.daily_budget_minor,s.lifetime_budget_minor,
      ${sumIfAll("d.spend_minor", "spend_minor")},sum(d.impressions) AS impressions,sum(d.clicks) AS clicks
    FROM ad_days d LEFT JOIN adsets s ON s.account_id=d.account_id AND s.id=d.adset_id
    WHERE d.account_id=? AND d.date>=? AND d.date<? GROUP BY d.adset_id ORDER BY spend_minor DESC LIMIT 100`,
    ...args,
  );
  const ads = store.all(
    `SELECT ad_id,name,adset_id,post_page_id,post_id,${sumIfAll("spend_minor")},sum(impressions) AS impressions,
      sum(clicks) AS clicks,json_group_array(json(actions)) AS actions
    FROM ad_days WHERE account_id=? AND date>=? AND date<? GROUP BY ad_id ORDER BY spend_minor DESC,ad_id LIMIT ? OFFSET ?`,
    ...args,
    input.limit + 1,
    input.offset,
  );
  return {
    account: acct,
    period: p,
    sync: freshness(store, input.accountId)[0] ?? null,
    summary,
    results: results.map((row) => ({
      ...row,
      costPerResultMinor:
        Number(row.count) > 0 && Number.isFinite(spend)
          ? Math.round(spend / Number(row.count))
          : null,
    })),
    adsets,
    ads: ads.slice(0, input.limit).map(({ actions, ...row }) => {
      const total: Record<string, number> = {};
      for (const day of JSON.parse(String(actions)) as Record<string, number>[])
        for (const [key, value] of Object.entries(day))
          total[key] = (total[key] ?? 0) + value;
      return { ...row, results: total };
    }),
    nextOffset: ads.length > input.limit ? input.offset + input.limit : null,
  };
}

export const rulesSchema = z
  .object({
    dailyCapMinor: z
      .number()
      .int()
      .positive()
      .nullable()
      .default(null)
      .describe("Account spend per local day."),
    adsetPercent: z
      .object({
        alert: z.number().int().positive(),
        approval: z.number().int().positive().nullable().default(null),
        pause: z.number().int().positive().nullable().default(null),
      })
      .strict()
      .refine(
        (t) =>
          t.alert <= (t.approval ?? t.alert) &&
          (t.approval ?? t.alert) <= (t.pause ?? Infinity),
        {
          message: "Cần alert ≤ approval ≤ pause.",
        },
      )
      .nullable()
      .default(null)
      .describe("Ad set spend today as a percent of its daily budget."),
    maxStaleMinutes: z.number().int().min(5).max(1440).default(90),
    autoPause: z
      .boolean()
      .default(false)
      .describe(
        "The user allowed pausing and reopening without asking each time.",
      ),
    resumeAt: z
      .string()
      .regex(/^([01]\d|2[0-3]):[0-5]\d$/)
      .nullable()
      .default("01:00")
      .describe(
        "Local time from which ad sets this plugin paused on an earlier day may reopen; null never.",
      ),
    billingDay: z.number().int().min(1).max(31).nullable().default(null),
    billingAlertDays: z.number().int().min(0).max(14).default(1),
    balanceAlertMinor: z.number().int().positive().nullable().default(null),
    paymentThresholdMinor: z.number().int().positive().nullable().default(null),
  })
  .strict();
export type Rules = z.infer<typeof rulesSchema>;

export function setRules(store: Warehouse, accountId: string, rules?: Rules) {
  account(store, accountId);
  if (rules)
    store.run(
      "INSERT OR REPLACE INTO ad_rules VALUES(?,?,?)",
      accountId,
      JSON.stringify(rules),
      Date.now(),
    );
  const saved = store.get(
    "SELECT rules FROM ad_rules WHERE account_id=?",
    accountId,
  );
  return { accountId, rules: saved ? JSON.parse(String(saved.rules)) : null };
}

function nextBilling(date: string, day: number) {
  const [year, month] = date.split("-").map(Number) as [number, number];
  const on = (y: number, m: number) => {
    const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
    return `${y}-${String(m).padStart(2, "0")}-${String(Math.min(day, last)).padStart(2, "0")}`;
  };
  const current = on(year, month);
  return current >= date
    ? current
    : month === 12
      ? on(year + 1, 1)
      : on(year, month + 1);
}

/**
 * Applies the account's rules to stored data: freshness, account status, daily cap, ad
 * set budget tiers and payment, the pauses they call for, and the ad sets this plugin
 * paused on an earlier day that may reopen. Changes nothing.
 */
export function adsCheck(store: Warehouse, input: { accountId: string }) {
  const acct = account(store, input.accountId);
  const timezone = String(acct.timezone);
  const now = Date.now();
  const date = localDate(timezone, now);
  const savedRules = store.get(
    "SELECT rules FROM ad_rules WHERE account_id=?",
    input.accountId,
  );
  const rules: Rules | null = savedRules
    ? JSON.parse(String(savedRules.rules))
    : null;
  const alerts: Record<string, unknown>[] = [];

  const sync = store.get(
    "SELECT state,complete_as_of FROM sync_state WHERE scope_id=? AND dataset='ads'",
    input.accountId,
  );
  const range = sync
    ? (JSON.parse(String(sync.state)) as { since: string; until: string })
    : null;
  const readAt = sync?.complete_as_of as number | null;
  const maxStale = rules?.maxStaleMinutes ?? 90;
  const stale =
    !range ||
    readAt == null ||
    range.since > date ||
    range.until < date ||
    now - readAt > maxStale * 60000;
  if (stale)
    alerts.push({
      type: "stale_data",
      level: "error",
      readAt: readAt ? new Date(readAt).toISOString() : null,
      maxStaleMinutes: maxStale,
    });
  if (acct.status != null && acct.status !== 1)
    alerts.push({
      type: "account_status",
      level: "error",
      status: acct.status,
      disableReason: acct.disable_reason,
    });

  const spent = new Map(
    store
      .all(
        "SELECT adset_id,sum(coalesce(spend_minor,0)) AS spend FROM ad_days WHERE account_id=? AND date=? GROUP BY adset_id",
        input.accountId,
        date,
      )
      .map((row) => [String(row.adset_id), Number(row.spend)]),
  );
  const todaySpend = [...spent.values()].reduce((a, b) => a + b, 0);
  const active = store.all(
    "SELECT * FROM adsets WHERE account_id=? AND effective_status='ACTIVE' ORDER BY id",
    input.accountId,
  );
  const pauses = new Map<
    string,
    {
      id: string;
      adsetId: string;
      name: unknown;
      reason: string;
      date: string;
      evidence: Record<string, unknown>;
    }
  >();
  const pause = (
    adset: Record<string, unknown>,
    reason: string,
    evidence: Record<string, unknown>,
  ) => {
    const key = String(adset.id);
    if (!pauses.has(key))
      pauses.set(key, {
        id: `pause:${reason}:${key}:${date}`,
        adsetId: key,
        name: adset.name,
        reason,
        date,
        evidence,
      });
  };
  const capReached =
    rules?.dailyCapMinor != null && todaySpend >= rules.dailyCapMinor;
  if (rules?.dailyCapMinor != null && capReached) {
    alerts.push({
      type: "daily_cap",
      level: "critical",
      spendMinor: todaySpend,
      capMinor: rules.dailyCapMinor,
    });
    for (const adset of active)
      if ((spent.get(String(adset.id)) ?? 0) > 0)
        pause(adset, "daily_cap", {
          spendMinor: todaySpend,
          capMinor: rules.dailyCapMinor,
        });
  }
  const tiers = rules?.adsetPercent;
  if (tiers)
    for (const adset of active) {
      const budget = Number(adset.daily_budget_minor);
      if (!(budget > 0)) continue; // A campaign budget: the ad set has none of its own.
      const spend = spent.get(String(adset.id)) ?? 0;
      const percent = (spend * 100) / budget;
      if (percent < tiers.alert) continue;
      const tier =
        tiers.pause != null && percent >= tiers.pause
          ? "pause"
          : tiers.approval != null && percent >= tiers.approval
            ? "approval"
            : "alert";
      alerts.push({
        type: "adset_overspend",
        level: tier === "pause" ? "critical" : "warning",
        tier,
        adsetId: adset.id,
        name: adset.name,
        spendMinor: spend,
        budgetMinor: budget,
        percent: Math.round(percent * 10) / 10,
      });
      if (tier === "pause")
        pause(adset, "adset_overspend", {
          spendMinor: spend,
          budgetMinor: budget,
        });
    }
  if (rules?.billingDay != null) {
    const billing = nextBilling(date, rules.billingDay);
    if (addDays(billing, -rules.billingAlertDays) === date)
      alerts.push({
        type: "payment_due",
        level: "error",
        billingDate: billing,
      });
  }
  const balance = acct.balance_minor as number | null;
  if (
    balance != null &&
    rules?.balanceAlertMinor != null &&
    balance >= rules.balanceAlertMinor
  )
    alerts.push({
      type: "payment_threshold",
      level:
        rules.paymentThresholdMinor != null &&
        balance >= rules.paymentThresholdMinor * 0.95
          ? "error"
          : "warning",
      balanceMinor: balance,
      thresholdMinor: rules.paymentThresholdMinor,
    });

  const resumes = [];
  if (rules?.resumeAt != null && localTime(timezone, now) >= rules.resumeAt)
    for (const paused of store.all(
      `SELECT p.* FROM ad_actions p WHERE p.account_id=? AND p.action='pause' AND p.status='done' AND p.date<?
        AND NOT EXISTS(SELECT 1 FROM ad_actions r WHERE r.pause_id=p.id)`,
      input.accountId,
      date,
    )) {
      const adset = store.get(
        "SELECT * FROM adsets WHERE account_id=? AND id=?",
        input.accountId,
        String(paused.adset_id),
      );
      const blockedBy = capReached
        ? "daily_cap_reached_today"
        : !adset || adset.status !== "PAUSED"
          ? "not_paused_anymore"
          : paused.verified_changed_at == null ||
              Number(adset.changed_at) > Number(paused.verified_changed_at)
            ? "changed_after_pause"
            : null;
      resumes.push({
        id: `resume:${paused.id}:${date}`,
        pauseId: paused.id,
        adsetId: paused.adset_id,
        blockedBy,
      });
    }
  const journal = (id: unknown) =>
    store.get("SELECT status FROM ad_actions WHERE id=?", String(id))?.status ??
    null;
  return {
    accountId: input.accountId,
    date,
    timezone,
    currency: acct.currency,
    decimals: acct.decimals,
    rules,
    actionsBlocked: stale,
    needsApproval: !rules?.autoPause,
    alerts,
    pauses: [...pauses.values()].map((item) => ({
      ...item,
      done: journal(item.id),
    })),
    resumes: resumes.map((item) => ({ ...item, done: journal(item.id) })),
    recentActions: store.all(
      "SELECT * FROM ad_actions WHERE account_id=? ORDER BY updated_at DESC LIMIT 20",
      input.accountId,
    ),
  };
}

/**
 * Carries out pauses and reopenings that insights_ads_check offers, re-evaluated now:
 * journal as pending, change the ad set, read it back, journal the outcome. Data must be
 * fresh; an entry already in the journal is never run again, and an ambiguous outcome is
 * left for a person to check.
 */
export async function adsAct(
  store: Warehouse,
  graph: Graph,
  token: string,
  input: { accountId: string; ids: string[] },
) {
  const check = adsCheck(store, { accountId: input.accountId });
  if (check.actionsBlocked)
    throw new Error(
      "Dữ liệu quảng cáo đã cũ; chạy insights_sync với dataset ads rồi kiểm tra lại.",
    );
  const offered = new Map<
    string,
    {
      adsetId: string;
      action: "pause" | "resume";
      reason: string;
      pauseId: string | null;
    }
  >();
  for (const item of check.pauses)
    if (!item.done)
      offered.set(String(item.id), {
        adsetId: String(item.adsetId),
        action: "pause",
        reason: String(item.reason),
        pauseId: null,
      });
  for (const item of check.resumes)
    if (!item.done && !item.blockedBy)
      offered.set(item.id, {
        adsetId: String(item.adsetId),
        action: "resume",
        reason: "scheduled_reopen",
        pauseId: String(item.pauseId),
      });
  const results = [];
  for (const id of input.ids) {
    const action = offered.get(id);
    if (!action) {
      results.push({ id, status: "not_offered" });
      continue;
    }
    const now = Date.now();
    store.run(
      "INSERT INTO ad_actions VALUES(?,?,?,?,?,?,'pending',NULL,?,NULL,?,?)",
      id,
      input.accountId,
      action.adsetId,
      action.action,
      action.reason,
      check.date,
      action.pauseId,
      now,
      now,
    );
    const target = action.action === "pause" ? "PAUSED" : "ACTIVE";
    let status: "done" | "failed" | "ambiguous";
    let error: string | null = null;
    let changedAt: number | null = null;
    let accepted = false;
    try {
      await graph.post(`/${action.adsetId}`, token, { status: target });
      accepted = true;
      const after = await graph.get(`/${action.adsetId}`, token, {
        fields: "status,effective_status,updated_time",
      });
      changedAt = graphTime(after.updated_time);
      status = after.status === target ? "done" : "ambiguous";
      if (status === "done")
        store.run(
          "UPDATE adsets SET status=?,effective_status=?,changed_at=? WHERE account_id=? AND id=?",
          after.status as string,
          (after.effective_status as string) ?? null,
          changedAt,
          input.accountId,
          action.adsetId,
        );
    } catch (cause) {
      // Only Meta's refusal of the change itself means the ad set stayed as it was.
      const refused =
        !accepted && cause instanceof GraphError && !cause.network;
      status = refused ? "failed" : "ambiguous";
      error = cause instanceof Error ? cause.message : String(cause);
    }
    store.run(
      "UPDATE ad_actions SET status=?,verified_changed_at=?,error=?,updated_at=? WHERE id=?",
      status,
      changedAt,
      error,
      Date.now(),
      id,
    );
    results.push({
      id,
      adsetId: action.adsetId,
      action: action.action,
      status,
      error,
    });
  }
  return { accountId: input.accountId, results };
}
