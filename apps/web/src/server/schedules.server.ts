import type { DbHandle } from "@changan/db";
import { prefixedId } from "@changan/shared";

type Pool = DbHandle["pool"];
import {
  SCHEDULE_DEFAULT_TIME_ZONE,
  buildDefaultScheduleName,
  computeNextRunAtMs,
  computeScheduleWindow,
  dateKeyInTimeZone,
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
    lastRunDate: row.last_run_date || null,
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
    ? computeNextRunAtMs(data.rule, now, { excludeDate: current.last_run_date || undefined })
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
    nextRunAtMs = computeNextRunAtMs(rule, now, { excludeDate: row.last_run_date || undefined });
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
