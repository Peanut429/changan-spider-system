import assert from "node:assert/strict";
import { test } from "node:test";
import {
  computeNextRunAtMs,
  computeScheduleWindow,
  dateKeyInTimeZone,
  normalizeScheduleRule,
  previewScheduleOccurrences,
} from "@changan/db/schedule-calc";

test("场景 1：固定起始日至昨天（2026-01-01 ~ 昨天 23:59:59.999）", () => {
  const win = computeScheduleWindow("2026-12-08", "fixed_start", { startDate: "2026-01-01" }, "Asia/Shanghai");
  assert.ok(win);
  assert.equal(win.windowStart, "2026-01-01");
  assert.equal(win.windowEnd, "2026-12-07");
  assert.equal(win.windowStartTsMs, Date.parse("2026-01-01T00:00:00.000+08:00"));
  assert.equal(win.windowEndTsMs, Date.parse("2026-12-07T23:59:59.999+08:00"));
});

test("固定起始日晚于昨天时返回 null（尚未到有效抓取窗口）", () => {
  const win = computeScheduleWindow("2026-01-01", "fixed_start", { startDate: "2026-01-01" }, "Asia/Shanghai");
  assert.equal(win, null);
});

test("场景 2：每天跑前 90 天（截至昨天共 90 个完整自然日）", () => {
  const win = computeScheduleWindow("2026-12-08", "rolling_days", { days: 90 }, "Asia/Shanghai");
  assert.ok(win);
  assert.equal(win.windowStart, "2026-09-09");
  assert.equal(win.windowEnd, "2026-12-07");
  assert.equal(win.windowStartTsMs, Date.parse("2026-09-09T00:00:00.000+08:00"));
  assert.equal(win.windowEndTsMs, Date.parse("2026-12-07T23:59:59.999+08:00"));
  // Exact 90 days = 90 * 86400s
  assert.equal(win.windowEndTsMs - win.windowStartTsMs + 1, 90 * 24 * 60 * 60 * 1000);
});

test("场景 3：周报近 7 天（周一跑上周一~上周日，周二跑上周二~本周一）", () => {
  const monWin = computeScheduleWindow("2026-12-07", "rolling_days", { days: 7 }, "Asia/Shanghai");
  assert.ok(monWin);
  assert.equal(monWin.windowStart, "2026-11-30"); // 上周一
  assert.equal(monWin.windowEnd, "2026-12-06"); // 上周日

  const tueWin = computeScheduleWindow("2026-12-08", "rolling_days", { days: 7 }, "Asia/Shanghai");
  assert.ok(tueWin);
  assert.equal(tueWin.windowStart, "2026-12-01"); // 上周二
  assert.equal(tueWin.windowEnd, "2026-12-07"); // 本周一
});

test("场景 4：上一自然月（含跨年、平年 2 月、闰年 2 月）", () => {
  const jan = computeScheduleWindow("2026-01-01", "previous_month", {}, "Asia/Shanghai");
  assert.ok(jan);
  assert.equal(jan.windowStart, "2025-12-01");
  assert.equal(jan.windowEnd, "2025-12-31");

  const mar2026 = computeScheduleWindow("2026-03-01", "previous_month", {}, "Asia/Shanghai");
  assert.ok(mar2026);
  assert.equal(mar2026.windowStart, "2026-02-01");
  assert.equal(mar2026.windowEnd, "2026-02-28");

  const mar2024 = computeScheduleWindow("2024-03-01", "previous_month", {}, "Asia/Shanghai");
  assert.ok(mar2024);
  assert.equal(mar2024.windowStart, "2024-02-01");
  assert.equal(mar2024.windowEnd, "2024-02-29");
});

