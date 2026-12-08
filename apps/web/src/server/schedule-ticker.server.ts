import type { DbHandle } from "@changan/db";
import { materializeDueSchedules } from "@changan/db/schedules";

type Pool = DbHandle["pool"];

const TICK_INTERVAL_MS = Math.max(10_000, Number(process.env.SCHEDULE_TICK_MS || 30_000));
const MIN_ON_DEMAND_GAP_MS = 5_000;

let started = false;
let ticking = false;
let lastTickAt = 0;
let missingTableWarned = false;

export async function runScheduleTick(pool: Pool, force = false): Promise<void> {
  if (ticking) return;
  const now = Date.now();
  if (!force && now - lastTickAt < MIN_ON_DEMAND_GAP_MS) return;

  ticking = true;
  lastTickAt = now;
  try {
    const batch = await materializeDueSchedules(pool, { nowMs: now });
    if (batch.tableMissing) {
      if (!missingTableWarned) {
        missingTableWarned = true;
        console.warn("[schedules] 未找到 task_schedules 表，已跳过周期计划扫描（请执行 task-schedules-upgrade.sql）");
      }
      return;
    }
    for (const item of batch.results) {
      if (item.createdTaskIds.length > 0) {
        console.log(`[schedules] 周期计划「${item.scheduleName}」触发（${item.runDate}），生成 ${item.createdTaskIds.length} 个任务`);
      } else if (item.skippedReason) {
        console.warn(`[schedules] 周期计划「${item.scheduleName}」跳过：${item.skippedReason}`);
      }
    }
  } catch (error: any) {
    console.error(`[schedules] 周期计划扫描异常：${error?.message || String(error)}`);
  } finally {
    ticking = false;
  }
}

export function ensureScheduleTicker(pool: Pool): void {
  if (started) return;
  started = true;
  void runScheduleTick(pool, true);
  const timer = setInterval(() => {
    void runScheduleTick(pool, true);
  }, TICK_INTERVAL_MS);
  if (typeof timer.unref === "function") {
    timer.unref();
  }
}
