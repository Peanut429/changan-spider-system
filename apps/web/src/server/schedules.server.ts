import type { DbHandle } from "@changan/db";
import { prefixedId } from "@changan/shared";

type Pool = DbHandle["pool"];
import {
  SCHEDULE_DEFAULT_TIME_ZONE,
  buildDefaultScheduleName,
  computeNextRunAtMs,
  computeScheduleWindow,
  dateKeyInTimeZone,
  extractDateFromSlotKey,
  formatHourlySlotKey,
  isValidDateKey,
  normalizeScheduleRule,
  type ScheduleCadenceConfig,
  type ScheduleCadenceType,
  type SchedulePlatformMode,
  type ScheduleWindowConfig,
  type ScheduleWindowMode,
} from "@changan/db/schedule-calc";
import { triggerScheduleNow } from "@changan/db/schedules";

const TIME_ZONE = process.env.SCRAPE_TIMEZONE || SCHEDULE_DEFAULT_TIME_ZONE;

type Json = Record<string, any>;

function text(value: unknown): string {
  return String(value ?? "").trim();
}

function iso(ms: unknown): string | null {
  const n = Number(ms);
  return Number.isFinite(n) && n > 0 ? new Date(n).toISOString() : null;
}

function parsePlatformIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return [...new Set(raw.map((value) => text(value)).filter(Boolean))];
}

function scheduleDto(row: any, activeStats?: { platformCount: number; accountCount: number }): Json {
  const cadenceType = row.cadence_type as ScheduleCadenceType;
  const cadenceConfig = (row.cadence_config || {}) as ScheduleCadenceConfig;
  const windowMode = row.window_mode as ScheduleWindowMode;
  const windowConfig = (row.window_config || {}) as ScheduleWindowConfig;
  const timezone = row.timezone || TIME_ZONE;
  const nextRunAtMs = row.next_run_at_ms == null ? null : Number(row.next_run_at_ms);

  let nextRunDate: string | null = null;
  let nextWindowStart: string | null = null;
  let nextWindowEnd: string | null = null;
  let nextWindowEndsAtRunTime = false;
  if (row.enabled && nextRunAtMs && Number.isFinite(nextRunAtMs)) {
    nextRunDate = dateKeyInTimeZone(nextRunAtMs, timezone);
    try {
      const win = computeScheduleWindow(nextRunDate, windowMode, windowConfig, timezone, { runAtMs: nextRunAtMs });
      nextWindowStart = win?.windowStart ?? null;
      nextWindowEnd = win?.windowEnd ?? null;
      nextWindowEndsAtRunTime = win?.endsAtRunTime ?? false;
    } catch {
      // Keep nulls if window config is invalid
    }
  }

  return {
    id: row.id,
    name: row.name,
    enabled: Boolean(row.enabled),
    categoryId: row.category_id,
    accountType: row.category_name || "",
    platformMode: row.platform_mode as SchedulePlatformMode,
    platformIds: parsePlatformIds(row.platform_ids),
    taskLimit: Number(row.task_limit || 0),
    priority: Number(row.priority ?? 100),
    timezone,
    cadenceType,
    cadenceConfig,
    windowMode,
    windowConfig,
    nextRunAt: row.enabled ? iso(nextRunAtMs) : null,
    nextRunDate,
    nextWindowStart,
    nextWindowEnd,
    nextWindowEndsAtRunTime,
    lastTriggeredAt: iso(row.last_triggered_at_ms),
    lastRunDate: extractDateFromSlotKey(row.last_run_date),
    lastRunSlot: row.last_run_date || null,
    lastTaskCount: Number(row.last_task_count || 0),
    lastError: row.last_error || null,
    activePlatformCount: activeStats?.platformCount ?? 0,
    activeAccountCount: activeStats?.accountCount ?? 0,
    createdAt: iso(row.created_ts_ms),
    updatedAt: iso(row.updated_ts_ms),
  };
}

async function resolveCategory(pool: Pool, accountType: string): Promise<{ id: string; name: string }> {
  const name = text(accountType);
  if (!name) throw new Error("请选择账号类型");
  const existing = await pool.query(
    "select id, name from account_categories where (code = $1 or name = $1) and active = true limit 1",
    [name],
  );
  if (!existing.rows.length) {
    throw new Error(`账号类型不存在：${name}`);
  }
  return { id: existing.rows[0].id, name: existing.rows[0].name };
}

