import type { Pool } from "pg";
import type { WorkerQueue } from "./tasks.ts";

export type WorkerNodeStatus = "online" | "busy" | "offline";

export type WorkerHeartbeatPayload = {
  id: string;
  name: string;
  hostname: string;
  platform: string;
  pid: number;
  queue: WorkerQueue;
  status: WorkerNodeStatus;
  currentTaskId: string | null;
  startedTsMs: number;
  metadata?: Record<string, unknown>;
  nowMs?: number;
};

export function normalizeWorkerNodeId(raw?: string | null): string {
  const cleaned = String(raw ?? "")
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return cleaned || "worker-node";
}

export async function upsertWorkerHeartbeat(
  pool: Pool,
  payload: WorkerHeartbeatPayload,
): Promise<{ ok: boolean; tableMissing?: boolean }> {
  const nowMs = payload.nowMs ?? Date.now();
  try {
    await pool.query(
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
         started_ts_ms = excluded.started_ts_ms,
         last_heartbeat_ts_ms = excluded.last_heartbeat_ts_ms,
         updated_ts_ms = excluded.updated_ts_ms`,
      [
        payload.id,
        payload.name,
        payload.hostname,
        payload.platform,
        payload.pid,
        payload.queue,
        payload.status,
        payload.currentTaskId,
        JSON.stringify(payload.metadata || {}),
        payload.startedTsMs,
        nowMs,
      ],
    );
    return { ok: true };
  } catch (error: any) {
    if (error?.code === "42P01") {
      return { ok: false, tableMissing: true };
    }
    throw error;
  }
}

export async function markWorkerOffline(pool: Pool, id: string, nowMs = Date.now()): Promise<void> {
  try {
    await pool.query(
      `update worker_nodes
          set status = 'offline',
              current_task_id = null,
              updated_ts_ms = $2
        where id = $1`,
      [id, nowMs],
    );
  } catch (error: any) {
    if (error?.code === "42P01") return;
    throw error;
  }
}
