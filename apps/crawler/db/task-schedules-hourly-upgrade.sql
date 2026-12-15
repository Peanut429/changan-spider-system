-- ============================================================
-- 周期任务计划升级：支持每小时（hourly）频率
--
-- 背景：
--   放宽 task_schedules.cadence_type 的 CHECK 约束，允许 'hourly'。
--   同一天内每小时多次触发复用 scrape_tasks.schedule_run_date 和
--   task_schedules.last_run_date 作为触发槽位键：
--     - daily / weekly / monthly：保持 YYYY-MM-DD（向后兼容）
--     - hourly：使用 YYYY-MM-DDTHH:mm（例如 2026-12-15T22:00）
--   因此 uq_scrape_tasks_schedule_day_platform 唯一索引无需重建。
--
-- 注意：可重复执行（幂等）。
-- ============================================================

begin;

alter table task_schedules
  drop constraint if exists ck_task_schedules_cadence_type;

alter table task_schedules
  add constraint ck_task_schedules_cadence_type check (
    cadence_type in ('hourly', 'daily', 'weekly', 'monthly')
  );

comment on column task_schedules.cadence_type is '触发频率：hourly / daily / weekly / monthly';
comment on column task_schedules.cadence_config is '频率参数 JSON：hourly 用 intervalHours（1~24）、minute（0~59）；daily/weekly/monthly 用 time（HH:mm）、weekdays（1~7数组）、monthDays（1~31数组）';
comment on column task_schedules.last_run_date is '最近一次自动触发的槽位键（日/周/月为 YYYY-MM-DD，每小时为 YYYY-MM-DDTHH:mm）';
comment on column scrape_tasks.schedule_run_date is '周期计划自动触发的槽位键（日/周/月为 YYYY-MM-DD，每小时为 YYYY-MM-DDTHH:mm），用于同槽位同平台幂等去重';
comment on index uq_scrape_tasks_schedule_day_platform is '同一周期计划在同一触发槽位、同一平台只生成一条自动任务';

commit;

-- ============================================================
-- 执行后自检
-- ============================================================
-- 应包含 hourly：
--   select pg_get_constraintdef(oid)
--     from pg_constraint
--    where conrelid = 'public.task_schedules'::regclass
--      and conname = 'ck_task_schedules_cadence_type';