async function validateSchedulePayload(pool: Pool, body: Json) {
  const category = await resolveCategory(pool, body.accountType);
  const platformMode = text(body.platformMode || "all_active") as SchedulePlatformMode;
  if (platformMode !== "all_active" && platformMode !== "selected") {
    throw new Error("平台策略无效");
  }

  let platformIds: string[] = [];
  if (platformMode === "selected") {
    platformIds = parsePlatformIds(body.platformIds);
    if (!platformIds.length) throw new Error("指定平台模式下至少选择一个平台");
    if (platformIds.length > 50) throw new Error("最多选择 50 个平台");
    const platResult = await pool.query(
      "select id, name, enabled from platforms where id = any($1::text[])",
      [platformIds],
    );
    const byId = new Map<string, any>(platResult.rows.map((r: any) => [r.id, r]));
    const invalid = platformIds.filter((id) => !byId.get(id)?.enabled);
    if (invalid.length) {
      throw new Error(`平台不存在或已停用：${invalid.map((id) => byId.get(id)?.name || id).join("、")}`);
    }
  }

  const taskLimit = Number(body.taskLimit ?? 0);
  if (!Number.isInteger(taskLimit) || taskLimit < 0) {
    throw new Error("内容上限必须是非负整数");
  }

  const priority = Number(body.priority ?? 100);
  if (!Number.isInteger(priority) || priority < 0 || priority > 1000) {
    throw new Error("优先级必须是 0~1000 的整数");
  }

  const rule = normalizeScheduleRule({
    timezone: body.timezone || TIME_ZONE,
    cadenceType: body.cadenceType,
    cadenceConfig: body.cadenceConfig,
    windowMode: body.windowMode,
    windowConfig: body.windowConfig,
  });

  const rawName = text(body.name);
  const name = rawName || buildDefaultScheduleName(
    category.name,
    rule.cadenceType,
    rule.cadenceConfig,
    rule.windowMode,
    rule.windowConfig,
  );
  if (name.length > 120) throw new Error("计划名称不能超过 120 个字符");

  const enabled = body.enabled === undefined ? true : Boolean(body.enabled);

  return {
    name,
    enabled,
    category,
    platformMode,
    platformIds,
    taskLimit,
    priority,
    rule,
  };
}

async function computeCoverageMap(
  pool: Pool,
  rows: any[],
): Promise<Map<string, { platformCount: number; accountCount: number }>> {
  const map = new Map<string, { platformCount: number; accountCount: number }>();
  if (!rows.length) return map;

  const categoryIds = [...new Set(rows.map((r) => r.category_id).filter(Boolean))];
  if (!categoryIds.length) return map;

  const counts = await pool.query(
    `select m.category_id, a.platform_id, count(*)::int as cnt
       from account_category_members m
       join social_accounts a on a.id = m.account_id and a.active = true
       join platforms p on p.id = a.platform_id and p.enabled = true
      where m.category_id = any($1::text[])
      group by m.category_id, a.platform_id`,
    [categoryIds],
  );

  const byCategory = new Map<string, Map<string, number>>();
  for (const r of counts.rows) {
    let platMap = byCategory.get(r.category_id);
    if (!platMap) {
      platMap = new Map();
      byCategory.set(r.category_id, platMap);
    }
    platMap.set(r.platform_id, Number(r.cnt || 0));
  }

  for (const row of rows) {
    const platMap = byCategory.get(row.category_id);
    if (!platMap) {
      map.set(row.id, { platformCount: 0, accountCount: 0 });
      continue;
    }
    if (row.platform_mode === "selected") {
      const selected = new Set(parsePlatformIds(row.platform_ids));
      let platformCount = 0;
      let accountCount = 0;
      for (const [platformId, count] of platMap.entries()) {
        if (selected.has(platformId) && count > 0) {
          platformCount += 1;
          accountCount += count;
        }
      }
      map.set(row.id, { platformCount, accountCount });
    } else {
      let platformCount = 0;
      let accountCount = 0;
      for (const count of platMap.values()) {
        if (count > 0) {
          platformCount += 1;
          accountCount += count;
        }
      }
      map.set(row.id, { platformCount, accountCount });
    }
  }

  return map;
}

const SCHEDULE_SELECT = `
  select s.*, c.name as category_name
    from task_schedules s
    left join account_categories c on c.id = s.category_id
`;

async function fetchScheduleById(pool: Pool, id: string): Promise<Json | null> {
  const result = await pool.query(`${SCHEDULE_SELECT} where s.id = $1`, [id]);
  if (!result.rows.length) return null;
  const stats = await computeCoverageMap(pool, result.rows);
  return scheduleDto(result.rows[0], stats.get(id));
}

export async function listSchedules(pool: Pool): Promise<{ schedules: Json[]; migrationRequired?: boolean }> {
  try {
    const result = await pool.query(
      `${SCHEDULE_SELECT}
       order by s.enabled desc, s.next_run_at_ms asc nulls last, s.created_ts_ms desc`,
    );
    const stats = await computeCoverageMap(pool, result.rows);
    return {
      schedules: result.rows.map((row: any) => scheduleDto(row, stats.get(row.id))),
    };
  } catch (error: any) {
    if (error?.code === "42P01") {
      return { schedules: [], migrationRequired: true };
    }
    throw error;
  }
}

