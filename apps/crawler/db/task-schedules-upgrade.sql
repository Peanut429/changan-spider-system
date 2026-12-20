-- ============================================================
-- 周期任务计划表（task_schedules）及 scrape_tasks 关联列
--
-- 背景：
--   支持按每天 / 每周 / 每月自动按动态时间窗口创建抓取任务，
--   采用“规则与实例分离”：只保存周期计划，到点后再生成当次
--   scrape_tasks，避免提前创建大量任务导致中途变更难以维护。
--
-- 注意：
--   1. 可重复执行（create ... if not exists / add column if not exists 幂等）；
--   2. 同步并入 apps/crawler/db/prod-upgrade.sql 第 6 节。
-- ============================================================

begin;

-- 1. 周期任务计划表 -------------------------------------------
create table if not exists task_schedules (
  id text primary key,
  name text not null,
  enabled boolean not null default true,
  category_id text references account_categories(id),
  account_mode text not null default 'category',
  category_ids jsonb not null default '[]'::jsonb,
  account_ids jsonb not null default '[]'::jsonb,
  excluded_account_ids jsonb not null default '[]'::jsonb,
  target_worker_id text,
  platform_mode text not null default 'all_active',
  platform_ids jsonb not null default '[]'::jsonb,
  task_limit int not null default 0,
  priority int not null default 100,
  timezone text not null default 'Asia/Shanghai',
  cadence_type text not null,
  cadence_config jsonb not null default '{}'::jsonb,
  window_mode text not null,
  window_config jsonb not null default '{}'::jsonb,
  next_run_at_ms bigint,
  last_triggered_at_ms bigint,
  last_run_date text,
  last_task_count int not null default 0,
  last_error text,
  created_ts_ms bigint not null,
  updated_ts_ms bigint not null,
  constraint ck_task_schedules_account_mode check (
    account_mode in ('category', 'accounts')
  ),
  constraint ck_task_schedules_platform_mode check (
    platform_mode in ('all_active', 'selected')
  ),
  constraint ck_task_schedules_cadence_type check (
    cadence_type in ('hourly', 'daily', 'weekly', 'monthly')
  ),
  constraint ck_task_schedules_window_mode check (
    window_mode in ('fixed_start', 'rolling_days', 'previous_month')
  ),
  constraint ck_task_schedules_limit check (task_limit >= 0),
  constraint ck_task_schedules_priority check (priority between 0 and 1000)
);

create index if not exists idx_task_schedules_due
  on task_schedules (enabled, next_run_at_ms)
  where enabled = true and next_run_at_ms is not null;

create index if not exists idx_task_schedules_category
  on task_schedules (category_id);

