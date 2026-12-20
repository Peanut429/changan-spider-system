import { arch, hostname, platform as osPlatform } from "node:os";
import { loadEnvFile, requiredEnv } from "../config/env.ts";
import { numberArg, parseArgs } from "../config/args.ts";
import { getPlatformDefinition } from "../config/platforms.ts";
import { materializeDueSchedules } from "@changan/db/schedules";
import { openDatabase } from "../db/factory.ts";
import { loadPlatformAccounts } from "../core/accounts.ts";
import { consoleLogger } from "../core/logger.ts";
import { dayKeyInTimeZone, endOfDayInTimeZone, scrapeWindowStartTsMs } from "../core/db-time.ts";
import { runPlatform } from "../platforms/runner.ts";
import type { BrowserOptions } from "../platforms/types.ts";
import { claimNextTask, describeWorkerQueue, parseWorkerQueue } from "../db/repositories/tasks.ts";
import { markWorkerOffline, normalizeWorkerNodeId, upsertWorkerHeartbeat } from "../db/repositories/workers.ts";
import {
  createScrapeRun,
  ensurePlatform,
  finalizeRunFromAccounts,
  setScrapeRunCommand,
  writeRunLog,
} from "../db/repositories/runs.ts";

const TIME_ZONE = process.env.SCRAPE_TIMEZONE || "Asia/Shanghai";

function taskWindow(params: Record<string, any>): { start: number; end: number } {
  const start = Number(params.windowStartTsMs);
  const end = Number(params.windowEndTsMs);
  if (Number.isFinite(start) && start > 0 && Number.isFinite(end) && end > 0) {
    return { start, end };
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(String(params.since || "")) && /^\d{4}-\d{2}-\d{2}$/.test(String(params.until || ""))) {
    return {
      start: scrapeWindowStartTsMs(params.since, TIME_ZONE),
      end: endOfDayInTimeZone(Number(String(params.until).replace(/-/g, "")), TIME_ZONE),
    };
  }
  throw new Error("任务缺少有效的抓取时间范围");
}

async function markTask(
  handle: ReturnType<typeof openDatabase>,
  taskId: string,
  status: "running" | "success" | "failed",
  runId: string | null,
  error: string | null,
): Promise<void> {
  await handle.pool.query(
    `update scrape_tasks
        set status = $2,
            run_id = $3,
            last_error = $4,
            lease_owner = null,
            lease_until_ms = null,
            updated_ts_ms = $5
      where id = $1`,
    [taskId, status, runId, error, Date.now()],
  );
}

