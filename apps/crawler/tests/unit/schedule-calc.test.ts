import assert from "node:assert/strict";
import { test } from "node:test";
import {
  computeLatestDueHourlySlot,
  computeNextRunAtMs,
  computeScheduleWindow,
  dateKeyInTimeZone,
  extractDateFromSlotKey,
  formatCadenceSummary,
  formatWindowSummary,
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
  assert.throws(
    () => normalizeScheduleRule({
      cadenceType: "daily",
      cadenceConfig: { time: "09:00" },
      windowMode: "fixed_start",
      windowConfig: { startDate: "2026-01-01", endOffsetDays: 1 },
    }),
    /不能晚于触发当天/,
  );
  assert.throws(
    () => normalizeScheduleRule({
      cadenceType: "daily",
      cadenceConfig: { time: "09:00" },
      windowMode: "rolling_days",
      windowConfig: { days: 7, endOffsetDays: -3651 },
    }),
    /不能早于触发前 3650 天/,
  );
  assert.throws(
    () => normalizeScheduleRule({
      cadenceType: "daily",
      cadenceConfig: { time: "09:00" },
      windowMode: "rolling_days",
      windowConfig: { days: 7, endOffsetDays: -1.5 },
    }),
    /截止日期偏移/,
  );
});

test("截止时间支持当天（至运行时间为止）与前 N 天", () => {
  const runAtMs = Date.parse("2026-12-08T14:35:20.000+08:00");

  // fixed_start + 当天：起始日等于当天时也有效，截止到实际运行时间
  const fixedToday = computeScheduleWindow(
    "2026-12-08",
    "fixed_start",
    { startDate: "2026-12-08", endOffsetDays: 0 },
    "Asia/Shanghai",
    { runAtMs },
  );
  assert.ok(fixedToday);
  assert.equal(fixedToday.windowStart, "2026-12-08");
  assert.equal(fixedToday.windowEnd, "2026-12-08");
  assert.equal(fixedToday.windowStartTsMs, Date.parse("2026-12-08T00:00:00.000+08:00"));
  assert.equal(fixedToday.windowEndTsMs, runAtMs);
  assert.equal(fixedToday.endsAtRunTime, true);

  // fixed_start + 前 3 天
  const fixedMinus3 = computeScheduleWindow(
    "2026-12-08",
    "fixed_start",
    { startDate: "2026-01-01", endOffsetDays: -3 },
    "Asia/Shanghai",
  );
  assert.ok(fixedMinus3);
  assert.equal(fixedMinus3.windowStart, "2026-01-01");
  assert.equal(fixedMinus3.windowEnd, "2026-12-05");
  assert.equal(fixedMinus3.windowEndTsMs, Date.parse("2026-12-05T23:59:59.999+08:00"));
  assert.equal(fixedMinus3.endsAtRunTime, false);

  // rolling_days + 当天：近 7 天含当天 [D-6, D]，截止到运行时间
  const rollingToday = computeScheduleWindow(
    "2026-12-08",
    "rolling_days",
    { days: 7, endOffsetDays: 0 },
    "Asia/Shanghai",
    { runAtMs },
  );
  assert.ok(rollingToday);
  assert.equal(rollingToday.windowStart, "2026-12-02");
  assert.equal(rollingToday.windowEnd, "2026-12-08");
  assert.equal(rollingToday.windowEndTsMs, runAtMs);
  assert.equal(rollingToday.endsAtRunTime, true);

  // rolling_days + days=1 + 当天：仅抓取当天 00:00 至运行时间
  const rollingOnlyToday = computeScheduleWindow(
    "2026-12-08",
    "rolling_days",
    { days: 1, endOffsetDays: 0 },
    "Asia/Shanghai",
    { runAtMs },
  );
  assert.ok(rollingOnlyToday);
  assert.equal(rollingOnlyToday.windowStart, "2026-12-08");
  assert.equal(rollingOnlyToday.windowEnd, "2026-12-08");
  assert.equal(rollingOnlyToday.windowEndTsMs, runAtMs);

  // rolling_days + 前 2 天：近 7 天 [D-8, D-2]，完整 7 个自然日
  const rollingMinus2 = computeScheduleWindow(
    "2026-12-08",
    "rolling_days",
    { days: 7, endOffsetDays: -2 },
    "Asia/Shanghai",
  );
  assert.ok(rollingMinus2);
  assert.equal(rollingMinus2.windowStart, "2026-11-30");
  assert.equal(rollingMinus2.windowEnd, "2026-12-06");
  assert.equal(rollingMinus2.windowEndTsMs - rollingMinus2.windowStartTsMs + 1, 7 * 24 * 60 * 60 * 1000);
  assert.equal(rollingMinus2.endsAtRunTime, false);
});

test("previewScheduleOccurrences 与 formatWindowSummary：支持当天运行时间与前 N 天", () => {
  const fromMs = Date.parse("2026-12-08T10:00:00+08:00");
  const list = previewScheduleOccurrences(
    {
      timezone: "Asia/Shanghai",
      cadenceType: "daily",
      cadenceConfig: { time: "18:30" },
      windowMode: "rolling_days",
      windowConfig: { days: 7, endOffsetDays: 0 },
    },
    2,
    fromMs,
  );
  assert.equal(list[0].runDate, "2026-12-08");
  assert.equal(list[0].windowStart, "2026-12-02");
  assert.equal(list[0].windowEnd, "2026-12-08");
  assert.equal(list[0].windowEndTsMs, Date.parse("2026-12-08T18:30:00.000+08:00"));
  assert.equal(list[0].endsAtRunTime, true);

  assert.equal(formatWindowSummary("fixed_start", { startDate: "2026-01-01", endOffsetDays: 0 }), "2026-01-01 起至当天运行时间");
  assert.equal(formatWindowSummary("fixed_start", { startDate: "2026-01-01" }), "2026-01-01 起至昨天");
  assert.equal(formatWindowSummary("fixed_start", { startDate: "2026-01-01", endOffsetDays: -3 }), "2026-01-01 起至前 3 天");
  assert.equal(formatWindowSummary("rolling_days", { days: 7, endOffsetDays: 0 }), "最近 7 天（至当天运行时间）");
  assert.equal(formatWindowSummary("rolling_days", { days: 7, endOffsetDays: -2 }), "最近 7 天（至前 2 天）");
});

