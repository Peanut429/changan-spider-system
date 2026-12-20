-- ============================================================
-- 周期任务计划升级：支持多账号类型、指定账号及组合微调
--
-- 背景：
--   原有 task_schedules 只能绑定单个 category_id（账号类型）。
--   升级后支持两种主选择方式：
--     1. account_mode = 'category'：按账号类型（支持多选 category_ids），
--        并可选额外追加指定账号（account_ids）或排除个别账号（excluded_account_ids）；
--        单选一个账号类型且无追加/排除时保持写 category_id，向后兼容旧行为。
--     2. account_mode = 'accounts'：直接指定任意账号（account_ids），
--        支持跨账号类型选择或从某类型中只选其中几个，按所选账号所属平台自动分组建任务。
--
-- 注意：可重复执行（幂等）。
-- ============================================================

begin;

alter table task_schedules
  alter column category_id drop not null;

alter table task_schedules
  add column if not exists account_mode text not null default 'category';

alter table task_schedules
  add column if not exists category_ids jsonb not null default '[]'::jsonb;

alter table task_schedules
  add column if not exists account_ids jsonb not null default '[]'::jsonb;

alter table task_schedules
  add column if not exists excluded_account_ids jsonb not null default '[]'::jsonb;

-- 回填存量单类型计划的 category_ids
update task_schedules
   set category_ids = jsonb_build_array(category_id)
 where category_id is not null
   and (category_ids is null or category_ids = '[]'::jsonb);

alter table task_schedules
  drop constraint if exists ck_task_schedules_account_mode;

alter table task_schedules
  add constraint ck_task_schedules_account_mode check (
    account_mode in ('category', 'accounts')
  );

comment on column task_schedules.category_id is '单账号类型模式下的主账号类型id（account_categories.id）；多类型或指定账号模式可为空';
comment on column task_schedules.account_mode is '账号选择模式：category（按账号类型，可多选并支持追加/排除）/ accounts（指定具体账号）';
comment on column task_schedules.category_ids is 'account_mode=category 时选中的账号类型id数组（account_categories.id）';
comment on column task_schedules.account_ids is '指定账号id数组（social_accounts.id）：accounts 模式下为全部目标账号，category 模式下为额外追加账号';
comment on column task_schedules.excluded_account_ids is 'account_mode=category 时从类型结果中排除的账号id数组（social_accounts.id）';

commit;

-- ============================================================
-- 执行后自检
-- ============================================================
-- 应返回 4 行：
--   select column_name from information_schema.columns
--    where table_schema = 'public' and table_name = 'task_schedules'
--      and column_name in ('account_mode', 'category_ids', 'account_ids', 'excluded_account_ids');
--
-- 应为 YES：
--   select is_nullable from information_schema.columns
--    where table_schema = 'public' and table_name = 'task_schedules'
--      and column_name = 'category_id';
--
-- task_schedules 所有列都应有注释（应返回 0 行）：
--   select a.attname
--     from pg_attribute a
--    where a.attrelid = 'public.task_schedules'::regclass
--      and a.attnum > 0 and not a.attisdropped
--      and col_description('public.task_schedules'::regclass, a.attnum) is null;
