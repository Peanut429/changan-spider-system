export const SCHEDULE_DEFAULT_TIME_ZONE = "Asia/Shanghai";

export type ScheduleCadenceType = "daily" | "weekly" | "monthly";
export type ScheduleWindowMode = "fixed_start" | "rolling_days" | "previous_month";
export type SchedulePlatformMode = "all_active" | "selected";

export type ScheduleCadenceConfig = {
  /** HH:mm in schedule timezone (00:00 ~ 23:59). */
  time: string;
  /** 1=Monday .. 7=Sunday, used when cadenceType === 'weekly'. */
  weekdays?: number[];
  /** 1..31, used when cadenceType === 'monthly'. Clamped to month's last day for shorter months. */
  monthDays?: number[];
};

export type ScheduleWindowConfig = {
  /** YYYY-MM-DD, used when windowMode === 'fixed_start'. */
  startDate?: string;
  /** Positive integer (1..3650), used when windowMode === 'rolling_days'. */
  days?: number;
};

export type ScheduleRule = {
  timezone?: string;
  cadenceType: ScheduleCadenceType;
  cadenceConfig: ScheduleCadenceConfig;
  windowMode: ScheduleWindowMode;
  windowConfig: ScheduleWindowConfig;
};

export type NormalizedScheduleRule = {
  timezone: string;
  cadenceType: ScheduleCadenceType;
  cadenceConfig: ScheduleCadenceConfig;
  windowMode: ScheduleWindowMode;
  windowConfig: ScheduleWindowConfig;
};

export type ScheduleWindow = {
  windowStart: string;
  windowEnd: string;
  windowStartTsMs: number;
  windowEndTsMs: number;
};

export type ScheduleOccurrence = {
  runAtMs: number;
  runDate: string;
  windowStart: string | null;
  windowEnd: string | null;
  windowStartTsMs: number | null;
  windowEndTsMs: number | null;
};

const WEEKDAY_LABELS: Record<number, string> = {
  1: "周一",
  2: "周二",
  3: "周三",
  4: "周四",
  5: "周五",
  6: "周六",
  7: "周日",
};

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function pad4(n: number): string {
  return String(n).padStart(4, "0");
}

export function normalizeScheduleTimeZone(value: unknown = SCHEDULE_DEFAULT_TIME_ZONE): string {
  const raw = String(value || SCHEDULE_DEFAULT_TIME_ZONE).trim();
  const normalized =
    /^(shanghai|asia\/shanghai|beijing|china)$/i.test(raw) ? "Asia/Shanghai" :
    /^(utc|z)$/i.test(raw) ? "UTC" :
    raw;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: normalized }).format(new Date());
    return normalized;
  } catch {
    throw new Error(`时区无效：${raw}`);
  }
}

export function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

export function isValidDateKey(dateKey: string): boolean {
  const match = String(dateKey || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12) return false;
  return day >= 1 && day <= daysInMonth(year, month);
}

export function parseDateKeyParts(dateKey: string): { year: number; month: number; day: number } {
  if (!isValidDateKey(dateKey)) {
    throw new Error(`日期格式无效：${dateKey}`);
  }
  const [year, month, day] = dateKey.split("-").map(Number);
  return { year, month, day };
}

export function formatDateKeyParts(year: number, month: number, day: number): string {
  return `${pad4(year)}-${pad2(month)}-${pad2(day)}`;
}

/** Add signed calendar days to a YYYY-MM-DD key using pure UTC arithmetic (DST-free). */
export function addDaysToDateKey(dateKey: string, deltaDays: number): string {
  const { year, month, day } = parseDateKeyParts(dateKey);
  const dt = new Date(Date.UTC(year, month - 1, day + deltaDays));
  return formatDateKeyParts(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate());
}

/** ISO weekday for a YYYY-MM-DD key: 1=Monday .. 7=Sunday. */
export function isoWeekdayOfDateKey(dateKey: string): number {
  const { year, month, day } = parseDateKeyParts(dateKey);
  const dow = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  return dow === 0 ? 7 : dow;
}

function zonedParts(timeMs: number, timeZone: string) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(new Date(timeMs));
  const pick = (type: string) => Number(parts.find((part) => part.type === type)?.value || 0);
  return {
    year: pick("year"),
    month: pick("month"),
    day: pick("day"),
    hour: pick("hour"),
    minute: pick("minute"),
    second: pick("second"),
  };
}