test("computeNextRunAtMs：每天频率在当日已过时间点后顺延到明天，且支持 excludeDate 防重复", () => {
  const rule = {
    timezone: "Asia/Shanghai",
    cadenceType: "daily" as const,
    cadenceConfig: { time: "09:00" },
    windowMode: "fixed_start" as const,
    windowConfig: { startDate: "2026-01-01" },
  };

  // Before 09:00 -> today 09:00
  const before = Date.parse("2026-12-08T08:30:00+08:00");
  assert.equal(computeNextRunAtMs(rule, before), Date.parse("2026-12-08T09:00:00+08:00"));

  // Same day already ran -> skip today even if time is edited to later today
  const editedRule = { ...rule, cadenceConfig: { time: "14:00" } };
  assert.equal(
    computeNextRunAtMs(editedRule, Date.parse("2026-12-08T10:00:00+08:00"), { excludeDate: "2026-12-08" }),
    Date.parse("2026-12-09T14:00:00+08:00"),
  );

  // After 09:00 -> tomorrow 09:00
  const after = Date.parse("2026-12-08T09:00:00+08:00");
  assert.equal(computeNextRunAtMs(rule, after), Date.parse("2026-12-09T09:00:00+08:00"));
});

test("computeNextRunAtMs：每周多选与预览", () => {
  const rule = {
    timezone: "Asia/Shanghai",
    cadenceType: "weekly" as const,
    cadenceConfig: { time: "09:30", weekdays: [1, 2] }, // 周一、周二
    windowMode: "rolling_days" as const,
    windowConfig: { days: 7 },
  };
  // 2026-12-08 is Tuesday 10:00 -> next runs are Mon Dec 14, Tue Dec 15, Mon Dec 21
  const fromMs = Date.parse("2026-12-08T10:00:00+08:00");
  const list = previewScheduleOccurrences(rule, 3, fromMs);
  assert.deepEqual(
    list.map((item) => ({ runDate: item.runDate, start: item.windowStart, end: item.windowEnd })),
    [
      { runDate: "2026-12-14", start: "2026-12-07", end: "2026-12-13" },
      { runDate: "2026-12-15", start: "2026-12-08", end: "2026-12-14" },
      { runDate: "2026-12-21", start: "2026-12-14", end: "2026-12-20" },
    ],
  );
});

test("computeNextRunAtMs：每月 30/31 日在小月自动钳位且不去重失败", () => {
  const rule = {
    timezone: "Asia/Shanghai",
    cadenceType: "monthly" as const,
    cadenceConfig: { time: "09:00", monthDays: [30, 31] },
    windowMode: "previous_month" as const,
    windowConfig: {},
  };

  // From 2026-01-31 10:00 -> Feb 2026 only has 28 days (30 and 31 both clamp to 28, deduplicated)
  const fromMs = Date.parse("2026-01-31T10:00:00+08:00");
  const list = previewScheduleOccurrences(rule, 3, fromMs);
  assert.deepEqual(
    list.map((item) => dateKeyInTimeZone(item.runAtMs, "Asia/Shanghai")),
    ["2026-02-28", "2026-03-30", "2026-03-31"],
  );
});

test("normalizeScheduleRule：非法配置校验", () => {
  assert.throws(
    () => normalizeScheduleRule({
      cadenceType: "weekly",
      cadenceConfig: { time: "09:00", weekdays: [] },
      windowMode: "rolling_days",
      windowConfig: { days: 7 },
    }),
    /至少需要选择一个星期/,
  );
  assert.throws(
    () => normalizeScheduleRule({
      cadenceType: "monthly",
      cadenceConfig: { time: "09:00", monthDays: [] },
      windowMode: "previous_month",
      windowConfig: {},
    }),
    /至少需要选择一个日期/,
  );
  assert.throws(
    () => normalizeScheduleRule({
      cadenceType: "daily",
      cadenceConfig: { time: "25:00" },
      windowMode: "rolling_days",
      windowConfig: { days: 7 },
    }),
    /执行时间/,
  );
  assert.throws(
    () => normalizeScheduleRule({
      cadenceType: "daily",
      cadenceConfig: { time: "09:00" },
      windowMode: "rolling_days",
      windowConfig: { days: 0 },
    }),
    /最近天数/,
  );
  assert.throws(
    () => normalizeScheduleRule({
      cadenceType: "daily",
      cadenceConfig: { time: "09:00" },
      windowMode: "fixed_start",
      windowConfig: { startDate: "2026-02-30" },
    }),
    /固定起始日期/,
  );
});