export async function createSchedule(pool: Pool, body: Json): Promise<Json> {
  const data = await validateSchedulePayload(pool, body);
  const now = Date.now();
  const nextRunAtMs = data.enabled ? computeNextRunAtMs(data.rule, now) : null;
  const id = prefixedId("sched");

  await pool.query(
    `insert into task_schedules(
       id, name, enabled, category_id, platform_mode, platform_ids,
       task_limit, priority, timezone, cadence_type, cadence_config,
       window_mode, window_config, next_run_at_ms, last_triggered_at_ms,
       last_run_date, last_task_count, last_error, created_ts_ms, updated_ts_ms
     ) values (
       $1, $2, $3, $4, $5, $6::jsonb,
       $7, $8, $9, $10, $11::jsonb,
       $12, $13::jsonb, $14, null,
       null, 0, null, $15, $15
     )`,
    [
      id,
      data.name,
      data.enabled,
      data.category.id,
      data.platformMode,
      JSON.stringify(data.platformIds),
      data.taskLimit,
      data.priority,
      data.rule.timezone,
      data.rule.cadenceType,
      JSON.stringify(data.rule.cadenceConfig),
      data.rule.windowMode,
      JSON.stringify(data.rule.windowConfig),
      nextRunAtMs,
      now,
    ],
  );

  const created = await fetchScheduleById(pool, id);
  if (!created) throw new Error("创建周期计划失败");
  return created;
}

export async function updateSchedule(pool: Pool, id: string, body: Json): Promise<Json | null> {
  const existing = await pool.query("select * from task_schedules where id = $1", [id]);
  if (!existing.rows.length) return null;
  const current = existing.rows[0];

  const data = await validateSchedulePayload(pool, {
    ...body,
    enabled: body.enabled === undefined ? current.enabled : body.enabled,
  });
  const now = Date.now();
  const nextRunAtMs = data.enabled
    ? computeNextRunAtMs(
        data.rule,
        now,
        data.rule.cadenceType === "hourly"
          ? { excludeSlot: current.last_run_date || undefined }
          : { excludeDate: current.last_run_date || undefined },
      )
    : null;

  await pool.query(
    `update task_schedules
        set name = $2,
            enabled = $3,
            category_id = $4,
            platform_mode = $5,
            platform_ids = $6::jsonb,
            task_limit = $7,
            priority = $8,
            timezone = $9,
            cadence_type = $10,
            cadence_config = $11::jsonb,
            window_mode = $12,
            window_config = $13::jsonb,
            next_run_at_ms = $14,
            last_error = null,
            updated_ts_ms = $15
      where id = $1`,
    [
      id,
      data.name,
      data.enabled,
      data.category.id,
      data.platformMode,
      JSON.stringify(data.platformIds),
      data.taskLimit,
      data.priority,
      data.rule.timezone,
      data.rule.cadenceType,
      JSON.stringify(data.rule.cadenceConfig),
      data.rule.windowMode,
      JSON.stringify(data.rule.windowConfig),
      nextRunAtMs,
      now,
    ],
  );

  return fetchScheduleById(pool, id);
}

export async function setScheduleEnabled(pool: Pool, id: string, enabled: boolean): Promise<Json | null> {
  const existing = await pool.query("select * from task_schedules where id = $1", [id]);
  if (!existing.rows.length) return null;
  const row = existing.rows[0];
  const now = Date.now();

  let nextRunAtMs: number | null = null;
  if (enabled) {
    const rule = normalizeScheduleRule({
      timezone: row.timezone || TIME_ZONE,
      cadenceType: row.cadence_type,
      cadenceConfig: row.cadence_config,
      windowMode: row.window_mode,
      windowConfig: row.window_config,
    });
    // Always compute strictly from `now` forward so paused periods are never backfilled.
    nextRunAtMs = computeNextRunAtMs(
      rule,
      now,
      rule.cadenceType === "hourly"
        ? { excludeSlot: row.last_run_date || undefined }
        : { excludeDate: row.last_run_date || undefined },
    );
  }

  await pool.query(
    `update task_schedules
        set enabled = $2,
            next_run_at_ms = $3,
            updated_ts_ms = $4
      where id = $1`,
    [id, enabled, nextRunAtMs, now],
  );

  return fetchScheduleById(pool, id);
}

export async function deleteSchedule(pool: Pool, id: string): Promise<boolean> {
  const result = await pool.query("delete from task_schedules where id = $1 returning id", [id]);
  return result.rows.length > 0;
}

export async function triggerSchedule(pool: Pool, id: string): Promise<{ result: Json; schedule: Json } | null> {
  const triggered = await triggerScheduleNow(pool, id);
  if (!triggered) return null;
  const schedule = await fetchScheduleById(pool, id);
  if (!schedule) return null;
  return { result: triggered, schedule };
}

export async function getSchedule(pool: Pool, id: string): Promise<Json | null> {
  return fetchScheduleById(pool, id);
}

function formatZonedDateTime(ms: number | null, timeZone: string): string {
  if (!ms || !Number.isFinite(ms)) return "";
  return formatHourlySlotKey(ms, timeZone).replace("T", " ");
}

function resolveBatchKey(row: any, timeZone: string): string {
  const fromParam = text(row.params?.scheduleBatchKey);
  if (fromParam) return fromParam;
  const fromCol = text(row.schedule_run_date);
  if (fromCol) return fromCol;
  const scheduled = Number(row.scheduled_at_ms);
  if (Number.isFinite(scheduled) && scheduled > 0) {
    return formatHourlySlotKey(scheduled, timeZone);
  }
  return row.id;
}

