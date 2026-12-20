import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import {
  SCHEDULE_DEFAULT_TIME_ZONE,
  addDaysToDateKey,
  computeLatestDueHourlySlot,
  computeNextRunAtMs,
  computeScheduleWindow,
  dateKeyInTimeZone,
  formatHourlySlotKey,
  formatScheduleScopeLabel,
  isCadenceRunDate,
  normalizeScheduleRule,
  resolveEndOffsetDays,
  triggerMsOnDate,
  type NormalizedScheduleRule,
  type ScheduleAccountMode,
  type ScheduleCadenceConfig,
  type ScheduleCadenceType,
  type SchedulePlatformMode,
  type ScheduleWindowConfig,
  type ScheduleWindowMode,
} from "./schedule-calc.ts";

export type MaterializeScheduleResult = {
  scheduleId: string;
  scheduleName: string;
  runDate: string | null;
  createdTaskIds: string[];
  skippedReason: string | null;
  nextRunAtMs: number;
};

export type MaterializeBatchResult = {
  processed: number;
  createdTasks: number;
  results: MaterializeScheduleResult[];
  tableMissing?: boolean;
};

export type TriggerScheduleNowResult = {
  scheduleId: string;
  scheduleName: string;
  runDate: string;
  batchKey: string;
  windowStart: string;
  windowEnd: string;
  windowEndTsMs: number;
  endsAtRunTime: boolean;
  taskIds: string[];
};

export type ScheduleAccountScope = {
  accountMode: ScheduleAccountMode;
  categoryIds: string[];
  platformMode: SchedulePlatformMode;
  platformIds: string[];
  accountIds: string[];
  excludedAccountIds: string[];
};

export type ResolvedPlatformAccounts = {
  id: string;
  code: string;
  name: string;
  accountIds: string[];
};

export type ResolvedScheduleTargets = {
  platforms: ResolvedPlatformAccounts[];
  totalActiveAccounts: number;
  inactiveSelectedCount: number;
  isPureSingleCategory: boolean;
  primaryCategoryId: string | null;
};

type Queryable = Pick<PoolClient, "query">;

type ScheduleDbRow = {
  id: string;
  name: string;
  enabled: boolean;
  category_id: string | null;
  category_name: string | null;
  account_mode?: ScheduleAccountMode | string | null;
  category_ids?: unknown;
  account_ids?: unknown;
  excluded_account_ids?: unknown;
  target_worker_id?: string | null;
  platform_mode: SchedulePlatformMode;
  platform_ids: unknown;
  task_limit: number;
  priority: number;
  timezone: string;
  cadence_type: ScheduleCadenceType;
  cadence_config: ScheduleCadenceConfig;
  window_mode: ScheduleWindowMode;
  window_config: ScheduleWindowConfig;
  next_run_at_ms: string | number | null;
  last_triggered_at_ms: string | number | null;
  last_run_date: string | null;
  last_task_count: number;
  last_error: string | null;
};

export function parseStringIdList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return [...new Set(raw.map((v) => String(v ?? "").trim()).filter(Boolean))];
}

export function normalizeScheduleScopeFromRow(row: {
  account_mode?: unknown;
  category_id?: string | null;
  category_ids?: unknown;
  platform_mode?: unknown;
  platform_ids?: unknown;
  account_ids?: unknown;
  excluded_account_ids?: unknown;
}): ScheduleAccountScope {
  const accountMode: ScheduleAccountMode = row.account_mode === "accounts" ? "accounts" : "category";
  const platformMode: SchedulePlatformMode = row.platform_mode === "selected" ? "selected" : "all_active";
  const rawCategoryIds = parseStringIdList(row.category_ids);
  const categoryIds = accountMode === "category"
    ? (rawCategoryIds.length ? rawCategoryIds : (row.category_id ? [String(row.category_id).trim()].filter(Boolean) : []))
    : [];
  const platformIds = accountMode === "category" && platformMode === "selected"
    ? parseStringIdList(row.platform_ids)
    : [];
  const excludedAccountIds = accountMode === "category"
    ? parseStringIdList(row.excluded_account_ids)
    : [];
  const excludedSet = new Set(excludedAccountIds);
  const accountIds = parseStringIdList(row.account_ids).filter((id) => !excludedSet.has(id));
  return {
    accountMode,
    categoryIds,
    platformMode: accountMode === "accounts" ? "all_active" : platformMode,
    platformIds,
    accountIds,
    excludedAccountIds,
  };
}