async function runTask(handle: ReturnType<typeof openDatabase>, task: Awaited<ReturnType<typeof claimNextTask>>): Promise<void> {
  if (!task) return;
  const accountType = String(task.accountType || "").trim();
  const categoryId = String(task.categoryId || "").trim() || undefined;
  const categoryName = String(task.categoryName || "").trim();
  const params = task.params || {};
  const accountIds = Array.isArray(params.accountIds)
    ? params.accountIds.map((value: unknown) => String(value)).filter(Boolean)
    : undefined;
  if (!accountType && !categoryId && !accountIds?.length) {
    await markTask(handle, task.id, "failed", null, "任务缺少账号类型或指定账号");
    return;
  }
  const typeLabel = categoryName || accountType || String(params.scopeLabel || params.scheduleName || "指定账号").trim();
  let window = taskWindow(params);
  const limit = Number(params.limit || 0);
  const account = String(params.account || "").trim() || undefined;
  const definition = getPlatformDefinition(task.platformCode);
  const scraper = await definition.load();
  const accounts = await loadPlatformAccounts({
    db: handle.db,
    platformCode: task.platformCode,
    accountType: accountType || undefined,
    categoryId,
    account,
    accountIds,
    limit: 0,
  });
  if (!accounts.length) {
    const emptyReason = accountIds?.length && !categoryId && !accountType
      ? `任务「${typeLabel}」指定的账号均未启用或不存在`
      : `账号类型 ${typeLabel} 下没有可用账号`;
    await markTask(handle, task.id, "failed", null, emptyReason);
    return;
  }

  const platformId = await ensurePlatform(handle.db, { code: definition.code, name: definition.name });
  let taskDateKey = dayKeyInTimeZone(Date.now(), TIME_ZONE);
  const browserOptions: BrowserOptions = {
    browserMode: process.env.SOCIAL_BROWSER_MODE || "playwright",
    cdp: process.env.SOCIAL_SCRAPER_CDP || "http://127.0.0.1:9222",
    userDataDir: process.env.SOCIAL_BROWSER_USER_DATA_DIR || "",
    profileDirectory: process.env.SOCIAL_BROWSER_PROFILE_DIRECTORY || "",
    executablePath: process.env.SOCIAL_BROWSER_EXECUTABLE || "",
    waitTimeoutMs: Number(process.env.SOCIAL_BROWSER_WAIT_TIMEOUT_MS || 45000),
  };
  let runId = task.runId || "";
  if (runId) {
    const existing = await handle.pool.query(
      `select status, window_since_ts_ms, window_until_ts_ms, task_date_key
         from scrape_runs where id = $1`,
      [runId],
    );
    const run = existing.rows[0];
    if (run && ["failed", "partial_failed", "running"].includes(run.status)) {
      window = { start: Number(run.window_since_ts_ms), end: Number(run.window_until_ts_ms) };
      taskDateKey = Number(run.task_date_key);
      await handle.pool.query(
        `update scrape_runs
            set status = 'running',
                trigger_type = 'retry',
                finished_ts_ms = null,
                error_code = null,
                error_message = null
          where id = $1`,
        [runId],
      );
      console.log(`[worker] 任务 ${task.id} 复用 run ${runId}，跳过已成功账号`);
    } else {
      runId = "";
    }
  }
  if (!runId) {
    runId = await createScrapeRun(handle.db, {
      platformId,
      triggerType: "scheduled",
      windowSinceTsMs: window.start,
      windowUntilTsMs: window.end,
      taskDateKey,
      command: "",
    });
  }
  await handle.pool.query("update scrape_tasks set run_id = $2, updated_ts_ms = $3 where id = $1", [task.id, runId, Date.now()]);
  await setScrapeRunCommand(handle.db, runId, `worker ${task.id} ${definition.code}`);
  await writeRunLog(handle.db, {
    runId,
    level: "info",
    step: "task_start",
    message: `任务 ${task.id} 开始执行 ${definition.name}`,
    context: { taskId: task.id, platform: definition.code, accountType: typeLabel, account, accounts: accounts.length, limit },
  });
  console.log(`[worker] 任务 ${task.id} -> ${definition.name} / ${typeLabel}，账号 ${accounts.length} 个`);

  const started = Date.now();
  let errorMessage: string | null = null;
  try {
    await runPlatform({
      scraper,
      ctx: {
        db: handle.db,
        runId,
        taskDateKey,
        sinceTsMs: window.start,
        untilTsMs: window.end,
        accountType: typeLabel,
        limit,
        commentTimeoutMs: Number(params.commentTimeoutMs || 30000),
        logger: consoleLogger(definition.code),
        browserOptions,
      },
      accounts,
    });
  } catch (error: any) {
    errorMessage = error?.message || String(error);
    console.error(`[worker] 任务 ${task.id} 执行失败：${errorMessage}`);
  }

  const status = await finalizeRunFromAccounts(handle.db, {
    runId,
    exitCode: errorMessage ? 1 : 0,
    errorMessage,
  });
  await markTask(handle, task.id, status === "success" ? "success" : "failed", runId, status === "success" ? null : errorMessage || `run ${status}`);
  await writeRunLog(handle.db, {
    runId,
    level: status === "success" ? "info" : "error",
    step: "task_finish",
    message: `任务 ${task.id} 结束：${status}`,
    context: { taskId: task.id, status, durationMs: Date.now() - started },
  });
  console.log(`[worker] 任务 ${task.id} 结束：${status}`);
}