function resolveBatchStatus(tasks: Array<{ status: string; runStatus: string | null }>): string {
  if (!tasks.length) return "pending";
  if (tasks.some((t) => t.status === "running")) return "running";
  if (tasks.some((t) => t.status === "pending")) return "pending";
  if (tasks.some((t) => t.status === "paused")) return "paused";
  const allCancelled = tasks.every((t) => t.status === "cancelled");
  if (allCancelled) return "cancelled";
  const hasSuccess = tasks.some((t) => t.status === "success");
  const hasFailed = tasks.some((t) => t.status === "failed" || t.runStatus === "partial_failed");
  if (hasFailed && hasSuccess) return "partial_failed";
  if (hasFailed) {
    return tasks.some((t) => t.runStatus === "partial_failed") ? "partial_failed" : "failed";
  }
  return "success";
}

async function loadPrimaryTasksForSchedule(
  pool: Pool,
  scheduleId: string,
  timeZone: string,
  filters: { date?: string | null; since?: string | null; until?: string | null; batchKey?: string | null; limit?: number },
): Promise<any[]> {
  const conditions = [
    "t.schedule_id = $1",
    "t.params->>'parentTaskId' is null",
  ];
  const values: any[] = [scheduleId];

  if (filters.batchKey) {
    values.push(filters.batchKey);
    const idx = values.length;
    conditions.push(`(t.params->>'scheduleBatchKey' = $${idx} or t.schedule_run_date = $${idx})`);
  } else if (filters.date) {
    values.push(filters.date, timeZone);
    conditions.push(`(to_timestamp(t.scheduled_at_ms / 1000) at time zone $${values.length})::date = $${values.length - 1}::date`);
  } else {
    if (filters.since) {
      values.push(filters.since, timeZone);
      conditions.push(`(to_timestamp(t.scheduled_at_ms / 1000) at time zone $${values.length})::date >= $${values.length - 1}::date`);
    }
    if (filters.until) {
      values.push(filters.until, timeZone);
      conditions.push(`(to_timestamp(t.scheduled_at_ms / 1000) at time zone $${values.length})::date <= $${values.length - 1}::date`);
    }
  }

  const limitClause = filters.limit && filters.limit > 0 ? `limit ${Math.floor(filters.limit)}` : "";

  const result = await pool.query(
    `select t.id, t.platform_id, p.code as platform_code, p.name as platform_name,
            t.category_id, coalesce(c.name, t.account_type) as account_type,
            t.schedule_id, t.schedule_run_date, t.params, t.priority,
            t.status as task_status, t.scheduled_at_ms, t.attempts, t.run_id, t.last_error,
            r.status as run_status, r.started_ts_ms, r.finished_ts_ms,
            r.total_accounts, r.success_accounts, r.failed_accounts,
            r.content_metric_count, r.error_code, r.error_message,
            r.window_since_ts_ms, r.window_until_ts_ms,
            (
              select count(*)::int
                from social_accounts a
               where a.platform_id = t.platform_id
                 and a.active = true
                 and (
                   (t.category_id is not null and exists (
                     select 1 from account_category_members m
                      where m.account_id = a.id and m.category_id = t.category_id
                   ))
                   or (t.category_id is null and (t.account_type is null or a.account_type = t.account_type))
                 )
            ) as planned_accounts
       from scrape_tasks t
       join platforms p on p.id = t.platform_id
       left join account_categories c on c.id = t.category_id
       left join scrape_runs r on r.id = t.run_id
      where ${conditions.join(" and ")}
      order by t.scheduled_at_ms desc, p.code asc
      ${limitClause}`,
    values,
  );
  return result.rows;
}

/**
 * List batches (grouped by trigger round, e.g. one row per hour) for a schedule.
 * Keeps hourly monitoring clean (at most 24 rows/day) instead of flooding `/tasks`.
 */