function rowToRule(row: ScheduleDbRow): NormalizedScheduleRule {
  return normalizeScheduleRule({
    timezone: row.timezone || SCHEDULE_DEFAULT_TIME_ZONE,
    cadenceType: row.cadence_type,
    cadenceConfig: row.cadence_config,
    windowMode: row.window_mode,
    windowConfig: row.window_config,
  });
}

export async function resolveScheduleTargets(
  client: Queryable,
  scope: ScheduleAccountScope,
): Promise<ResolvedScheduleTargets> {
  const accountMode: ScheduleAccountMode = scope.accountMode === "accounts" ? "accounts" : "category";
  const excludedSet = new Set(accountMode === "category" ? parseStringIdList(scope.excludedAccountIds) : []);
  const accountIds = parseStringIdList(scope.accountIds).filter((id) => !excludedSet.has(id));

  type Entry = {
    accountId: string;
    handle: string;
    platformId: string;
    platformCode: string;
    platformName: string;
  };
  const activeByAccountId = new Map<string, Entry>();
  let inactiveSelectedCount = 0;

  if (accountMode === "accounts") {
    if (accountIds.length) {
      const res = await client.query(
        `select a.id as account_id, a.handle, a.active,
                p.id as platform_id, p.code as platform_code, p.name as platform_name, p.enabled as platform_enabled
           from social_accounts a
           join platforms p on p.id = a.platform_id
          where a.id = any($1::text[])
          order by p.code asc, a.handle asc`,
        [accountIds],
      );
      let activeSelected = 0;
      for (const r of res.rows as any[]) {
        if (r.active && r.platform_enabled) {
          activeSelected += 1;
          activeByAccountId.set(r.account_id, {
            accountId: r.account_id,
            handle: String(r.handle || ""),
            platformId: r.platform_id,
            platformCode: r.platform_code,
            platformName: r.platform_name,
          });
        }
      }
      inactiveSelectedCount = Math.max(0, accountIds.length - activeSelected);
    }
  } else {
    const categoryIds = parseStringIdList(scope.categoryIds);
    const platformMode: SchedulePlatformMode = scope.platformMode === "selected" ? "selected" : "all_active";
    const platformIds = platformMode === "selected" ? parseStringIdList(scope.platformIds) : [];

    if (categoryIds.length && (platformMode === "all_active" || platformIds.length > 0)) {
      const baseRes = platformMode === "selected"
        ? await client.query(
            `select distinct a.id as account_id, a.handle,
                    p.id as platform_id, p.code as platform_code, p.name as platform_name
               from social_accounts a
               join platforms p on p.id = a.platform_id
               join account_category_members m on m.account_id = a.id
              where a.active = true
                and p.enabled = true
                and m.category_id = any($1::text[])
                and p.id = any($2::text[])
              order by p.code asc, a.handle asc`,
            [categoryIds, platformIds],
          )
        : await client.query(
            `select distinct a.id as account_id, a.handle,
                    p.id as platform_id, p.code as platform_code, p.name as platform_name
               from social_accounts a
               join platforms p on p.id = a.platform_id
               join account_category_members m on m.account_id = a.id
              where a.active = true
                and p.enabled = true
                and m.category_id = any($1::text[])
              order by p.code asc, a.handle asc`,
            [categoryIds],
          );
      for (const r of baseRes.rows as any[]) {
        if (excludedSet.has(r.account_id)) continue;
        activeByAccountId.set(r.account_id, {
          accountId: r.account_id,
          handle: String(r.handle || ""),
          platformId: r.platform_id,
          platformCode: r.platform_code,
          platformName: r.platform_name,
        });
      }
    }

    if (accountIds.length) {
      const extraRes = await client.query(
        `select a.id as account_id, a.handle, a.active,
                p.id as platform_id, p.code as platform_code, p.name as platform_name, p.enabled as platform_enabled
           from social_accounts a
           join platforms p on p.id = a.platform_id
          where a.id = any($1::text[])
          order by p.code asc, a.handle asc`,
        [accountIds],
      );
      let activeExtra = 0;
      for (const r of extraRes.rows as any[]) {
        if (r.active && r.platform_enabled) {
          activeExtra += 1;
          if (!excludedSet.has(r.account_id)) {
            activeByAccountId.set(r.account_id, {
              accountId: r.account_id,
              handle: String(r.handle || ""),
              platformId: r.platform_id,
              platformCode: r.platform_code,
              platformName: r.platform_name,
            });
          }
        }
      }
      inactiveSelectedCount = Math.max(0, accountIds.length - activeExtra);
    }
  }

  const byPlatform = new Map<string, { id: string; code: string; name: string; entries: Entry[] }>();
  for (const entry of activeByAccountId.values()) {
    let bucket = byPlatform.get(entry.platformId);
    if (!bucket) {
      bucket = {
        id: entry.platformId,
        code: entry.platformCode,
        name: entry.platformName,
        entries: [],
      };
      byPlatform.set(entry.platformId, bucket);
    }
    bucket.entries.push(entry);
  }

  const platforms: ResolvedPlatformAccounts[] = [...byPlatform.values()]
    .sort((a, b) => a.code.localeCompare(b.code))
    .map((bucket) => ({
      id: bucket.id,
      code: bucket.code,
      name: bucket.name,
      accountIds: bucket.entries
        .sort((a, b) => a.handle.localeCompare(b.handle) || a.accountId.localeCompare(b.accountId))
        .map((e) => e.accountId),
    }));

  const categoryIds = accountMode === "category" ? parseStringIdList(scope.categoryIds) : [];
  const isPureSingleCategory = accountMode === "category"
    && categoryIds.length === 1
    && accountIds.length === 0
    && excludedSet.size === 0;

  return {
    platforms,
    totalActiveAccounts: activeByAccountId.size,
    inactiveSelectedCount,
    isPureSingleCategory,
    primaryCategoryId: accountMode === "category" && categoryIds.length === 1 ? categoryIds[0] : null,
  };
}

