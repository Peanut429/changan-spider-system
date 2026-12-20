import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildDefaultScheduleName,
  formatScheduleScopeLabel,
} from "@changan/db/schedule-calc";
import {
  normalizeScheduleScopeFromRow,
  resolveScheduleTargets,
  triggerScheduleNow,
} from "@changan/db/schedules";

test("formatScheduleScopeLabel 与 buildDefaultScheduleName：覆盖单类型、多类型、微调与指定账号", () => {
  assert.equal(
    formatScheduleScopeLabel({ accountMode: "category", accountTypes: ["总部"] }),
    "总部",
  );
  assert.equal(
    formatScheduleScopeLabel({ accountMode: "category", accountTypes: ["总部", "中东非"] }),
    "总部、中东非",
  );
  assert.equal(
    formatScheduleScopeLabel({ accountMode: "category", accountTypes: ["总部", "中东非", "中南美-月报"] }),
    "总部、中东非 等3类",
  );
  assert.equal(
    formatScheduleScopeLabel({
      accountMode: "category",
      accountTypes: ["总部"],
      extraAccountCount: 2,
      excludedAccountCount: 1,
    }),
    "总部 (+2 / -1)",
  );
  assert.equal(
    formatScheduleScopeLabel({ accountMode: "accounts", accountCount: 5 }),
    "指定 5 个账号",
  );
  assert.equal(
    buildDefaultScheduleName(
      formatScheduleScopeLabel({ accountMode: "accounts", accountCount: 5 }),
      "daily",
      { time: "09:00" },
      "rolling_days",
      { days: 7 },
    ),
    "指定 5 个账号 · 每日 · 近7天",
  );
});

test("normalizeScheduleScopeFromRow：向后兼容仅含 category_id 的旧行", () => {
  const legacy = normalizeScheduleScopeFromRow({
    category_id: "cat-hq",
    platform_mode: "all_active",
    platform_ids: [],
  });
  assert.deepEqual(legacy, {
    accountMode: "category",
    categoryIds: ["cat-hq"],
    platformMode: "all_active",
    platformIds: [],
    accountIds: [],
    excludedAccountIds: [],
  });

  const accountsMode = normalizeScheduleScopeFromRow({
    account_mode: "accounts",
    category_id: null,
    category_ids: ["cat-should-ignore"],
    platform_mode: "selected",
    platform_ids: ["plat-yt"],
    account_ids: ["acc-1", "acc-2", "acc-1"],
    excluded_account_ids: ["acc-1"],
  });
  assert.deepEqual(accountsMode, {
    accountMode: "accounts",
    categoryIds: [],
    platformMode: "all_active",
    platformIds: [],
    accountIds: ["acc-1", "acc-2"],
    excludedAccountIds: [],
  });
});

