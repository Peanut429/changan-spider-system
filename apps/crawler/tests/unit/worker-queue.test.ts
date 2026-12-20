import assert from "node:assert/strict";
import { test } from "node:test";
import { claimNextTask, parseWorkerQueue } from "../../src/db/repositories/tasks.ts";
import { normalizeWorkerNodeId, upsertWorkerHeartbeat } from "../../src/db/repositories/workers.ts";

test("parseWorkerQueue：解析 all / hourly / standard / assigned 并拦截非法值", () => {
  assert.equal(parseWorkerQueue(undefined), "all");
  assert.equal(parseWorkerQueue(""), "all");
  assert.equal(parseWorkerQueue("all"), "all");
  assert.equal(parseWorkerQueue("HOURLY"), "hourly");
  assert.equal(parseWorkerQueue("standard"), "standard");
  assert.equal(parseWorkerQueue("assigned"), "assigned");
  assert.throws(() => parseWorkerQueue("weekly"), /可选值：all \| hourly \| standard \| assigned/);
});

test("normalizeWorkerNodeId：规范化主机名与自定义节点名", () => {
  assert.equal(normalizeWorkerNodeId("Mac Studio #1"), "Mac-Studio-1");
  assert.equal(normalizeWorkerNodeId("  win-scraper_01.local  "), "win-scraper_01.local");
  assert.equal(normalizeWorkerNodeId("   "), "worker-node");
});

test("claimNextTask：支持按 targetWorkerId 定向领取并与 queue 策略组合", async () => {
  const captured: Array<{ sql: string; params: any[] }> = [];

  const mockHandle = {
    pool: {
      async connect() {
        return {
          async query(sql: string, params: any[] = []) {
            if (sql.includes("from scrape_tasks t")) {
              captured.push({ sql, params });
            }
            return { rows: [] };
          },
          release() {},
        };
      },
    },
  };

  await claimNextTask(mockHandle as any, "mac-a#1", { queue: "all", nodeId: "mac-a", nowMs: 1000 });
  await claimNextTask(mockHandle as any, "mac-b#2", { queue: "hourly", nodeId: "mac-b", nowMs: 1000 });
  await claimNextTask(mockHandle as any, "win-c#3", { queue: "standard", nodeId: "win-c", nowMs: 1000 });
  await claimNextTask(mockHandle as any, "win-d#4", { queue: "assigned", nodeId: "win-d", nowMs: 1000 });

  assert.equal(captured.length, 4);

  assert.deepEqual(captured[0].params, [1000, "mac-a"]);
  assert.ok(captured[0].sql.includes("targetWorkerId") && captured[0].sql.includes("= $2"));
  assert.ok(captured[0].sql.includes("and true"));

  assert.deepEqual(captured[1].params, [1000, "mac-b"]);
  assert.ok(captured[1].sql.includes("coalesce(t.params->>'scheduleCadence', parent.params->>'scheduleCadence', '') = 'hourly'"));

  assert.deepEqual(captured[2].params, [1000, "win-c"]);
  assert.ok(captured[2].sql.includes("coalesce(t.params->>'scheduleCadence', parent.params->>'scheduleCadence', '') <> 'hourly'"));

  assert.deepEqual(captured[3].params, [1000, "win-d"]);
  assert.ok(captured[3].sql.includes("and false"), "assigned 专机模式不应领取未指派任务");
});

test("upsertWorkerHeartbeat：未迁移 worker_nodes 表时返回 tableMissing 而不抛错", async () => {
  const missingPool = {
    async query() {
      const err: any = new Error('relation "worker_nodes" does not exist');
      err.code = "42P01";
      throw err;
    },
  };
  const res = await upsertWorkerHeartbeat(missingPool as any, {
    id: "mac-01",
    name: "mac-01",
    hostname: "mac-01.local",
    platform: "darwin/arm64",
    pid: 123,
    queue: "all",
    status: "online",
    currentTaskId: null,
    startedTsMs: 1000,
    nowMs: 1000,
  });
  assert.deepEqual(res, { ok: false, tableMissing: true });
});