export async function listScheduleBatches(
  pool: Pool,
  scheduleId: string,
  options: { date?: string | null; limit?: number } = {},
): Promise<Json | null> {
  const schedule = await fetchScheduleById(pool, scheduleId);
  if (!schedule) return null;

  const timeZone = schedule.timezone || TIME_ZONE;
  const dateFilter = text(options.date) || null;
  if (dateFilter && !isValidDateKey(dateFilter)) {
    throw new Error("date 必须是有效的 YYYY-MM-DD 日期");
  }

  const datesResult = await pool.query(
    `select distinct to_char((to_timestamp(scheduled_at_ms / 1000) at time zone $2)::date, 'YYYY-MM-DD') as day_key
       from scrape_tasks
      where schedule_id = $1
        and params->>'parentTaskId' is null
      order by day_key desc
      limit 90`,
    [scheduleId, timeZone],
  );
  const availableDates = datesResult.rows.map((r: any) => String(r.day_key));

  // Cap primary tasks fetched when listing across all dates (e.g. ~50 batches x 6 platforms)
  const taskLimit = dateFilter ? 500 : Math.min(600, Math.max(60, (options.limit || 48) * 8));
  const primaryRows = await loadPrimaryTasksForSchedule(pool, scheduleId, timeZone, {
    date: dateFilter,
    limit: taskLimit,
  });

  if (!primaryRows.length) {
    return {
      schedule,
      date: dateFilter,
      availableDates,
      batches: [],
    };
  }

  const primaryIds = primaryRows.map((r: any) => r.id);
  const childResult = await pool.query(
    `select t.id, t.params->>'parentTaskId' as parent_task_id, t.status, t.run_id,
            t.created_ts_ms, r.started_ts_ms, r.finished_ts_ms, r.status as run_status
       from scrape_tasks t
       left join scrape_runs r on r.id = t.run_id
      where t.params->>'parentTaskId' = any($1::text[])
      order by coalesce(r.started_ts_ms, t.created_ts_ms) asc`,
    [primaryIds],
  );

  const childrenByParent = new Map<string, any[]>();
  const runIds = new Set<string>();
  for (const row of primaryRows) {
    if (row.run_id) runIds.add(row.run_id);
  }
  for (const child of childResult.rows) {
    const list = childrenByParent.get(child.parent_task_id) || [];
    list.push(child);
    childrenByParent.set(child.parent_task_id, list);
    if (child.run_id) runIds.add(child.run_id);
  }

  const allRunIds = [...runIds];
  const runAccountsByRun = new Map<string, any[]>();
  const contentCountByRunAccount = new Map<string, number>();

  if (allRunIds.length) {
    const [raResult, cmResult] = await Promise.all([
      pool.query(
        `select ra.run_id, ra.account_id, ra.status, ra.started_ts_ms, ra.finished_ts_ms,
                r.started_ts_ms as run_started_ts_ms
           from scrape_run_accounts ra
           join scrape_runs r on r.id = ra.run_id
          where ra.run_id = any($1::text[])
          order by r.started_ts_ms asc nulls first, ra.started_ts_ms asc nulls first`,
        [allRunIds],
      ),
      pool.query(
        `select run_id, account_id, count(*)::int as cnt
           from content_daily_metrics
          where run_id = any($1::text[])
          group by run_id, account_id`,
        [allRunIds],
      ),
    ]);
    for (const row of raResult.rows) {
      const list = runAccountsByRun.get(row.run_id) || [];
      list.push(row);
      runAccountsByRun.set(row.run_id, list);
    }
    for (const row of cmResult.rows) {
      contentCountByRunAccount.set(`${row.run_id}:${row.account_id}`, Number(row.cnt || 0));
    }
  }

  const batchMap = new Map<string, {
    batchKey: string;
    date: string;
    triggerMode: "auto" | "manual";
    triggeredAtMs: number;
    windowSinceMs: number | null;
    windowUntilMs: number | null;
    startedAtMs: number | null;
    finishedAtMs: number | null;
    tasks: Json[];
  }>();

  for (const row of primaryRows) {
    const batchKey = resolveBatchKey(row, timeZone);
    const children = childrenByParent.get(row.id) || [];
    const taskRunIds: string[] = [];
    if (row.run_id) taskRunIds.push(row.run_id);
    for (const child of children) {
      if (child.run_id && !taskRunIds.includes(child.run_id)) taskRunIds.push(child.run_id);
    }

    const latestByAccount = new Map<string, any>();
    const latestSuccessRunByAccount = new Map<string, string>();
    for (const runId of taskRunIds) {
      const entries = runAccountsByRun.get(runId) || [];
      for (const entry of entries) {
        latestByAccount.set(entry.account_id, entry);
        if (entry.status === "success") {
          latestSuccessRunByAccount.set(entry.account_id, runId);
        }
      }
    }

    let successAccounts = 0;
    let failedAccounts = 0;
    let runningAccounts = 0;
    for (const latest of latestByAccount.values()) {
      if (latest.status === "success") successAccounts += 1;
      else if (latest.status === "running") runningAccounts += 1;
      else failedAccounts += 1;
    }

    let contentCount = 0;
    for (const [accountId, runId] of latestSuccessRunByAccount.entries()) {
      contentCount += contentCountByRunAccount.get(`${runId}:${accountId}`) || 0;
    }

    const planned = Number(row.planned_accounts || 0);
    const attempted = latestByAccount.size;
    const totalAccounts = Math.max(planned, attempted, Number(row.total_accounts || 0));
    const pendingAccounts = Math.max(0, totalAccounts - successAccounts - failedAccounts - runningAccounts);

    let effectiveStatus = String(row.task_status || "pending");
    let effectiveRunStatus = (row.run_status as string | null) ?? null;
    const hasRunningChild = children.some((c) => c.status === "running");
    const hasPendingChild = children.some((c) => c.status === "pending");
    if (hasRunningChild) {
      effectiveStatus = "running";
      effectiveRunStatus = "running";
    } else if (hasPendingChild && effectiveStatus !== "running") {
      effectiveStatus = "pending";
    } else if (
      (effectiveStatus === "failed" || effectiveRunStatus === "partial_failed")
      && attempted > 0
      && failedAccounts === 0
      && runningAccounts === 0
      && successAccounts > 0
    ) {
      effectiveStatus = "success";
      effectiveRunStatus = "success";
    }

    const windowSinceMs = row.window_since_ts_ms != null
      ? Number(row.window_since_ts_ms)
      : (Number(row.params?.windowStartTsMs) || null);
    const windowUntilMs = row.window_until_ts_ms != null
      ? Number(row.window_until_ts_ms)
      : (Number(row.params?.windowEndTsMs) || null);

    const startedMs = row.started_ts_ms != null ? Number(row.started_ts_ms) : null;
    let finishedMs = row.finished_ts_ms != null ? Number(row.finished_ts_ms) : null;
    for (const child of children) {
      if (child.finished_ts_ms != null) {
        const cf = Number(child.finished_ts_ms);
        if (finishedMs == null || cf > finishedMs) finishedMs = cf;
      }
    }

    const taskItem: Json = {
      id: row.id,
      platformId: row.platform_id,
      platformCode: row.platform_code,
      platformName: row.platform_name,
      status: effectiveStatus,
      runStatus: effectiveRunStatus,
      totalAccounts,
      successAccounts,
      failedAccounts,
      runningAccounts,
      pendingAccounts,
      contentCount,
      runStartedAt: iso(startedMs),
      runFinishedAt: iso(finishedMs),
      lastError: row.last_error || row.error_message || null,
    };

    const scheduledMs = Number(row.scheduled_at_ms);
    let batch = batchMap.get(batchKey);
    if (!batch) {
      batch = {
        batchKey,
        date: dateKeyInTimeZone(scheduledMs, timeZone),
        triggerMode: row.params?.scheduleTrigger === "manual" ? "manual" : "auto",
        triggeredAtMs: scheduledMs,
        windowSinceMs,
        windowUntilMs,
        startedAtMs: startedMs,
        finishedAtMs: finishedMs,
        tasks: [],
      };
      batchMap.set(batchKey, batch);
    } else {
      if (scheduledMs < batch.triggeredAtMs) batch.triggeredAtMs = scheduledMs;
      if (startedMs != null && (batch.startedAtMs == null || startedMs < batch.startedAtMs)) {
        batch.startedAtMs = startedMs;
      }
      if (finishedMs != null && (batch.finishedAtMs == null || finishedMs > batch.finishedAtMs)) {
        batch.finishedAtMs = finishedMs;
      }
    }
    batch.tasks.push(taskItem);
  }

  const maxBatches = dateFilter ? 100 : (options.limit || 48);
  const batches = [...batchMap.values()]
    .sort((a, b) => b.triggeredAtMs - a.triggeredAtMs)
    .slice(0, maxBatches)
    .map((batch) => {
      batch.tasks.sort((a, b) => String(a.platformCode).localeCompare(String(b.platformCode)));
      const status = resolveBatchStatus(batch.tasks as Array<{ status: string; runStatus: string | null }>);
      const isDone = !["running", "pending", "paused"].includes(status);
      return {
        batchKey: batch.batchKey,
        date: batch.date,
        batchLabel: formatZonedDateTime(batch.triggeredAtMs, timeZone),
        triggerMode: batch.triggerMode,
        triggeredAt: iso(batch.triggeredAtMs),
        windowSince: iso(batch.windowSinceMs),
        windowUntil: iso(batch.windowUntilMs),
        status,
        platformCount: batch.tasks.length,
        completedPlatformCount: batch.tasks.filter((t) => ["success", "failed", "cancelled"].includes(t.status)).length,
        totalAccounts: batch.tasks.reduce((sum, t) => sum + Number(t.totalAccounts || 0), 0),
        successAccounts: batch.tasks.reduce((sum, t) => sum + Number(t.successAccounts || 0), 0),
        failedAccounts: batch.tasks.reduce((sum, t) => sum + Number(t.failedAccounts || 0), 0),
        runningAccounts: batch.tasks.reduce((sum, t) => sum + Number(t.runningAccounts || 0), 0),
        pendingAccounts: batch.tasks.reduce((sum, t) => sum + Number(t.pendingAccounts || 0), 0),
        contentCount: batch.tasks.reduce((sum, t) => sum + Number(t.contentCount || 0), 0),
        startedAt: iso(batch.startedAtMs),
        finishedAt: isDone ? iso(batch.finishedAtMs) : null,
        tasks: batch.tasks,
      };
    });

  return {
    schedule,
    date: dateFilter,
    availableDates,
    batches,
  };
}