test("resolveScheduleTargets：多类型去重 + 额外追加 + 排除账号集合运算", async () => {
  const mockClient = {
    async query(sql: string, params?: any[]) {
      if (sql.includes("from social_accounts a") && sql.includes("account_category_members")) {
        // 模拟 cat-hq 与 cat-mea 有重叠账号 acc-shared
        assert.deepEqual(params?.[0], ["cat-hq", "cat-mea"]);
        return {
          rows: [
            { account_id: "acc-yt-1", handle: "changan_global", platform_id: "plat-yt", platform_code: "youtube", platform_name: "YouTube" },
            { account_id: "acc-yt-2", handle: "changan_drop", platform_id: "plat-yt", platform_code: "youtube", platform_name: "YouTube" },
            { account_id: "acc-shared", handle: "deepal_shared", platform_id: "plat-ig", platform_code: "instagram", platform_name: "Instagram" },
          ],
        };
      }
      if (sql.includes("from social_accounts a") && sql.includes("where a.id = any")) {
        return {
          rows: [
            { account_id: "acc-extra-fb", handle: "changan_fb_vip", active: true, platform_id: "plat-fb", platform_code: "facebook", platform_name: "Facebook", platform_enabled: true },
            { account_id: "acc-extra-disabled", handle: "old_account", active: false, platform_id: "plat-fb", platform_code: "facebook", platform_name: "Facebook", platform_enabled: true },
          ],
        };
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    },
  };

  const result = await resolveScheduleTargets(mockClient as any, {
    accountMode: "category",
    categoryIds: ["cat-hq", "cat-mea"],
    platformMode: "all_active",
    platformIds: [],
    accountIds: ["acc-extra-fb", "acc-extra-disabled"],
    excludedAccountIds: ["acc-yt-2"],
  });

  assert.equal(result.isPureSingleCategory, false);
  assert.equal(result.totalActiveAccounts, 3);
  assert.equal(result.inactiveSelectedCount, 1);
  assert.deepEqual(
    result.platforms.map((p) => ({ code: p.code, accountIds: p.accountIds })),
    [
      { code: "facebook", accountIds: ["acc-extra-fb"] },
      { code: "instagram", accountIds: ["acc-shared"] },
      { code: "youtube", accountIds: ["acc-yt-1"] },
    ],
  );
});

test("resolveScheduleTargets：指定账号模式跨类型跨平台分组且自动过滤停用账号", async () => {
  const mockClient = {
    async query(sql: string, params?: any[]) {
      assert.ok(sql.includes("where a.id = any"));
      assert.deepEqual(params?.[0], ["acc-1", "acc-2", "acc-3", "acc-disabled"]);
      return {
        rows: [
          { account_id: "acc-2", handle: "beta_ig", active: true, platform_id: "plat-ig", platform_code: "instagram", platform_name: "Instagram", platform_enabled: true },
          { account_id: "acc-1", handle: "alpha_ig", active: true, platform_id: "plat-ig", platform_code: "instagram", platform_name: "Instagram", platform_enabled: true },
          { account_id: "acc-3", handle: "gamma_yt", active: true, platform_id: "plat-yt", platform_code: "youtube", platform_name: "YouTube", platform_enabled: true },
          { account_id: "acc-disabled", handle: "off_fb", active: false, platform_id: "plat-fb", platform_code: "facebook", platform_name: "Facebook", platform_enabled: true },
        ],
      };
    },
  };

  const result = await resolveScheduleTargets(mockClient as any, {
    accountMode: "accounts",
    categoryIds: [],
    platformMode: "all_active",
    platformIds: [],
    accountIds: ["acc-1", "acc-2", "acc-3", "acc-disabled"],
    excludedAccountIds: [],
  });

  assert.equal(result.isPureSingleCategory, false);
  assert.equal(result.primaryCategoryId, null);
  assert.equal(result.totalActiveAccounts, 3);
  assert.equal(result.inactiveSelectedCount, 1);
  assert.deepEqual(
    result.platforms.map((p) => ({ code: p.code, accountIds: p.accountIds })),
    [
      { code: "instagram", accountIds: ["acc-1", "acc-2"] },
      { code: "youtube", accountIds: ["acc-3"] },
    ],
  );
});

test("triggerScheduleNow：纯单类型不写 params.accountIds，指定账号写 category_id=null 与 params.accountIds", async () => {
  const insertedTasks: Array<{ platformId: string; categoryId: string | null; params: any }> = [];

  const createMockPool = (scheduleRow: any) => ({
    async connect() {
      return {
        async query(sql: string, params?: any[]) {
          if (sql === "begin" || sql === "commit" || sql === "rollback") return { rows: [] };
          if (sql.includes("from task_schedules s")) {
            return { rows: [scheduleRow] };
          }
          if (sql.includes("from social_accounts a") && sql.includes("account_category_members")) {
            return {
              rows: [
                { account_id: "acc-yt-1", handle: "hq_yt", platform_id: "plat-yt", platform_code: "youtube", platform_name: "YouTube" },
              ],
            };
          }
          if (sql.includes("from social_accounts a") && sql.includes("where a.id = any")) {
            return {
              rows: [
                { account_id: "acc-ig-1", handle: "pick_ig", active: true, platform_id: "plat-ig", platform_code: "instagram", platform_name: "Instagram", platform_enabled: true },
                { account_id: "acc-yt-9", handle: "pick_yt", active: true, platform_id: "plat-yt", platform_code: "youtube", platform_name: "YouTube", platform_enabled: true },
              ],
            };
          }
          if (sql.includes("insert into scrape_tasks")) {
            insertedTasks.push({
              platformId: params?.[1],
              categoryId: params?.[2],
              params: JSON.parse(params?.[4]),
            });
            return { rows: [{ id: params?.[0] }] };
          }
          if (sql.includes("update task_schedules")) return { rows: [] };
          throw new Error(`Unexpected SQL: ${sql}`);
        },
        release() {},
      };
    },
  });

  const nowMs = Date.parse("2026-12-20T10:00:00+08:00");

  // 1. 纯单账号类型计划：完全兼容旧行为
  await triggerScheduleNow(
    createMockPool({
      id: "sched-single",
      name: "总部每日",
      enabled: true,
      category_id: "cat-hq",
      category_name: "总部",
      account_mode: "category",
      category_ids: ["cat-hq"],
      account_ids: [],
      excluded_account_ids: [],
      platform_mode: "all_active",
      platform_ids: [],
      task_limit: 0,
      priority: 100,
      timezone: "Asia/Shanghai",
      cadence_type: "daily",
      cadence_config: { time: "09:00" },
      window_mode: "rolling_days",
      window_config: { days: 7 },
    }) as any,
    "sched-single",
    { nowMs },
  );

  assert.equal(insertedTasks.length, 1);
  assert.equal(insertedTasks[0].platformId, "plat-yt");
  assert.equal(insertedTasks[0].categoryId, "cat-hq");
  assert.equal(insertedTasks[0].params.accountIds, undefined);

  // 2. 指定账号计划：按平台拆分，写 category_id = null 与 params.accountIds
  insertedTasks.length = 0;
  await triggerScheduleNow(
    createMockPool({
      id: "sched-custom",
      name: "重点账号监控",
      enabled: true,
      category_id: null,
      category_name: null,
      account_mode: "accounts",
      category_ids: [],
      account_ids: ["acc-ig-1", "acc-yt-9"],
      excluded_account_ids: [],
      target_worker_id: "mac-hourly-01",
      platform_mode: "all_active",
      platform_ids: [],
      task_limit: 0,
      priority: 10,
      timezone: "Asia/Shanghai",
      cadence_type: "hourly",
      cadence_config: { intervalHours: 1, minute: 0 },
      window_mode: "rolling_days",
      window_config: { days: 1, endOffsetDays: 0 },
    }) as any,
    "sched-custom",
    { nowMs },
  );

  assert.equal(insertedTasks.length, 2);
  assert.equal(insertedTasks[0].platformId, "plat-ig");
  assert.equal(insertedTasks[0].categoryId, null);
  assert.deepEqual(insertedTasks[0].params.accountIds, ["acc-ig-1"]);
  assert.equal(insertedTasks[0].params.scopeLabel, "指定 2 个账号");
  assert.equal(insertedTasks[0].params.targetWorkerId, "mac-hourly-01");

  assert.equal(insertedTasks[1].platformId, "plat-yt");
  assert.equal(insertedTasks[1].categoryId, null);
  assert.deepEqual(insertedTasks[1].params.accountIds, ["acc-yt-9"]);
  assert.equal(insertedTasks[1].params.scopeLabel, "指定 2 个账号");
  assert.equal(insertedTasks[1].params.targetWorkerId, "mac-hourly-01");
});
