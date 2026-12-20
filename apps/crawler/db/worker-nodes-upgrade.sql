-- ============================================================
-- Worker 节点注册心跳表（worker_nodes）与周期计划节点绑定
--
-- 背景：
--   支持在多台电脑部署爬虫 worker 时自动上报在线状态（心跳），
--   在 Web 端创建/编辑周期计划时可实时看到所有存活节点，
--   选择「任意在线节点（自动分配）」或绑定到指定节点执行。
--
-- 注意：可重复执行（幂等）。
-- ============================================================

begin;

-- 1. Worker 节点状态表 ----------------------------------------
create table if not exists worker_nodes (
  id text primary key,
  name text not null,
  hostname text not null,
  platform text not null default '',
  pid int,
  queue text not null default 'all',
  status text not null default 'online',
  current_task_id text,
  metadata_json jsonb not null default '{}'::jsonb,
  started_ts_ms bigint not null,
  last_heartbeat_ts_ms bigint not null,
  updated_ts_ms bigint not null,
  constraint ck_worker_nodes_status check (
    status in ('online', 'busy', 'offline')
  )
);

create index if not exists idx_worker_nodes_heartbeat
  on worker_nodes (last_heartbeat_ts_ms desc);

comment on table worker_nodes is '爬虫 Worker 节点在线状态与心跳表';
comment on column worker_nodes.id is '节点稳定标识（来自 WORKER_NAME 或本机主机名，重启不变）';
comment on column worker_nodes.name is '节点展示名称（来自 WORKER_LABEL 或节点标识）';
comment on column worker_nodes.hostname is '机器主机名';
comment on column worker_nodes.platform is '操作系统与架构（如 darwin/arm64、win32/x64）';
comment on column worker_nodes.pid is '当前运行中的进程 PID';
comment on column worker_nodes.queue is '节点默认队列策略：all / hourly / standard / assigned';
comment on column worker_nodes.status is '节点状态：online（空闲在线）/ busy（执行任务中）/ offline（已正常下线）';
comment on column worker_nodes.current_task_id is '当前正在执行的 scrape_tasks.id（空闲时为空）';
comment on column worker_nodes.metadata_json is '节点扩展信息 JSON（如 nodeVersion、pollMs 等）';
comment on column worker_nodes.started_ts_ms is '本次进程启动时间戳（毫秒）';
comment on column worker_nodes.last_heartbeat_ts_ms is '最近一次心跳时间戳（毫秒），Web 端据此判断节点是否存活';
comment on column worker_nodes.updated_ts_ms is '记录最后更新时间戳（毫秒）';
comment on index idx_worker_nodes_heartbeat is '按最近心跳倒序查询在线节点';

-- 2. 周期计划指定执行节点列 ------------------------------------
alter table task_schedules
  add column if not exists target_worker_id text;

comment on column task_schedules.target_worker_id is '指定执行该周期计划任务的 worker 节点id（worker_nodes.id）；为空表示由任意可用节点领取';

commit;

-- ============================================================
-- 执行后自检
-- ============================================================
-- 应返回 1 行：
--   select table_name from information_schema.tables
--    where table_schema = 'public' and table_name = 'worker_nodes';
--
-- 应返回 1 行：
--   select column_name from information_schema.columns
--    where table_schema = 'public' and table_name = 'task_schedules'
--      and column_name = 'target_worker_id';
--
-- worker_nodes 所有列都应有注释（应返回 0 行）：
--   select a.attname
--     from pg_attribute a
--    where a.attrelid = 'public.worker_nodes'::regclass
--      and a.attnum > 0 and not a.attisdropped
--      and col_description('public.worker_nodes'::regclass, a.attnum) is null;