export function zonedDateTimeToMs(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  millisecond: number,
  timeZone = SCHEDULE_DEFAULT_TIME_ZONE,
): number {
  const tz = normalizeScheduleTimeZone(timeZone);
  const wantedAsUtc = Date.UTC(year, month - 1, day, hour, minute, second, millisecond);
  let utc = wantedAsUtc;
  for (let i = 0; i < 3; i++) {
    const parts = zonedParts(utc, tz);
    const actualAsUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second, millisecond);
    const next = wantedAsUtc - (actualAsUtc - utc);
    if (next === utc) break;
    utc = next;
  }
  return utc;
}

export function dateKeyInTimeZone(timeMs: number, timeZone = SCHEDULE_DEFAULT_TIME_ZONE): string {
  const parts = zonedParts(timeMs, normalizeScheduleTimeZone(timeZone));
  return formatDateKeyParts(parts.year, parts.month, parts.day);
}

export function parseTimeOfDay(timeText: string): { hour: number; minute: number; normalized: string } {
  const match = String(timeText || "").trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!match) throw new Error("执行时间必须是 HH:mm 格式（例如 09:00）");
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (!Number.isInteger(hour) || hour < 0 || hour > 23 || !Number.isInteger(minute) || minute < 0 || minute > 59) {
    throw new Error("执行时间超出有效范围（00:00 ~ 23:59）");
  }
  return { hour, minute, normalized: `${pad2(hour)}:${pad2(minute)}` };
}

export function normalizeScheduleRule(input: {
  timezone?: unknown;
  cadenceType: unknown;
  cadenceConfig?: unknown;
  windowMode: unknown;
  windowConfig?: unknown;
}): NormalizedScheduleRule {
  const timezone = normalizeScheduleTimeZone(input.timezone);
  const cadenceType = String(input.cadenceType || "").trim() as ScheduleCadenceType;
  if (!["daily", "weekly", "monthly"].includes(cadenceType)) {
    throw new Error("执行频率只支持每天、每周或每月");
  }

  const rawCadence = (input.cadenceConfig && typeof input.cadenceConfig === "object"
    ? input.cadenceConfig
    : {}) as Record<string, unknown>;
  const { normalized: time } = parseTimeOfDay(String(rawCadence.time ?? "09:00"));
  const cadenceConfig: ScheduleCadenceConfig = { time };

  if (cadenceType === "weekly") {
    const rawWeekdays = Array.isArray(rawCadence.weekdays) ? rawCadence.weekdays : [];
    const weekdays = [...new Set(rawWeekdays.map((v) => Number(v)).filter((n) => Number.isInteger(n) && n >= 1 && n <= 7))]
      .sort((a, b) => a - b);
    if (!weekdays.length) throw new Error("每周执行至少需要选择一个星期");
    cadenceConfig.weekdays = weekdays;
  } else if (cadenceType === "monthly") {
    const rawMonthDays = Array.isArray(rawCadence.monthDays) ? rawCadence.monthDays : [];
    const monthDays = [...new Set(rawMonthDays.map((v) => Number(v)).filter((n) => Number.isInteger(n) && n >= 1 && n <= 31))]
      .sort((a, b) => a - b);
    if (!monthDays.length) throw new Error("每月执行至少需要选择一个日期");
    cadenceConfig.monthDays = monthDays;
  }

  const windowMode = String(input.windowMode || "").trim() as ScheduleWindowMode;
  if (!["fixed_start", "rolling_days", "previous_month"].includes(windowMode)) {
    throw new Error("抓取范围模式无效");
  }

  const rawWindow = (input.windowConfig && typeof input.windowConfig === "object"
    ? input.windowConfig
    : {}) as Record<string, unknown>;
  const windowConfig: ScheduleWindowConfig = {};

  if (windowMode === "fixed_start") {
    const startDate = String(rawWindow.startDate || "").trim();
    if (!isValidDateKey(startDate)) {
      throw new Error("固定起始日期必须是有效的 YYYY-MM-DD");
    }
    windowConfig.startDate = startDate;
  } else if (windowMode === "rolling_days") {
    const days = Number(rawWindow.days);
    if (!Number.isInteger(days) || days < 1 || days > 3650) {
      throw new Error("最近天数必须是 1 ~ 3650 之间的整数");
    }
    windowConfig.days = days;
  }

  return {
    timezone,
    cadenceType,
    cadenceConfig,
    windowMode,
    windowConfig,
  };
}

/**
 * Compute the data scrape window [windowStart 00:00:00.000, windowEnd 23:59:59.999]
 * for a schedule triggered on business day `runDate` (YYYY-MM-DD).
 *
 * Returns null only when `fixed_start` has startDate > yesterday (not yet valid).
 */