/**
 * Export merged schedule data for Excel download:
 * - mode='batch': merge all platforms in one specific batchKey into one workbook.
 * - mode='summary': merge all batches in a date (or date range / all recent rounds)
 *   with batch timestamp column so operators can pivot hourly growth trends.
 */
export async function exportScheduleData(
  pool: Pool,
  scheduleId: string,
  options: {
    mode?: string | null;
    batchKey?: string | null;
    date?: string | null;
    since?: string | null;
    until?: string | null;
  } = {},
): Promise<Json | null> {
  const schedule = await fetchScheduleById(pool, scheduleId);
  if (!schedule) return null;

  const timeZone = schedule.timezone || TIME_ZONE;
  const mode = options.mode === "batch" ? "batch" : "summary";
  const batchKey = text(options.batchKey) || null;
  const dateFilter = text(options.date) || null;
  const sinceFilter = text(options.since) || null;
  const untilFilter = text(options.until) || null;

  if (mode === "batch" && !batchKey) {
    throw new Error("单轮导出需要指定 batchKey");
  }
  if (dateFilter && !isValidDateKey(dateFilter)) throw new Error("date 必须是有效的 YYYY-MM-DD 日期");
  if (sinceFilter && !isValidDateKey(sinceFilter)) throw new Error("since 必须是有效的 YYYY-MM-DD 日期");
  if (untilFilter && !isValidDateKey(untilFilter)) throw new Error("until 必须是有效的 YYYY-MM-DD 日期");
  if (sinceFilter && untilFilter && sinceFilter > untilFilter) {
    throw new Error("since 不能晚于 until");
  }

  const primaryRows = await loadPrimaryTasksForSchedule(pool, scheduleId, timeZone, {
    batchKey: mode === "batch" ? batchKey : null,
    date: mode === "summary" ? dateFilter : null,
    since: mode === "summary" ? sinceFilter : null,
    until: mode === "summary" ? untilFilter : null,
    limit: mode === "batch" ? 100 : 2000,
  });

  const scopeLabel = mode === "batch"
    ? (batchKey || "")
    : dateFilter
      ? dateFilter
      : sinceFilter || untilFilter
        ? `${sinceFilter || "开始"}_${untilFilter || "至今"}`
        : "全部轮次";

  if (!primaryRows.length) {
    return {
      schedule,
      mode,
      scopeLabel,
      batchCount: 0,
      accounts: [],
      contents: [],
    };
  }

  const primaryIds = primaryRows.map((r: any) => r.id);
  const childResult = await pool.query(
    `select t.id, t.params->>'parentTaskId' as parent_task_id, t.run_id,
            t.created_ts_ms, r.started_ts_ms
       from scrape_tasks t
       left join scrape_runs r on r.id = t.run_id
      where t.params->>'parentTaskId' = any($1::text[])
      order by coalesce(r.started_ts_ms, t.created_ts_ms) asc`,
    [primaryIds],
  );

  const childrenByParent = new Map<string, any[]>();
  const runIds = new Set<string>();
  for (const row of primaryRows) {
    if (row.run_id) runIds.add(row.run_id);
  }
  for (const child of childResult.rows) {
    const list = childrenByParent.get(child.parent_task_id) || [];
    list.push(child);
    childrenByParent.set(child.parent_task_id, list);
    if (child.run_id) runIds.add(child.run_id);
  }

  const allRunIds = [...runIds];
  if (!allRunIds.length) {
    const batchKeys = new Set(primaryRows.map((r: any) => resolveBatchKey(r, timeZone)));
    return {
      schedule,
      mode,
      scopeLabel,
      batchCount: batchKeys.size,
      accounts: [],
      contents: [],
    };
  }

  const raResult = await pool.query(
    `select ra.run_id, ra.account_id, ra.status, ra.error_message,
            r.started_ts_ms as run_started_ts_ms,
            a.handle, a.display_name, a.profile_url,
            p.code as platform_code, p.name as platform_name,
            am.followers_count, am.following_count, am.posts_count,
            am.content_count_in_window, am.captured_ts_ms
       from scrape_run_accounts ra
       join scrape_runs r on r.id = ra.run_id
       join social_accounts a on a.id = ra.account_id
       join platforms p on p.id = a.platform_id
       left join account_daily_metrics am
         on am.run_id = ra.run_id and am.account_id = ra.account_id
      where ra.run_id = any($1::text[])
      order by r.started_ts_ms asc nulls first, ra.started_ts_ms asc nulls first`,
    [allRunIds],
  );

  const raByRun = new Map<string, any[]>();
  for (const row of raResult.rows) {
    const list = raByRun.get(row.run_id) || [];
    list.push(row);
    raByRun.set(row.run_id, list);
  }

  // Track batch-level metadata and authoritative (runId, accountId) -> task context
  const batchKeys = new Set<string>();
  const accountsOut: Array<Json & { _batchMs: number }> = [];
  const authoritativeRunAccountMap = new Map<string, {
    batchKey: string;
    batchTime: string;
    batchMs: number;
    triggerMode: "auto" | "manual";
    windowSince: string | null;
    windowUntil: string | null;
    accountType: string;
  }>();
  const authoritativeRunIds = new Set<string>();

  for (const task of primaryRows) {
    const bk = resolveBatchKey(task, timeZone);
    batchKeys.add(bk);
    const scheduledMs = Number(task.scheduled_at_ms);
    const batchTime = formatZonedDateTime(scheduledMs, timeZone);
    const triggerMode: "auto" | "manual" = task.params?.scheduleTrigger === "manual" ? "manual" : "auto";
    const windowSinceMs = task.window_since_ts_ms != null
      ? Number(task.window_since_ts_ms)
      : (Number(task.params?.windowStartTsMs) || null);
    const windowUntilMs = task.window_until_ts_ms != null
      ? Number(task.window_until_ts_ms)
      : (Number(task.params?.windowEndTsMs) || null);
    const windowSince = iso(windowSinceMs);
    const windowUntil = iso(windowUntilMs);
    const accountType = String(task.account_type || schedule.accountType || "");

    const taskRunIds: string[] = [];
    if (task.run_id) taskRunIds.push(task.run_id);
    for (const child of childrenByParent.get(task.id) || []) {
      if (child.run_id && !taskRunIds.includes(child.run_id)) taskRunIds.push(child.run_id);
    }

    const latestByAccount = new Map<string, any>();
    const latestSuccessByAccount = new Map<string, any>();
    for (const runId of taskRunIds) {
      for (const entry of raByRun.get(runId) || []) {
        latestByAccount.set(entry.account_id, entry);
        if (entry.status === "success") {
          latestSuccessByAccount.set(entry.account_id, entry);
        }
      }
    }

    for (const [accountId, latest] of latestByAccount.entries()) {
      const winner = latestSuccessByAccount.get(accountId) || latest;
      if (latestSuccessByAccount.has(accountId)) {
        authoritativeRunIds.add(winner.run_id);
        authoritativeRunAccountMap.set(`${winner.run_id}:${accountId}`, {
          batchKey: bk,
          batchTime,
          batchMs: scheduledMs,
          triggerMode,
          windowSince,
          windowUntil,
          accountType,
        });
      }
      accountsOut.push({
        _batchMs: scheduledMs,
        batchKey: bk,
        batchTime,
        triggerMode,
        windowSince,
        windowUntil,
        platformCode: winner.platform_code,
        platformName: winner.platform_name,
        accountId,
        handle: winner.handle,
        displayName: winner.display_name || null,
        profileUrl: winner.profile_url,
        accountType,
        status: latestSuccessByAccount.has(accountId) ? "success" : latest.status,
        followersCount: winner.followers_count == null ? null : Number(winner.followers_count),
        followingCount: winner.following_count == null ? null : Number(winner.following_count),
        postsCount: winner.posts_count == null ? null : Number(winner.posts_count),
        contentCountInWindow: winner.content_count_in_window == null ? null : Number(winner.content_count_in_window),
        capturedAt: iso(winner.captured_ts_ms),
        errorMessage: latestSuccessByAccount.has(accountId) ? null : (latest.error_message || null),
      });
    }
  }

  const contentsOut: Array<Json & { _batchMs: number; _publishMs: number }> = [];
  if (authoritativeRunIds.size > 0) {
    const cmResult = await pool.query(
      `select m.run_id, m.account_id, m.content_id,
              p.code as platform_code, p.name as platform_name,
              a.handle as account_handle, a.display_name as account_display_name,
              c.content_type, c.title, c.content_summary, c.url, c.publish_ts_ms,
              m.play_count, m.read_count, m.exposure_count,
              m.like_count, m.comment_count, m.share_count, m.collect_count,
              m.captured_ts_ms
         from content_daily_metrics m
         join social_contents c on c.id = m.content_id
         join social_accounts a on a.id = m.account_id
         join platforms p on p.id = m.platform_id
        where m.run_id = any($1::text[])
        order by c.publish_ts_ms desc nulls last`,
      [[...authoritativeRunIds]],
    );
    for (const row of cmResult.rows) {
      const ctx = authoritativeRunAccountMap.get(`${row.run_id}:${row.account_id}`);
      if (!ctx) continue;
      contentsOut.push({
        _batchMs: ctx.batchMs,
        _publishMs: row.publish_ts_ms == null ? 0 : Number(row.publish_ts_ms),
        batchKey: ctx.batchKey,
        batchTime: ctx.batchTime,
        platformCode: row.platform_code,
        platformName: row.platform_name,
        accountHandle: row.account_handle,
        accountDisplayName: row.account_display_name || null,
        contentType: row.content_type || null,
        title: row.title || null,
        summary: row.content_summary || null,
        url: row.url,
        publishTime: iso(row.publish_ts_ms),
        playCount: row.play_count == null ? null : Number(row.play_count),
        readCount: row.read_count == null ? null : Number(row.read_count),
        exposureCount: row.exposure_count == null ? null : Number(row.exposure_count),
        likeCount: row.like_count == null ? null : Number(row.like_count),
        commentCount: row.comment_count == null ? null : Number(row.comment_count),
        shareCount: row.share_count == null ? null : Number(row.share_count),
        collectCount: row.collect_count == null ? null : Number(row.collect_count),
        capturedAt: iso(row.captured_ts_ms),
      });
    }
  }

  accountsOut.sort((a, b) =>
    (b._batchMs - a._batchMs)
    || String(a.platformCode).localeCompare(String(b.platformCode))
    || String(a.handle).localeCompare(String(b.handle)),
  );
  contentsOut.sort((a, b) =>
    (b._batchMs - a._batchMs)
    || String(a.platformCode).localeCompare(String(b.platformCode))
    || (b._publishMs - a._publishMs),
  );

  return {
    schedule,
    mode,
    scopeLabel,
    batchCount: batchKeys.size,
    accounts: accountsOut.map(({ _batchMs: _, ...rest }) => rest),
    contents: contentsOut.map(({ _batchMs: _, _publishMs: __, ...rest }) => rest),
  };
}
