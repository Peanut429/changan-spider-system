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
  formatScheduleScopeLabel,
  isValidDateKey,
  normalizeScheduleRule,
  type ScheduleAccountMode,
  type ScheduleCadenceConfig,
  type ScheduleCadenceType,
  type SchedulePlatformMode,
  type ScheduleWindowConfig,
  type ScheduleWindowMode,
} from "@changan/db/schedule-calc";
import {
  normalizeScheduleScopeFromRow,
  parseStringIdList,
  resolveScheduleTargets,
  triggerScheduleNow,
  type ScheduleAccountScope,
} from "@changan/db/schedules";
import { workerNodeDto, type WorkerNodeDto } from "./workers.server.ts";

const TIME_ZONE = process.env.SCRAPE_TIMEZONE || SCHEDULE_DEFAULT_TIME_ZONE;

type Json = Record<string, any>;

function text(value: unknown): string {
  return String(value ?? "").trim();
}

function iso(ms: unknown): string | null {
  const n = Number(ms);
  return Number.isFinite(n) && n > 0 ? new Date(n).toISOString() : null;
}

type ScheduleAccountRef = {
  id: string;
  platformId: string;
  platformCode: string;
  platformName: string;
  handle: string;
  displayName: string | null;
  active: boolean;
  accountTypes: string[];
};

type ScheduleHydratedMeta = {
  scope: ScheduleAccountScope;
  accountTypes: string[];
  selectedAccounts: ScheduleAccountRef[];
  excludedAccounts: ScheduleAccountRef[];
  platformCount: number;
  accountCount: number;
  inactiveSelectedCount: number;
  platformBreakdown: Array<{ id: string; code: string; name: string; accountCount: number }>;
  targetWorker: WorkerNodeDto | null;
};

const MAX_SELECTED_ACCOUNTS = 2000;

function isScheduleScopeMigrationError(error: any): boolean {
  if (!error) return false;
  if (error.code === "42703") return true; // undefined_column
  if (error.code === "23502" && String(error.column || "") === "category_id") return true; // not_null_violation
  return false;
}

function wrapScheduleMigrationError(error: any): never {
  if (isScheduleScopeMigrationError(error)) {
    throw new Error("数据库尚未升级周期计划字段，请先执行 apps/crawler/db/task-schedules-account-scope-upgrade.sql 与 worker-nodes-upgrade.sql");
  }
  throw error;
}

function scheduleDto(row: any, meta?: ScheduleHydratedMeta): Json {
  const cadenceType = row.cadence_type as ScheduleCadenceType;
  const cadenceConfig = (row.cadence_config || {}) as ScheduleCadenceConfig;
  const windowMode = row.window_mode as ScheduleWindowMode;
  const windowConfig = (row.window_config || {}) as ScheduleWindowConfig;
  const timezone = row.timezone || TIME_ZONE;
  const nextRunAtMs = row.next_run_at_ms == null ? null : Number(row.next_run_at_ms);

  const scope = meta?.scope ?? normalizeScheduleScopeFromRow(row);
  const accountTypes = meta?.accountTypes ?? (row.category_name ? [String(row.category_name)] : []);
  const selectedAccounts = meta?.selectedAccounts ?? [];
  const excludedAccounts = meta?.excludedAccounts ?? [];
  const activePlatformCount = meta?.platformCount ?? 0;
  const activeAccountCount = meta?.accountCount ?? 0;
  const inactiveSelectedCount = meta?.inactiveSelectedCount ?? 0;

  const scopeSummary = formatScheduleScopeLabel({
    accountMode: scope.accountMode,
    accountTypes,
    accountCount: scope.accountMode === "accounts" ? scope.accountIds.length : activeAccountCount,
    extraAccountCount: scope.accountMode === "category" ? scope.accountIds.length : 0,
    excludedAccountCount: scope.excludedAccountIds.length,
  });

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
    accountMode: scope.accountMode,
    categoryId: scope.accountMode === "category" && scope.categoryIds.length === 1
      ? scope.categoryIds[0]
      : (row.category_id || null),
    categoryIds: scope.categoryIds,
    accountType: scope.accountMode === "category" ? (accountTypes[0] || row.category_name || "") : "",
    accountTypes,
    accountIds: scope.accountIds,
    excludedAccountIds: scope.excludedAccountIds,
    selectedAccounts,
    excludedAccounts,
    scopeSummary,
    platformMode: scope.platformMode,
    platformIds: scope.platformIds,
    platformBreakdown: meta?.platformBreakdown ?? [],
    targetWorkerId: text(row.target_worker_id) || null,
    targetWorker: meta?.targetWorker ?? null,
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
    activePlatformCount,
    activeAccountCount,
    inactiveSelectedCount,
    createdAt: iso(row.created_ts_ms),
    updatedAt: iso(row.updated_ts_ms),
  };
}