async function resolveCategoryNames(client: Queryable, categoryIds: string[]): Promise<string[]> {
  if (!categoryIds.length) return [];
  const res = await client.query(
    `select id, name from account_categories where id = any($1::text[])`,
    [categoryIds],
  );
  const byId = new Map<string, string>((res.rows as any[]).map((r) => [r.id, r.name]));
  return categoryIds.map((id) => byId.get(id) || id);
}

async function insertTasksForSchedule(
  client: PoolClient,
  row: ScheduleDbRow,
  rule: NormalizedScheduleRule,
  runDate: string,
  slotKey: string,
  nowMs: number,
  triggerMode: "auto" | "manual",
): Promise<{
  taskIds: string[];
  batchKey: string;
  windowStart: string;
  windowEnd: string;
  windowEndTsMs: number;
  endsAtRunTime: boolean;
  error: string | null;
}> {
  const batchKey = triggerMode === "auto"
    ? slotKey
    : `manual-${formatHourlySlotKey(nowMs, rule.timezone)}-${randomUUID().slice(0, 6)}`;
  const window = computeScheduleWindow(runDate, rule.windowMode, rule.windowConfig, rule.timezone, { runAtMs: nowMs });
  if (!window) {
    const endDate = addDaysToDateKey(runDate, resolveEndOffsetDays(rule.windowConfig));
    return {
      taskIds: [],
      batchKey,
      windowStart: "",
      windowEnd: "",
      windowEndTsMs: 0,
      endsAtRunTime: false,
      error: `抓取起始日期晚于截止日期 ${endDate}，跳过本次执行`,
    };
  }

  const scope = normalizeScheduleScopeFromRow(row);
  const targets = await resolveScheduleTargets(client, scope);
  const categoryNames = scope.accountMode === "category"
    ? (scope.categoryIds.length === 1 && row.category_name
        ? [row.category_name]
        : await resolveCategoryNames(client, scope.categoryIds))
    : [];
  const scopeLabel = formatScheduleScopeLabel({
    accountMode: scope.accountMode,
    accountTypes: categoryNames,
    accountCount: targets.totalActiveAccounts || scope.accountIds.length,
    extraAccountCount: scope.accountMode === "category" ? scope.accountIds.length : 0,
    excludedAccountCount: scope.excludedAccountIds.length,
  });

  if (!targets.platforms.length) {
    const typeLabel = categoryNames.join("、") || row.category_name || row.category_id || "未命名范围";
    const errorMessage =
      scope.accountMode === "accounts"
        ? `所选的 ${scope.accountIds.length} 个指定账号中没有启用中的账号`
        : scope.excludedAccountIds.length > 0
          ? `账号范围「${scopeLabel}」排除指定账号后没有启用中的账号`
          : scope.platformMode === "selected"
            ? `账号类型「${typeLabel}」在所选平台下没有启用中的账号`
            : `账号类型「${typeLabel}」下没有启用中的账号`;
    return {
      taskIds: [],
      batchKey,
      windowStart: window.windowStart,
      windowEnd: window.windowEnd,
      windowEndTsMs: window.windowEndTsMs,
      endsAtRunTime: window.endsAtRunTime,
      error: errorMessage,
    };
  }

  const targetWorkerId = String(row.target_worker_id || "").trim() || null;
  const baseParams: Record<string, any> = {
    since: window.windowStart,
    until: window.windowEnd,
    limit: Number(row.task_limit || 0),
    timezone: rule.timezone,
    windowStartTsMs: window.windowStartTsMs,
    windowEndTsMs: window.windowEndTsMs,
    scheduleId: row.id,
    scheduleName: row.name,
    scheduleCadence: rule.cadenceType,
    scheduleBatchKey: batchKey,
    scheduleTrigger: triggerMode,
    scheduleAccountMode: scope.accountMode,
    ...(targetWorkerId ? { targetWorkerId } : {}),
  };
  const priority = Number(row.priority ?? 100);
  const scheduleRunDate = triggerMode === "auto" ? slotKey : null;
  const taskCategoryId = targets.isPureSingleCategory ? targets.primaryCategoryId : null;
  const taskIds: string[] = [];

  for (const platform of targets.platforms) {
    const id = `task-${randomUUID()}`;
    const taskParams = targets.isPureSingleCategory
      ? baseParams
      : {
          ...baseParams,
          accountIds: platform.accountIds,
          scopeLabel,
        };
    const paramsJson = JSON.stringify(taskParams);
    const inserted = triggerMode === "auto"
      ? await client.query(
          `insert into scrape_tasks(
             id, platform_id, category_id, account_type, schedule_id, schedule_run_date,
             params, priority, status, scheduled_at_ms, lease_owner, lease_until_ms,
             attempts, run_id, last_error, created_ts_ms, updated_ts_ms
           ) values (
             $1, $2, $3, null, $4, $5,
             $6::jsonb, $7, 'pending', $8, null, null,
             0, null, null, $8, $8
           )
           on conflict (schedule_id, schedule_run_date, platform_id)
             where schedule_id is not null and schedule_run_date is not null
           do nothing
           returning id`,
          [id, platform.id, taskCategoryId, row.id, scheduleRunDate, paramsJson, priority, nowMs],
        )
      : await client.query(
          `insert into scrape_tasks(
             id, platform_id, category_id, account_type, schedule_id, schedule_run_date,
             params, priority, status, scheduled_at_ms, lease_owner, lease_until_ms,
             attempts, run_id, last_error, created_ts_ms, updated_ts_ms
           ) values (
             $1, $2, $3, null, $4, null,
             $5::jsonb, $6, 'pending', $7, null, null,
             0, null, null, $7, $7
           )
           returning id`,
          [id, platform.id, taskCategoryId, row.id, paramsJson, priority, nowMs],
        );
    if (inserted.rows.length) {
      taskIds.push(inserted.rows[0].id);
    }
  }

  return {
    taskIds,
    batchKey,
    windowStart: window.windowStart,
    windowEnd: window.windowEnd,
    windowEndTsMs: window.windowEndTsMs,
    endsAtRunTime: window.endsAtRunTime,
    error: null,
  };
}