export function computeScheduleWindow(
  runDate: string,
  windowMode: ScheduleWindowMode,
  windowConfig: ScheduleWindowConfig,
  timeZone = SCHEDULE_DEFAULT_TIME_ZONE,
): ScheduleWindow | null {
  const tz = normalizeScheduleTimeZone(timeZone);
  let windowStart: string;
  let windowEnd: string;

  if (windowMode === "fixed_start") {
    const startDate = String(windowConfig.startDate || "").trim();
    if (!isValidDateKey(startDate)) throw new Error(`固定起始日期无效：${startDate}`);
    windowStart = startDate;
    windowEnd = addDaysToDateKey(runDate, -1);
    if (windowStart > windowEnd) return null;
  } else if (windowMode === "rolling_days") {
    const days = Number(windowConfig.days);
    if (!Number.isInteger(days) || days < 1) throw new Error(`最近天数无效：${windowConfig.days}`);
    // [D - N, D - 1]: exactly N full calendar days ending at yesterday 23:59:59.999.
    // Example: Tuesday 2026-12-08 with days=7 -> 2026-12-01 (last Tue) ~ 2026-12-07 (Mon).
    windowStart = addDaysToDateKey(runDate, -days);
    windowEnd = addDaysToDateKey(runDate, -1);
  } else if (windowMode === "previous_month") {
    const { year, month } = parseDateKeyParts(runDate);
    const prevYear = month === 1 ? year - 1 : year;
    const prevMonth = month === 1 ? 12 : month - 1;
    const lastDay = daysInMonth(prevYear, prevMonth);
    windowStart = formatDateKeyParts(prevYear, prevMonth, 1);
    windowEnd = formatDateKeyParts(prevYear, prevMonth, lastDay);
  } else {
    throw new Error(`不支持的抓取范围模式：${String(windowMode)}`);
  }

  const startParts = parseDateKeyParts(windowStart);
  const endParts = parseDateKeyParts(windowEnd);
  return {
    windowStart,
    windowEnd,
    windowStartTsMs: zonedDateTimeToMs(startParts.year, startParts.month, startParts.day, 0, 0, 0, 0, tz),
    windowEndTsMs: zonedDateTimeToMs(endParts.year, endParts.month, endParts.day, 23, 59, 59, 999, tz),
  };
}

/** Check whether `dateKey` matches the cadence date rule (ignoring time-of-day). */
export function isCadenceRunDate(
  rule: Pick<ScheduleRule, "cadenceType" | "cadenceConfig">,
  dateKey: string,
): boolean {
  if (rule.cadenceType === "daily") return true;
  if (rule.cadenceType === "weekly") {
    const weekdays = rule.cadenceConfig.weekdays || [];
    return weekdays.includes(isoWeekdayOfDateKey(dateKey));
  }
  if (rule.cadenceType === "monthly") {
    const monthDays = rule.cadenceConfig.monthDays || [];
    const { year, month, day } = parseDateKeyParts(dateKey);
    const maxDay = daysInMonth(year, month);
    return monthDays.some((configured) => Math.min(configured, maxDay) === day);
  }
  return false;
}

/** Return the scheduled trigger timestamp (ms) on a given business day `dateKey`. */
export function triggerMsOnDate(
  dateKey: string,
  timeText: string,
  timeZone = SCHEDULE_DEFAULT_TIME_ZONE,
): number {
  const { year, month, day } = parseDateKeyParts(dateKey);
  const { hour, minute } = parseTimeOfDay(timeText);
  return zonedDateTimeToMs(year, month, day, hour, minute, 0, 0, timeZone);
}

/**
 * Compute the next trigger timestamp (UTC ms) strictly greater than `afterMs`.
 * If `excludeDate` is provided, that business day is skipped (used to prevent
 * re-triggering on the same day after an earlier run or time edit).
 */