async function resolveCategories(
  pool: Pool,
  rawTypes: string[],
  options: { requireNonEmpty?: boolean } = {},
): Promise<Array<{ id: string; name: string }>> {
  const names = [...new Set(rawTypes.map((v) => text(v)).filter(Boolean))];
  if (!names.length) {
    if (options.requireNonEmpty) throw new Error("请至少选择一个账号类型");
    return [];
  }
  const existing = await pool.query(
    `select id, code, name
       from account_categories
      where active = true
        and (code = any($1::text[]) or name = any($1::text[]))`,
    [names],
  );
  const byKey = new Map<string, { id: string; name: string }>();
  for (const row of existing.rows as any[]) {
    const entry = { id: row.id, name: row.name };
    byKey.set(row.code, entry);
    byKey.set(row.name, entry);
  }
  const resolved: Array<{ id: string; name: string }> = [];
  const seenIds = new Set<string>();
  const missing: string[] = [];
  for (const name of names) {
    const match = byKey.get(name);
    if (!match) {
      missing.push(name);
      continue;
    }
    if (!seenIds.has(match.id)) {
      seenIds.add(match.id);
      resolved.push(match);
    }
  }
  if (missing.length && options.requireNonEmpty) {
    throw new Error(`账号类型不存在：${missing.join("、")}`);
  }
  return resolved;
}

async function validateAccountIdsExist(pool: Pool, ids: string[], label: string): Promise<string[]> {
  const unique = parseStringIdList(ids);
  if (unique.length > MAX_SELECTED_ACCOUNTS) {
    throw new Error(`${label}最多选择 ${MAX_SELECTED_ACCOUNTS} 个账号`);
  }
  if (!unique.length) return [];
  const res = await pool.query(
    "select id from social_accounts where id = any($1::text[])",
    [unique],
  );
  const found = new Set((res.rows as any[]).map((r) => String(r.id)));
  const missing = unique.filter((id) => !found.has(id));
  if (missing.length) {
    throw new Error(`${label}包含不存在的账号（共 ${missing.length} 个）`);
  }
  return unique;
}