comment on table task_schedules is '周期抓取任务计划（到点动态生成 scrape_tasks）';
comment on column task_schedules.id is '计划id';
comment on column task_schedules.name is '计划名称';
comment on column task_schedules.enabled is '是否启用；停用后不再生成新任务';
comment on column task_schedules.category_id is '单账号类型模式下的主账号类型id（account_categories.id）；多类型或指定账号模式可为空';
comment on column task_schedules.account_mode is '账号选择模式：category（按账号类型，可多选并支持追加/排除）/ accounts（指定具体账号）';
comment on column task_schedules.category_ids is 'account_mode=category 时选中的账号类型id数组（account_categories.id）';
comment on column task_schedules.account_ids is '指定账号id数组（social_accounts.id）：accounts 模式下为全部目标账号，category 模式下为额外追加账号';
comment on column task_schedules.excluded_account_ids is 'account_mode=category 时从类型结果中排除的账号id数组（social_accounts.id）';
comment on column task_schedules.target_worker_id is '指定执行该周期计划任务的 worker 节点id（worker_nodes.id）；为空表示由任意可用节点领取';
comment on column task_schedules.platform_mode is '平台策略：all_active（自动取该类型有启用账号的全部平台）/ selected（指定平台）';
comment on column task_schedules.platform_ids is 'platform_mode=selected 时的平台id数组（platforms.id）';
comment on column task_schedules.task_limit is '每个生成任务的内容上限，0 表示不限制';
comment on column task_schedules.priority is '生成任务的优先级（0~1000，越小越优先）';
comment on column task_schedules.timezone is '计划和抓取窗口使用的时区，默认 Asia/Shanghai';
comment on column task_schedules.cadence_type is '触发频率：hourly / daily / weekly / monthly';
comment on column task_schedules.cadence_config is '频率参数 JSON：hourly 用 intervalHours（1~24）、minute（0~59）；daily/weekly/monthly 用 time（HH:mm）、weekdays（1~7数组）、monthDays（1~31数组）';
comment on column task_schedules.window_mode is '抓取窗口模式：fixed_start（固定起始日）/ rolling_days（最近N天）/ previous_month（上一自然月）';
comment on column task_schedules.window_config is '窗口参数 JSON：startDate（YYYY-MM-DD）、days（正整数）、endOffsetDays（<=0，0=当天运行时间，默认-1=昨天，-N=前N天）';
comment on column task_schedules.next_run_at_ms is '下一次预计触发时间戳（UTC毫秒）';
comment on column task_schedules.last_triggered_at_ms is '最近一次触发生成任务的时间戳（UTC毫秒）';
comment on column task_schedules.last_run_date is '最近一次自动触发的槽位键（日/周/月为 YYYY-MM-DD，每小时为 YYYY-MM-DDTHH:mm）';
comment on column task_schedules.last_task_count is '最近一次触发生成的任务数';
comment on column task_schedules.last_error is '最近一次触发异常信息（如该类型下无可用账号）';
comment on column task_schedules.created_ts_ms is '创建时间（毫秒）';
comment on column task_schedules.updated_ts_ms is '更新时间（毫秒）';

comment on index idx_task_schedules_due is '调度器查询已到点的启用计划';
comment on index idx_task_schedules_category is '按账号分类查询周期计划';

-- 2. scrape_tasks 增量关联列 ----------------------------------
alter table scrape_tasks
  add column if not exists schedule_id text references task_schedules(id) on delete set null;

alter table scrape_tasks
  add column if not exists schedule_run_date text;

create index if not exists idx_scrape_tasks_schedule
  on scrape_tasks (schedule_id, created_ts_ms desc)
  where schedule_id is not null;

create unique index if not exists uq_scrape_tasks_schedule_day_platform
  on scrape_tasks (schedule_id, schedule_run_date, platform_id)
  where schedule_id is not null and schedule_run_date is not null;

comment on column scrape_tasks.schedule_id is '生成该任务的周期计划id（task_schedules.id）；手动任务为空';
comment on column scrape_tasks.schedule_run_date is '周期计划自动触发的槽位键（日/周/月为 YYYY-MM-DD，每小时为 YYYY-MM-DDTHH:mm），用于同槽位同平台幂等去重';
comment on index idx_scrape_tasks_schedule is '按周期计划查询已生成的任务';
comment on index uq_scrape_tasks_schedule_day_platform is '同一周期计划在同一触发槽位、同一平台只生成一条自动任务';

commit;

-- ============================================================
-- 执行后自检
-- ============================================================
-- 应返回 1 行：
--   select table_name from information_schema.tables
--    where table_schema = 'public' and table_name = 'task_schedules';
--
-- 应返回 2 行：
--   select column_name from information_schema.columns
--    where table_schema = 'public' and table_name = 'scrape_tasks'
--      and column_name in ('schedule_id', 'schedule_run_date');
--
-- task_schedules 所有列都应有注释（应返回 0 行）：
--   select a.attname
--     from pg_attribute a
--    where a.attrelid = 'public.task_schedules'::regclass
--      and a.attnum > 0 and not a.attisdropped
--      and col_description('public.task_schedules'::regclass, a.attnum) is null;