export function computeNextRunAtMs(
  rule: ScheduleRule,
  afterMs: number,
  options: { excludeDate?: string | null } = {},
): number {
  const normalized = normalizeScheduleRule(rule);
  const tz = normalized.timezone;
  const { hour, minute } = parseTimeOfDay(normalized.cadenceConfig.time);
  const baseDate = dateKeyInTimeZone(afterMs, tz);
  const excludeDate = options.excludeDate || null;

  if (normalized.cadenceType === "daily") {
    for (let offset = 0; offset <= 3; offset++) {
      const candidate = addDaysToDateKey(baseDate, offset);
      if (excludeDate && candidate === excludeDate) continue;
      const { year, month, day } = parseDateKeyParts(candidate);
      const ms = zonedDateTimeToMs(year, month, day, hour, minute, 0, 0, tz);
      if (ms > afterMs) return ms;
    }
  }

  if (normalized.cadenceType === "weekly") {
    const weekdays = new Set(normalized.cadenceConfig.weekdays || []);
    for (let offset = 0; offset <= 14; offset++) {
      const candidate = addDaysToDateKey(baseDate, offset);
      if (excludeDate && candidate === excludeDate) continue;
      if (!weekdays.has(isoWeekdayOfDateKey(candidate))) continue;
      const { year, month, day } = parseDateKeyParts(candidate);
      const ms = zonedDateTimeToMs(year, month, day, hour, minute, 0, 0, tz);
      if (ms > afterMs) return ms;
    }
  }

  if (normalized.cadenceType === "monthly") {
    const configuredDays = normalized.cadenceConfig.monthDays || [];
    const baseParts = parseDateKeyParts(baseDate);
    for (let monthOffset = 0; monthOffset <= 14; monthOffset++) {
      const totalMonths = baseParts.year * 12 + (baseParts.month - 1) + monthOffset;
      const year = Math.floor(totalMonths / 12);
      const month = (totalMonths % 12) + 1;
      const maxDay = daysInMonth(year, month);
      const effectiveDays = [...new Set(configuredDays.map((d) => Math.min(d, maxDay)))].sort((a, b) => a - b);
      for (const day of effectiveDays) {
        const candidate = formatDateKeyParts(year, month, day);
        if (excludeDate && candidate === excludeDate) continue;
        const ms = zonedDateTimeToMs(year, month, day, hour, minute, 0, 0, tz);
        if (ms > afterMs) return ms;
      }
    }
  }

  throw new Error("无法计算下一次执行时间");
}

/** Preview the next `count` scheduled runs and their computed scrape windows. */
export function previewScheduleOccurrences(
  rule: ScheduleRule,
  count = 3,
  fromMs = Date.now(),
  excludeDate?: string | null,
): ScheduleOccurrence[] {
  const normalized = normalizeScheduleRule(rule);
  const results: ScheduleOccurrence[] = [];
  let cursorMs = fromMs;
  let skipDate: string | null = excludeDate || null;

  for (let i = 0; i < count; i++) {
    const runAtMs = computeNextRunAtMs(normalized, cursorMs, { excludeDate: skipDate });
    const runDate = dateKeyInTimeZone(runAtMs, normalized.timezone);
    const window = computeScheduleWindow(runDate, normalized.windowMode, normalized.windowConfig, normalized.timezone);
    results.push({
      runAtMs,
      runDate,
      windowStart: window?.windowStart ?? null,
      windowEnd: window?.windowEnd ?? null,
      windowStartTsMs: window?.windowStartTsMs ?? null,
      windowEndTsMs: window?.windowEndTsMs ?? null,
    });
    cursorMs = runAtMs;
    skipDate = null;
  }

  return results;
}

export function formatCadenceSummary(
  cadenceType: ScheduleCadenceType,
  cadenceConfig: ScheduleCadenceConfig,
): string {
  const time = cadenceConfig.time || "09:00";
  if (cadenceType === "daily") return `每天 ${time}`;
  if (cadenceType === "weekly") {
    const days = (cadenceConfig.weekdays || []).map((d) => WEEKDAY_LABELS[d] || `周${d}`).join("、");
    return `每周${days ? ` ${days}` : ""} ${time}`;
  }
  const days = (cadenceConfig.monthDays || []).map((d) => `${d}日`).join("、");
  return `每月${days ? ` ${days}` : ""} ${time}`;
}

export function formatWindowSummary(
  windowMode: ScheduleWindowMode,
  windowConfig: ScheduleWindowConfig,
): string {
  if (windowMode === "fixed_start") {
    return `${windowConfig.startDate || "—"} 起至昨天`;
  }
  if (windowMode === "rolling_days") {
    return `最近 ${windowConfig.days ?? "—"} 天（至昨天）`;
  }
  return "上一自然月";
}

export function buildDefaultScheduleName(
  accountType: string,
  cadenceType: ScheduleCadenceType,
  cadenceConfig: ScheduleCadenceConfig,
  windowMode: ScheduleWindowMode,
  windowConfig: ScheduleWindowConfig,
): string {
  const cadenceLabel =
    cadenceType === "daily" ? "每日" :
    cadenceType === "weekly" ? "每周" :
    "每月";
  const windowLabel =
    windowMode === "fixed_start" ? `${windowConfig.startDate || ""}起` :
    windowMode === "rolling_days" ? `近${windowConfig.days ?? ""}天` :
    "上月";
  const prefix = accountType.trim() || "周期任务";
  const suffix = cadenceType === "weekly" && cadenceConfig.weekdays?.length === 1
    ? `${WEEKDAY_LABELS[cadenceConfig.weekdays[0]] || cadenceLabel}`
    : cadenceLabel;
  return `${prefix} · ${suffix} · ${windowLabel}`;
}