async function validateSchedulePayload(pool: Pool, body: Json) {
  const rawMode = text(body.accountMode || "category");
  if (rawMode !== "category" && rawMode !== "accounts") {
    throw new Error("账号选择模式无效");
  }
  const accountMode = rawMode as ScheduleAccountMode;

  let categories: Array<{ id: string; name: string }> = [];
  let platformMode: SchedulePlatformMode = "all_active";
  let platformIds: string[] = [];
  let accountIds: string[] = [];
  let excludedAccountIds: string[] = [];

  if (accountMode === "category") {
    const rawTypes = Array.isArray(body.accountTypes)
      ? body.accountTypes.map((v: unknown) => text(v)).filter(Boolean)
      : body.accountType
        ? [text(body.accountType)]
        : [];
    categories = await resolveCategories(pool, rawTypes, { requireNonEmpty: true });

    const rawPlatformMode = text(body.platformMode || "all_active") as SchedulePlatformMode;
    if (rawPlatformMode !== "all_active" && rawPlatformMode !== "selected") {
      throw new Error("平台策略无效");
    }
    platformMode = rawPlatformMode;

    if (platformMode === "selected") {
      platformIds = parseStringIdList(body.platformIds);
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

    excludedAccountIds = await validateAccountIdsExist(pool, body.excludedAccountIds, "排除账号");
    const excludedSet = new Set(excludedAccountIds);
    const rawExtra = parseStringIdList(body.accountIds).filter((id) => !excludedSet.has(id));
    accountIds = await validateAccountIdsExist(pool, rawExtra, "追加账号");
  } else {
    accountIds = await validateAccountIdsExist(pool, body.accountIds, "指定账号");
    if (!accountIds.length) {
      throw new Error("指定账号模式下至少选择一个账号");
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

  const scopeLabel = formatScheduleScopeLabel({
    accountMode,
    accountTypes: categories.map((c) => c.name),
    accountCount: accountIds.length,
    extraAccountCount: accountMode === "category" ? accountIds.length : 0,
    excludedAccountCount: excludedAccountIds.length,
  });

  const rawName = text(body.name);
  const name = rawName || buildDefaultScheduleName(
    scopeLabel,
    rule.cadenceType,
    rule.cadenceConfig,
    rule.windowMode,
    rule.windowConfig,
  );
  if (name.length > 120) throw new Error("计划名称不能超过 120 个字符");

  const enabled = body.enabled === undefined ? true : Boolean(body.enabled);
  const primaryCategoryId = accountMode === "category" && categories.length === 1 ? categories[0].id : null;
  const targetWorkerId = text(body.targetWorkerId) || null;
  if (targetWorkerId && targetWorkerId.length > 64) {
    throw new Error("执行节点标识不能超过 64 个字符");
  }

  return {
    name,
    enabled,
    accountMode,
    primaryCategoryId,
    categoryIds: categories.map((c) => c.id),
    accountTypes: categories.map((c) => c.name),
    platformMode,
    platformIds,
    accountIds,
    excludedAccountIds,
    targetWorkerId,
    taskLimit,
    priority,
    rule,
  };
}

async function hydrateSchedules(
  pool: Pool,
  rows: any[],
): Promise<Map<string, ScheduleHydratedMeta>> {
  const map = new Map<string, ScheduleHydratedMeta>();
  if (!rows.length) return map;

  const scopesById = new Map<string, ScheduleAccountScope>();
  const allCategoryIds = new Set<string>();
  const allAccountIds = new Set<string>();
  const allWorkerIds = new Set<string>();

  for (const row of rows) {
    const scope = normalizeScheduleScopeFromRow(row);
    scopesById.set(row.id, scope);
    for (const cid of scope.categoryIds) allCategoryIds.add(cid);
    for (const aid of scope.accountIds) allAccountIds.add(aid);
    for (const aid of scope.excludedAccountIds) allAccountIds.add(aid);
    const wid = text(row.target_worker_id);
    if (wid) allWorkerIds.add(wid);
  }

  const workerById = new Map<string, WorkerNodeDto>();
  if (allWorkerIds.size > 0) {
    try {
      const now = Date.now();
      const workerRes = await pool.query(
        "select * from worker_nodes where id = any($1::text[])",
        [[...allWorkerIds]],
      );
      for (const r of workerRes.rows as any[]) {
        workerById.set(String(r.id), workerNodeDto(r, now));
      }
    } catch (error: any) {
      if (error?.code !== "42P01") throw error;
    }
  }

  const categoryNameById = new Map<string, string>();
  const categoryAccounts = new Map<string, Array<{ accountId: string; platformId: string; platformCode: string; platformName: string }>>();
  if (allCategoryIds.size > 0) {
    const catIdList = [...allCategoryIds];
    const [catRes, memRes] = await Promise.all([
      pool.query(
        "select id, name from account_categories where id = any($1::text[])",
        [catIdList],
      ),
      pool.query(
        `select m.category_id, a.id as account_id, p.id as platform_id, p.code as platform_code, p.name as platform_name
           from account_category_members m
           join social_accounts a on a.id = m.account_id and a.active = true
           join platforms p on p.id = a.platform_id and p.enabled = true
          where m.category_id = any($1::text[])`,
        [catIdList],
      ),
    ]);
    for (const r of catRes.rows as any[]) {
      categoryNameById.set(r.id, r.name);
    }
    for (const r of memRes.rows as any[]) {
      const list = categoryAccounts.get(r.category_id) || [];
      list.push({
        accountId: r.account_id,
        platformId: r.platform_id,
        platformCode: r.platform_code,
        platformName: r.platform_name,
      });
      categoryAccounts.set(r.category_id, list);
    }
  }

  type AccountRefRow = ScheduleAccountRef & { platformEnabled: boolean };
  const accountById = new Map<string, AccountRefRow>();
  if (allAccountIds.size > 0) {
    const accRes = await pool.query(
      `select a.id, a.platform_id, p.code as platform_code, p.name as platform_name, p.enabled as platform_enabled,
              a.handle, a.display_name, a.active, a.account_type,
              coalesce((
                select array_agg(c.name order by case when c.name = '总部' then 0 else 1 end, c.name)
                  from account_category_members m
                  join account_categories c on c.id = m.category_id
                 where m.account_id = a.id and c.active
              ), array[]::text[]) as account_types
         from social_accounts a
         join platforms p on p.id = a.platform_id
        where a.id = any($1::text[])`,
      [[...allAccountIds]],
    );
    for (const r of accRes.rows as any[]) {
      const types: string[] = Array.isArray(r.account_types) ? r.account_types : [];
      accountById.set(r.id, {
        id: r.id,
        platformId: r.platform_id,
        platformCode: r.platform_code,
        platformName: r.platform_name,
        platformEnabled: Boolean(r.platform_enabled),
        handle: r.handle,
        displayName: r.display_name || null,
        active: Boolean(r.active),
        accountTypes: types.length ? types : r.account_type ? [r.account_type] : [],
      });
    }
  }

  for (const row of rows) {
    const scope = scopesById.get(row.id)!;
    const accountTypes = scope.accountMode === "category"
      ? scope.categoryIds.map((id) => categoryNameById.get(id) || (id === row.category_id ? row.category_name : null) || id)
      : [];
    const selectedAccounts = scope.accountIds
      .map((id) => accountById.get(id))
      .filter((item): item is AccountRefRow => Boolean(item))
      .map(({ platformEnabled: _, ...ref }) => ref);
    const excludedAccounts = scope.excludedAccountIds
      .map((id) => accountById.get(id))
      .filter((item): item is AccountRefRow => Boolean(item))
      .map(({ platformEnabled: _, ...ref }) => ref);

    const excludedSet = new Set(scope.excludedAccountIds);
    const activeByAccount = new Map<string, { platformId: string; platformCode: string; platformName: string }>();
    let inactiveSelectedCount = 0;

    if (scope.accountMode === "accounts") {
      let activeSelected = 0;
      for (const id of scope.accountIds) {
        const ref = accountById.get(id);
        if (ref && ref.active && ref.platformEnabled) {
          activeSelected += 1;
          activeByAccount.set(ref.id, {
            platformId: ref.platformId,
            platformCode: ref.platformCode,
            platformName: ref.platformName,
          });
        }
      }
      inactiveSelectedCount = Math.max(0, scope.accountIds.length - activeSelected);
    } else {
      const allowedPlatforms = scope.platformMode === "selected" ? new Set(scope.platformIds) : null;
      for (const cid of scope.categoryIds) {
        for (const item of categoryAccounts.get(cid) || []) {
          if (excludedSet.has(item.accountId)) continue;
          if (allowedPlatforms && !allowedPlatforms.has(item.platformId)) continue;
          activeByAccount.set(item.accountId, {
            platformId: item.platformId,
            platformCode: item.platformCode,
            platformName: item.platformName,
          });
        }
      }
      let activeExtra = 0;
      for (const id of scope.accountIds) {
        const ref = accountById.get(id);
        if (ref && ref.active && ref.platformEnabled) {
          activeExtra += 1;
          if (!excludedSet.has(ref.id)) {
            activeByAccount.set(ref.id, {
              platformId: ref.platformId,
              platformCode: ref.platformCode,
              platformName: ref.platformName,
            });
          }
        }
      }
      inactiveSelectedCount = Math.max(0, scope.accountIds.length - activeExtra);
    }

    const byPlatform = new Map<string, { id: string; code: string; name: string; accountCount: number }>();
    for (const entry of activeByAccount.values()) {
      const existing = byPlatform.get(entry.platformId);
      if (existing) {
        existing.accountCount += 1;
      } else {
        byPlatform.set(entry.platformId, {
          id: entry.platformId,
          code: entry.platformCode,
          name: entry.platformName,
          accountCount: 1,
        });
      }
    }
    const platformBreakdown = [...byPlatform.values()].sort((a, b) => a.code.localeCompare(b.code));

    const targetWorkerId = text(row.target_worker_id) || null;
    map.set(row.id, {
      scope,
      accountTypes,
      selectedAccounts,
      excludedAccounts,
      platformCount: platformBreakdown.length,
      accountCount: activeByAccount.size,
      inactiveSelectedCount,
      platformBreakdown,
      targetWorker: targetWorkerId ? (workerById.get(targetWorkerId) ?? null) : null,
    });
  }

  return map;
}

export async function previewScheduleScope(pool: Pool, body: Json): Promise<Json> {
  const accountMode: ScheduleAccountMode = body.accountMode === "accounts" ? "accounts" : "category";
  const platformMode: SchedulePlatformMode = accountMode === "category" && body.platformMode === "selected"
    ? "selected"
    : "all_active";
  const rawTypes = Array.isArray(body.accountTypes)
    ? body.accountTypes.map((v: unknown) => text(v)).filter(Boolean)
    : body.accountType
      ? [text(body.accountType)]
      : [];
  const categories = accountMode === "category"
    ? await resolveCategories(pool, rawTypes, { requireNonEmpty: false })
    : [];
  const categoryIds = categories.map((c) => c.id);
  const platformIds = platformMode === "selected" ? parseStringIdList(body.platformIds) : [];
  const excludedAccountIds = accountMode === "category" ? parseStringIdList(body.excludedAccountIds) : [];
  const excludedSet = new Set(excludedAccountIds);
  const accountIds = parseStringIdList(body.accountIds).filter((id) => !excludedSet.has(id));

  const scope: ScheduleAccountScope = {
    accountMode,
    categoryIds,
    platformMode,
    platformIds,
    accountIds,
    excludedAccountIds,
  };

  const targets = await resolveScheduleTargets(pool, scope);

  const categoryPlatformCounts: Record<string, number> = {};
  if (accountMode === "category" && categoryIds.length) {
    const allPlatformTargets = platformMode === "all_active"
      ? targets
      : await resolveScheduleTargets(pool, {
          ...scope,
          platformMode: "all_active",
          platformIds: [],
          accountIds: [],
        });
    for (const p of allPlatformTargets.platforms) {
      categoryPlatformCounts[p.id] = p.accountIds.length;
    }
  }

  return {
    activePlatformCount: targets.platforms.length,
    activeAccountCount: targets.totalActiveAccounts,
    inactiveSelectedCount: targets.inactiveSelectedCount,
    platforms: targets.platforms.map((p) => ({
      id: p.id,
      code: p.code,
      name: p.name,
      accountCount: p.accountIds.length,
    })),
    categoryPlatformCounts,
  };
}

const SCHEDULE_SELECT = `
  select s.*, c.name as category_name
    from task_schedules s
    left join account_categories c on c.id = s.category_id
`;

async function fetchScheduleById(pool: Pool, id: string): Promise<Json | null> {
  const result = await pool.query(`${SCHEDULE_SELECT} where s.id = $1`, [id]);
  if (!result.rows.length) return null;
  const metaMap = await hydrateSchedules(pool, result.rows);
  return scheduleDto(result.rows[0], metaMap.get(id));
}

export async function listSchedules(pool: Pool): Promise<{ schedules: Json[]; migrationRequired?: boolean }> {
  try {
    const result = await pool.query(
      `${SCHEDULE_SELECT}
       order by s.enabled desc, s.next_run_at_ms asc nulls last, s.created_ts_ms desc`,
    );
    const metaMap = await hydrateSchedules(pool, result.rows);
    return {
      schedules: result.rows.map((row: any) => scheduleDto(row, metaMap.get(row.id))),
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

  try {
    await pool.query(
      `insert into task_schedules(
         id, name, enabled, category_id, account_mode, category_ids, account_ids, excluded_account_ids,
         target_worker_id, platform_mode, platform_ids,
         task_limit, priority, timezone, cadence_type, cadence_config,
         window_mode, window_config, next_run_at_ms, last_triggered_at_ms,
         last_run_date, last_task_count, last_error, created_ts_ms, updated_ts_ms
       ) values (
         $1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8::jsonb,
         $9, $10, $11::jsonb,
         $12, $13, $14, $15, $16::jsonb,
         $17, $18::jsonb, $19, null,
         null, 0, null, $20, $20
       )`,
      [
        id,
        data.name,
        data.enabled,
        data.primaryCategoryId,
        data.accountMode,
        JSON.stringify(data.categoryIds),
        JSON.stringify(data.accountIds),
        JSON.stringify(data.excludedAccountIds),
        data.targetWorkerId,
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
  } catch (error) {
    wrapScheduleMigrationError(error);
  }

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

  try {
    await pool.query(
      `update task_schedules
          set name = $2,
              enabled = $3,
              category_id = $4,
              account_mode = $5,
              category_ids = $6::jsonb,
              account_ids = $7::jsonb,
              excluded_account_ids = $8::jsonb,
              target_worker_id = $9,
              platform_mode = $10,
              platform_ids = $11::jsonb,
              task_limit = $12,
              priority = $13,
              timezone = $14,
              cadence_type = $15,
              cadence_config = $16::jsonb,
              window_mode = $17,
              window_config = $18::jsonb,
              next_run_at_ms = $19,
              last_error = null,
              updated_ts_ms = $20
        where id = $1`,
      [
        id,
        data.name,
        data.enabled,
        data.primaryCategoryId,
        data.accountMode,
        JSON.stringify(data.categoryIds),
        JSON.stringify(data.accountIds),
        JSON.stringify(data.excludedAccountIds),
        data.targetWorkerId,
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
  } catch (error) {
    wrapScheduleMigrationError(error);
  }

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
                 and (
                   coalesce(jsonb_typeof(t.params->'accountIds'), '') <> 'array'
                   or a.id in (select jsonb_array_elements_text(t.params->'accountIds'))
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
            a.handle, a.display_name, a.profile_url, a.account_type as account_legacy_type,
            coalesce((
              select array_agg(c.name order by case when c.name = '总部' then 0 else 1 end, c.name)
                from account_category_members m
                join account_categories c on c.id = m.category_id
               where m.account_id = a.id and c.active
            ), array[]::text[]) as account_types,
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
    const fallbackAccountType = String(task.account_type || schedule.accountType || "");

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
      const winnerTypes = Array.isArray(winner.account_types) && winner.account_types.length
        ? winner.account_types.join("、")
        : String(winner.account_legacy_type || "");
      const accountType = fallbackAccountType || winnerTypes || String(schedule.scopeSummary || "");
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