test("hourly 频率：每小时整点、跨午夜、excludeSlot 与固定起始日至运行时间预览", () => {
  const rule = {
    timezone: "Asia/Shanghai",
    cadenceType: "hourly" as const,
    cadenceConfig: { intervalHours: 1, minute: 0 },
    windowMode: "fixed_start" as const,
    windowConfig: { startDate: "2026-12-12", endOffsetDays: 0 },
  };

  // 2026-12-15 22:15 -> 下 3 次为 23:00、次日 00:00、次日 01:00
  const fromMs = Date.parse("2026-12-15T22:15:00+08:00");
  const list = previewScheduleOccurrences(rule, 3, fromMs);
  assert.deepEqual(
    list.map((item) => ({
      slotKey: item.slotKey,
      runDate: item.runDate,
      windowStart: item.windowStart,
      windowEnd: item.windowEnd,
      windowEndTsMs: item.windowEndTsMs,
      endsAtRunTime: item.endsAtRunTime,
    })),
    [
      {
        slotKey: "2026-12-15T23:00",
        runDate: "2026-12-15",
        windowStart: "2026-12-12",
        windowEnd: "2026-12-15",
        windowEndTsMs: Date.parse("2026-12-15T23:00:00.000+08:00"),
        endsAtRunTime: true,
      },
      {
        slotKey: "2026-12-16T00:00",
        runDate: "2026-12-16",
        windowStart: "2026-12-12",
        windowEnd: "2026-12-16",
        windowEndTsMs: Date.parse("2026-12-16T00:00:00.000+08:00"),
        endsAtRunTime: true,
      },
      {
        slotKey: "2026-12-16T01:00",
        runDate: "2026-12-16",
        windowStart: "2026-12-12",
        windowEnd: "2026-12-16",
        windowEndTsMs: Date.parse("2026-12-16T01:00:00.000+08:00"),
        endsAtRunTime: true,
      },
    ],
  );

  // excludeSlot 只跳过对应小时槽位，不跳过当天其余小时
  assert.equal(
    computeNextRunAtMs(rule, Date.parse("2026-12-15T21:59:00+08:00"), { excludeSlot: "2026-12-15T22:00" }),
    Date.parse("2026-12-15T23:00:00+08:00"),
  );
  // 传入纯日期 YYYY-MM-DD 的 excludeDate 时不影响 hourly 后续小时
  assert.equal(
    computeNextRunAtMs(rule, Date.parse("2026-12-15T21:59:00+08:00"), { excludeDate: "2026-12-15" }),
    Date.parse("2026-12-15T22:00:00+08:00"),
  );

  // 每 2 小时 :15 -> 00:15, 02:15, ..., 22:15
  const every2h = {
    ...rule,
    cadenceConfig: { intervalHours: 2, minute: 15 },
  };
  assert.equal(
    computeNextRunAtMs(every2h, Date.parse("2026-12-15T21:00:00+08:00")),
    Date.parse("2026-12-15T22:15:00+08:00"),
  );
  assert.equal(
    computeNextRunAtMs(every2h, Date.parse("2026-12-15T22:15:00+08:00")),
    Date.parse("2026-12-16T00:15:00+08:00"),
  );

  // computeLatestDueHourlySlot：停机恢复或轻微延迟只取当前最近槽位
  const latest = computeLatestDueHourlySlot(every2h, Date.parse("2026-12-15T23:50:00+08:00"));
  assert.equal(latest.slotKey, "2026-12-15T22:15");
  assert.equal(latest.runDate, "2026-12-15");

  const earlyMorning = computeLatestDueHourlySlot(every2h, Date.parse("2026-12-16T00:10:00+08:00"));
  assert.equal(earlyMorning.slotKey, "2026-12-15T22:15");

  assert.equal(formatCadenceSummary("hourly", { intervalHours: 1, minute: 0 }), "每小时整点");
  assert.equal(formatCadenceSummary("hourly", { intervalHours: 1, minute: 30 }), "每小时 :30");
  assert.equal(formatCadenceSummary("hourly", { intervalHours: 2, minute: 0 }), "每 2 小时整点");
  assert.equal(extractDateFromSlotKey("2026-12-15T22:00"), "2026-12-15");
  assert.equal(extractDateFromSlotKey("2026-12-15"), "2026-12-15");

  assert.throws(
    () => normalizeScheduleRule({
      cadenceType: "hourly",
      cadenceConfig: { intervalHours: 0, minute: 0 },
      windowMode: "fixed_start",
      windowConfig: { startDate: "2026-12-12", endOffsetDays: 0 },
    }),
    /小时频率间隔/,
  );
  assert.throws(
    () => normalizeScheduleRule({
      cadenceType: "hourly",
      cadenceConfig: { intervalHours: 1, minute: 60 },
      windowMode: "fixed_start",
      windowConfig: { startDate: "2026-12-12", endOffsetDays: 0 },
    }),
    /触发分钟/,
  );
});
