import type { DbHandle } from "@changan/db";

type Pool = DbHandle["pool"];
type Json = Record<string, any>;

export const WORKER_ALIVE_TTL_MS = Math.max(15_000, Number(process.env.WORKER_ALIVE_TTL_MS || 60_000));

function text(value: unknown): string {
  return String(value ?? "").trim();
}

function iso(ms: unknown): string | null {
  const n = Number(ms);
  return Number.isFinite(n) && n > 0 ? new Date(n).toISOString() : null;
}

export type WorkerNodeDto = {
  id: string;
  name: string;
  hostname: string;
  platform: string;
  pid: number | null;
  queue: string;
  status: "online" | "busy" | "offline";
  alive: boolean;
  currentTaskId: string | null;
  startedAt: string | null;
  lastHeartbeatAt: string | null;
  lastHeartbeatAgeMs: number | null;
};

export function workerNodeDto(row: any, nowMs = Date.now()): WorkerNodeDto {
  const lastHb = Number(row.last_heartbeat_ts_ms || 0);
  const ageMs = Number.isFinite(lastHb) && lastHb > 0 ? Math.max(0, nowMs - lastHb) : null;
  const alive = row.status !== "offline" && ageMs !== null && ageMs <= WORKER_ALIVE_TTL_MS;
  const status: "online" | "busy" | "offline" = !alive
    ? "offline"
    : row.status === "busy"
      ? "busy"
      : "online";

  return {
    id: String(row.id),
    name: String(row.name || row.id),
    hostname: String(row.hostname || ""),
    platform: String(row.platform || ""),
    pid: row.pid == null ? null : Number(row.pid),
    queue: String(row.queue || "all"),
    status,
    alive,
    currentTaskId: alive && row.current_task_id ? String(row.current_task_id) : null,
    startedAt: iso(row.started_ts_ms),
    lastHeartbeatAt: iso(lastHb),
    lastHeartbeatAgeMs: ageMs,
  };
}

export async function listWorkerNodes(pool: Pool): Promise<{
  workers: WorkerNodeDto[];
  aliveCount: number;
  ttlMs: number;
  migrationRequired?: boolean;
}> {
  const now = Date.now();
  try {
    const result = await pool.query(
      `select *
         from worker_nodes
        order by last_heartbeat_ts_ms desc, id asc`,
    );
    const workers = result.rows.map((row: any) => workerNodeDto(row, now));
    workers.sort((a, b) => {
      if (a.alive !== b.alive) return a.alive ? -1 : 1;
      const rank = { online: 0, busy: 1, offline: 2 };
      if (rank[a.status] !== rank[b.status]) return rank[a.status] - rank[b.status];
      return a.name.localeCompare(b.name, "zh-CN");
    });
    return {
      workers,
      aliveCount: workers.filter((w) => w.alive).length,
      ttlMs: WORKER_ALIVE_TTL_MS,
    };
  } catch (error: any) {
    if (error?.code === "42P01") {
      return {
        workers: [],
        aliveCount: 0,
        ttlMs: WORKER_ALIVE_TTL_MS,
        migrationRequired: true,
      };
    }
    throw error;
  }
}

export async function recordWorkerHeartbeat(pool: Pool, body: Json): Promise<WorkerNodeDto> {
  const rawId = text(body.id || body.name || body.hostname);
  if (!rawId) throw new Error("缺少节点 id");
  const id = rawId.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64);
  if (!id) throw new Error("节点 id 无效");

  const name = text(body.name || id).slice(0, 80) || id;
  const host = text(body.hostname || id).slice(0, 120) || id;
  const platform = text(body.platform).slice(0, 60);
  const pid = body.pid == null ? null : Number(body.pid);
  const queue = ["all", "hourly", "standard", "assigned"].includes(text(body.queue))
    ? text(body.queue)
    : "all";
  const status = ["online", "busy", "offline"].includes(text(body.status))
    ? text(body.status)
    : "online";
  const currentTaskId = status === "busy" ? (text(body.currentTaskId) || null) : null;
  const now = Date.now();
  const startedTsMs = Number(body.startedTsMs) > 0 ? Number(body.startedTsMs) : now;
  const metadata = body.metadata && typeof body.metadata === "object" && !Array.isArray(body.metadata)
    ? body.metadata
    : {};

  try {
    const res = await pool.query(
      `insert into worker_nodes(
         id, name, hostname, platform, pid, queue, status, current_task_id,
         metadata_json, started_ts_ms, last_heartbeat_ts_ms, updated_ts_ms
       ) values (
         $1, $2, $3, $4, $5, $6, $7, $8,
         $9::jsonb, $10, $11, $11
       )
       on conflict (id) do update set
         name = excluded.name,
         hostname = excluded.hostname,
         platform = excluded.platform,
         pid = excluded.pid,
         queue = excluded.queue,
         status = excluded.status,
         current_task_id = excluded.current_task_id,
         metadata_json = excluded.metadata_json,
         started_ts_ms = coalesce(worker_nodes.started_ts_ms, excluded.started_ts_ms),
         last_heartbeat_ts_ms = excluded.last_heartbeat_ts_ms,
         updated_ts_ms = excluded.updated_ts_ms
       returning *`,
      [id, name, host, platform, Number.isInteger(pid) ? pid : null, queue, status, currentTaskId, JSON.stringify(metadata), startedTsMs, now],
    );
    return workerNodeDto(res.rows[0], now);
  } catch (error: any) {
    if (error?.code === "42P01") {
      throw new Error("数据库尚未创建 worker_nodes 表，请先执行 apps/crawler/db/worker-nodes-upgrade.sql");
    }
    throw error;
  }
}

export async function deleteWorkerNode(pool: Pool, id: string): Promise<boolean> {
  try {
    const result = await pool.query("delete from worker_nodes where id = $1 returning id", [id]);
    return result.rows.length > 0;
  } catch (error: any) {
    if (error?.code === "42P01") return false;
    throw error;
  }
}