async function processOneDueSchedule(pool: Pool, nowMs: number): Promise<MaterializeScheduleResult | null> {
  const client = await pool.connect();
  try {
    await client.query("begin");
    const selected = await client.query(
      `select s.*, c.name as category_name
         from task_schedules s
         left join account_categories c on c.id = s.category_id
        where s.enabled = true
          and s.next_run_at_ms is not null
          and s.next_run_at_ms <= $1
        order by s.next_run_at_ms asc, s.created_ts_ms asc
        for update of s skip locked
        limit 1`,
      [nowMs],
    );
    if (!selected.rows.length) {
      await client.query("commit");
      return null;
    }

    const row = selected.rows[0] as ScheduleDbRow;
    const rule = rowToRule(row);
    const dueMs = Number(row.next_run_at_ms);

    if (rule.cadenceType === "hourly") {
      const latestDue = computeLatestDueHourlySlot(rule, nowMs);
      const nextRunAtMs = computeNextRunAtMs(rule, nowMs, { excludeSlot: latestDue.slotKey });

      if (row.last_run_date === latestDue.slotKey) {
        const skippedReason = `${latestDue.slotKey} 已触发过，跳过重复生成`;
        await client.query(
          `update task_schedules
              set next_run_at_ms = $2,
                  updated_ts_ms = $3
            where id = $1`,
          [row.id, nextRunAtMs, nowMs],
        );
        await client.query("commit");
        return {
          scheduleId: row.id,
          scheduleName: row.name,
          runDate: null,
          createdTaskIds: [],
          skippedReason,
          nextRunAtMs,
        };
      }

      // Guard against pile-up: if this hourly schedule still has active primary
      // tasks pending or running, skip this slot and retry on the next hour.
      const activeTasks = await client.query(
        `select count(*)::int as cnt
           from scrape_tasks
          where schedule_id = $1
            and params->>'parentTaskId' is null
            and status in ('pending', 'running')`,
        [row.id],
      );
      if (Number(activeTasks.rows[0]?.cnt || 0) > 0) {
        const skippedReason = `上一轮仍有 ${activeTasks.rows[0].cnt} 个任务未完成，跳过本轮（${latestDue.slotKey}）以防堆积`;
        await client.query(
          `update task_schedules
              set next_run_at_ms = $2,
                  last_error = $3,
                  updated_ts_ms = $4
            where id = $1`,
          [row.id, nextRunAtMs, skippedReason, nowMs],
        );
        await client.query("commit");
        return {
          scheduleId: row.id,
          scheduleName: row.name,
          runDate: latestDue.slotKey,
          createdTaskIds: [],
          skippedReason,
          nextRunAtMs,
        };
      }

      const outcome = await insertTasksForSchedule(
        client,
        row,
        rule,
        latestDue.runDate,
        latestDue.slotKey,
        nowMs,
        "auto",
      );

      if (outcome.error) {
        await client.query(
          `update task_schedules
              set next_run_at_ms = $2,
                  last_triggered_at_ms = $3,
                  last_run_date = $4,
                  last_task_count = 0,
                  last_error = $5,
                  updated_ts_ms = $3
            where id = $1`,
          [row.id, nextRunAtMs, nowMs, latestDue.slotKey, outcome.error],
        );
        await client.query("commit");
        return {
          scheduleId: row.id,
          scheduleName: row.name,
          runDate: latestDue.slotKey,
          createdTaskIds: [],
          skippedReason: outcome.error,
          nextRunAtMs,
        };
      }

      await client.query(
        `update task_schedules
            set next_run_at_ms = $2,
                last_triggered_at_ms = $3,
                last_run_date = $4,
                last_task_count = $5,
                last_error = null,
                updated_ts_ms = $3
          where id = $1`,
        [row.id, nextRunAtMs, nowMs, latestDue.slotKey, outcome.taskIds.length],
      );
      await client.query("commit");
      return {
        scheduleId: row.id,
        scheduleName: row.name,
        runDate: latestDue.slotKey,
        createdTaskIds: outcome.taskIds,
        skippedReason: null,
        nextRunAtMs,
      };
    }

    const dueDate = dateKeyInTimeZone(dueMs, rule.timezone);
    const todayDate = dateKeyInTimeZone(nowMs, rule.timezone);

    // Decide which business day (if any) to materialize right now:
    // - Same day as scheduled (on-time or minor delay): run for todayDate unless already ran today.
    // - Past day (after multi-day downtime): never backfill old missed days; only run todayDate
    //   if today itself is a matching cadence day, its trigger time has passed, and it hasn't run yet.
    let runDateToExecute: string | null = null;
    let skippedReason: string | null = null;

    if (dueDate === todayDate) {
      if (row.last_run_date === todayDate) {
        skippedReason = `${todayDate} 已触发过，跳过重复生成`;
      } else {
        runDateToExecute = todayDate;
      }
    } else if (dueDate < todayDate) {
      const todayIsScheduled = isCadenceRunDate(rule, todayDate);
      const todayTriggerPassed = todayIsScheduled
        && triggerMsOnDate(todayDate, rule.cadenceConfig.time || "09:00", rule.timezone) <= nowMs;
      if (todayTriggerPassed && row.last_run_date !== todayDate) {
        runDateToExecute = todayDate;
      } else {
        skippedReason = `已跳过过期排期 ${dueDate}（不回补历史）`;
      }
    } else {
      // dueDate > todayDate should not happen when dueMs <= nowMs, guard anyway.
      skippedReason = `排期日期 ${dueDate} 未到`;
    }

    if (!runDateToExecute) {
      const nextRunAtMs = computeNextRunAtMs(rule, nowMs, { excludeDate: row.last_run_date || undefined });
      await client.query(
        `update task_schedules
            set next_run_at_ms = $2,
                updated_ts_ms = $3
          where id = $1`,
        [row.id, nextRunAtMs, nowMs],
      );
      await client.query("commit");
      return {
        scheduleId: row.id,
        scheduleName: row.name,
        runDate: null,
        createdTaskIds: [],
        skippedReason,
        nextRunAtMs,
      };
    }

    const outcome = await insertTasksForSchedule(client, row, rule, runDateToExecute, runDateToExecute, nowMs, "auto");
    const nextRunAtMs = computeNextRunAtMs(rule, nowMs, { excludeDate: runDateToExecute });

    if (outcome.error) {
      await client.query(
        `update task_schedules
            set next_run_at_ms = $2,
                last_triggered_at_ms = $3,
                last_run_date = $4,
                last_task_count = 0,
                last_error = $5,
                updated_ts_ms = $3
          where id = $1`,
        [row.id, nextRunAtMs, nowMs, runDateToExecute, outcome.error],
      );
      await client.query("commit");
      return {
        scheduleId: row.id,
        scheduleName: row.name,
        runDate: runDateToExecute,
        createdTaskIds: [],
        skippedReason: outcome.error,
        nextRunAtMs,
      };
    }

    await client.query(
      `update task_schedules
          set next_run_at_ms = $2,
              last_triggered_at_ms = $3,
              last_run_date = $4,
              last_task_count = $5,
              last_error = null,
              updated_ts_ms = $3
        where id = $1`,
      [row.id, nextRunAtMs, nowMs, runDateToExecute, outcome.taskIds.length],
    );
    await client.query("commit");
    return {
      scheduleId: row.id,
      scheduleName: row.name,
      runDate: runDateToExecute,
      createdTaskIds: outcome.taskIds,
      skippedReason: null,
      nextRunAtMs,
    };
  } catch (error) {
    await client.query("rollback").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Check all enabled schedules whose `next_run_at_ms <= nowMs` and materialize
 * their current-day `scrape_tasks`. Safe to invoke concurrently from both Web
 * and Crawler Worker (protected by row lock + unique partial index).
 */
export async function materializeDueSchedules(
  pool: Pool,
  options: { nowMs?: number; limit?: number } = {},
): Promise<MaterializeBatchResult> {
  const nowMs = options.nowMs ?? Date.now();
  const limit = Math.max(1, options.limit ?? 20);
  const results: MaterializeScheduleResult[] = [];
  let createdTasks = 0;

  for (let i = 0; i < limit; i++) {
    try {
      const result = await processOneDueSchedule(pool, nowMs);
      if (!result) break;
      results.push(result);
      createdTasks += result.createdTaskIds.length;
    } catch (error: any) {
      if (error?.code === "42P01") {
        // task_schedules table not migrated yet; do not crash worker or web server.
        return { processed: results.length, createdTasks, results, tableMissing: true };
      }
      throw error;
    }
  }

  return {
    processed: results.length,
    createdTasks,
    results,
  };
}

/**
 * Manually trigger a schedule once right now using today's date in the schedule's
 * timezone. Does not modify `next_run_at_ms` or `last_run_date`, so the regular
 * cadence continues uninterrupted.
 */
export async function triggerScheduleNow(
  pool: Pool,
  scheduleId: string,
  options: { nowMs?: number } = {},
): Promise<TriggerScheduleNowResult | null> {
  const nowMs = options.nowMs ?? Date.now();
  const client = await pool.connect();
  try {
    await client.query("begin");
    const selected = await client.query(
      `select s.*, c.name as category_name
         from task_schedules s
         left join account_categories c on c.id = s.category_id
        where s.id = $1
        for update of s`,
      [scheduleId],
    );
    if (!selected.rows.length) {
      await client.query("commit");
      return null;
    }

    const row = selected.rows[0] as ScheduleDbRow;
    const rule = rowToRule(row);
    const runDate = dateKeyInTimeZone(nowMs, rule.timezone);
    const outcome = await insertTasksForSchedule(client, row, rule, runDate, runDate, nowMs, "manual");
    if (outcome.error) {
      await client.query("rollback");
      throw new Error(outcome.error);
    }

    await client.query(
      `update task_schedules
          set last_triggered_at_ms = $2,
              last_task_count = $3,
              last_error = null,
              updated_ts_ms = $2
        where id = $1`,
      [row.id, nowMs, outcome.taskIds.length],
    );
    await client.query("commit");

    return {
      scheduleId: row.id,
      scheduleName: row.name,
      runDate,
      batchKey: outcome.batchKey,
      windowStart: outcome.windowStart,
      windowEnd: outcome.windowEnd,
      windowEndTsMs: outcome.windowEndTsMs,
      endsAtRunTime: outcome.endsAtRunTime,
      taskIds: outcome.taskIds,
    };
  } catch (error) {
    await client.query("rollback").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}