async function main(): Promise<void> {
  loadEnvFile();
  const args = parseArgs(process.argv.slice(2));
  const handle = openDatabase(requiredEnv("DATABASE_URL"), Number(process.env.DB_POOL_MAX || 10));
  const once = args.flags.has("once");
  const pollMs = Math.max(1000, numberArg(args, "poll-ms", 5000));
  const heartbeatMs = Math.max(5000, Number(process.env.WORKER_HEARTBEAT_MS || 15_000));
  const queue = parseWorkerQueue(args.values.get("queue") ?? process.env.WORKER_QUEUE);
  const host = hostname();
  const nodeId = normalizeWorkerNodeId(args.values.get("name") ?? process.env.WORKER_NAME ?? host);
  const nodeLabel = String(args.values.get("label") ?? process.env.WORKER_LABEL ?? nodeId).trim() || nodeId;
  const workerId = `${nodeId}#${process.pid}`;
  const startedTsMs = Date.now();
  const platformTag = `${osPlatform()}/${arch()}`;
  console.log(`[worker] 启动成功：node=${nodeId}（${nodeLabel}），id=${workerId}，queue=${queue}（${describeWorkerQueue(queue)}），pollMs=${pollMs}`);
  let stopped = false;
  let currentTaskId: string | null = null;
  let workerTableWarned = false;

  const sendHeartbeat = async () => {
    try {
      const res = await upsertWorkerHeartbeat(handle.pool, {
        id: nodeId,
        name: nodeLabel,
        hostname: host,
        platform: platformTag,
        pid: process.pid,
        queue,
        status: currentTaskId ? "busy" : "online",
        currentTaskId,
        startedTsMs,
        metadata: {
          nodeVersion: process.version,
          pollMs,
        },
      });
      if (res.tableMissing && !workerTableWarned) {
        workerTableWarned = true;
        console.warn("[worker] 未找到 worker_nodes 表，跳过节点心跳上报（如需在 Web 端选择节点请执行 worker-nodes-upgrade.sql）");
      }
    } catch (error: any) {
      console.error(`[worker] 心跳上报失败：${error?.message || String(error)}`);
    }
  };

  await sendHeartbeat();
  const heartbeatTimer = setInterval(() => {
    void sendHeartbeat();
  }, heartbeatMs);
  if (typeof heartbeatTimer.unref === "function") {
    heartbeatTimer.unref();
  }

  const stop = () => { stopped = true; };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);

  let scheduleTableWarned = false;
  try {
    while (!stopped) {
      try {
        const batch = await materializeDueSchedules(handle.pool);
        if (batch.tableMissing) {
          if (!scheduleTableWarned) {
            scheduleTableWarned = true;
            console.warn("[worker] 未找到 task_schedules 表，跳过周期计划扫描（如需启用请执行 task-schedules-upgrade.sql）");
          }
        } else if (batch.processed > 0) {
          for (const item of batch.results) {
            if (item.createdTaskIds.length > 0) {
              console.log(`[worker] 周期计划「${item.scheduleName}」触发（${item.runDate}），生成 ${item.createdTaskIds.length} 个任务`);
            } else if (item.skippedReason) {
              console.warn(`[worker] 周期计划「${item.scheduleName}」跳过：${item.skippedReason}`);
            }
          }
        }
      } catch (error: any) {
        console.error(`[worker] 扫描周期计划失败：${error?.message || String(error)}`);
      }
      const task = await claimNextTask(handle, workerId, {
        nowMs: Date.now(),
        leaseMs: 6 * 60 * 60 * 1000,
        queue,
        nodeId,
      });
      if (!task) {
        if (once) break;
        await new Promise((resolve) => setTimeout(resolve, pollMs));
        continue;
      }
      currentTaskId = task.id;
      await sendHeartbeat();
      try {
        await runTask(handle, task);
      } catch (error: any) {
        const message = error?.message || String(error);
        console.error(`[worker] 任务 ${task.id} 处理异常：${message}`);
        await markTask(handle, task.id, "failed", task.runId, message).catch(() => {});
      } finally {
        currentTaskId = null;
        await sendHeartbeat();
      }
      if (once) break;
    }
  } finally {
    clearInterval(heartbeatTimer);
    await markWorkerOffline(handle.pool, nodeId).catch(() => {});
    await handle.close();
  }
}

main().catch((error) => {
  console.error(error.stack || error.message);
  process.exitCode = 1;
});
