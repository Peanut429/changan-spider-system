import { useQuery, useQueryClient } from '@tanstack/react-query'
import { createFileRoute, Link } from '@tanstack/react-router'
import {
  Activity,
  AlertTriangle,
  ArrowLeft,
  CalendarClock,
  LoaderCircle,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Repeat,
  Server,
  Trash2,
} from 'lucide-react'
import { motion, useReducedMotion } from 'motion/react'
import { useEffect, useMemo, useState } from 'react'
import { toast } from 'sonner'
import { formatCadenceSummary, formatWindowSummary } from '@changan/db/schedule-calc'

import {
  deleteSchedule,
  getAccountTypes,
  getPlatforms,
  getSchedules,
  getWorkers,
  setScheduleEnabled,
  triggerSchedule,
} from '@/lib/api'
import type { Platform, TaskSchedule } from '@/lib/types'
import { formatClock, formatDateTime, todayKey } from '@/lib/format'
import StarBorder from '@/components/StarBorder/StarBorder'
import { ConsoleBar } from '@/components/console/console-bar'
import { ConsolePage } from '@/components/console/console-page'
import { ROW_IN, ROW_STAGGER } from '@/components/console/motion'
import { ScheduleDialog } from '@/components/schedule-dialog'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '@/components/ui/alert-dialog'
import { Button } from '@/components/ui/button'
import { Switch } from '@/components/ui/switch'
import '@/components/console/console.css'

const NO_PLATFORM_COUNTS: Record<string, Record<string, number>> = {}

export const Route = createFileRoute('/tasks/schedules')({
  component: TaskSchedulesPage,
})

function scheduleScopeHeading(schedule: TaskSchedule): string {
  if (schedule.accountMode === 'accounts') {
    const names = (schedule.selectedAccounts || [])
      .slice(0, 2)
      .map((a) => a.displayName || a.handle)
      .join('、')
    const total = schedule.accountIds.length || schedule.selectedAccounts.length
    if (!names) return `指定 ${total} 个账号`
    return total > 2 ? `${names} 等 ${total} 个账号` : names
  }
  const types = schedule.accountTypes?.length
    ? schedule.accountTypes
    : schedule.accountType
      ? [schedule.accountType]
      : []
  return types.length ? types.join('、') : '—'
}

function platformScopeText(schedule: TaskSchedule, platformMap: Map<string, Platform>): string {
  if (schedule.accountMode === 'accounts') {
    const platNames = (schedule.platformBreakdown || [])
      .slice(0, 3)
      .map((p) => `${p.name} ${p.accountCount}`)
      .join(' · ')
    const inactiveHint = schedule.inactiveSelectedCount > 0
      ? `（另有 ${schedule.inactiveSelectedCount} 已停用）`
      : ''
    if (platNames) {
      const more = schedule.platformBreakdown.length > 3 ? ` 等 ${schedule.platformBreakdown.length} 平台` : ''
      return `${platNames}${more}${inactiveHint}`
    }
    return `${schedule.activePlatformCount} 平台 · ${schedule.activeAccountCount} 启用账号${inactiveHint}`
  }
  if (schedule.platformMode === 'all_active') {
    return `全部有账号平台（${schedule.activePlatformCount} 平台 · ${schedule.activeAccountCount} 账号）`
  }
  const names = schedule.platformIds
    .map((id) => platformMap.get(id)?.name || id)
    .slice(0, 3)
    .join('、')
  const suffix = schedule.platformIds.length > 3 ? ` 等 ${schedule.platformIds.length} 个` : ''
  return `指定 ${names}${suffix}（${schedule.activeAccountCount} 账号）`
}

function DeleteScheduleButton({
  schedule,
  onDelete,
  busy,
}: {
  schedule: TaskSchedule
  onDelete: (schedule: TaskSchedule) => void
  busy: boolean
}) {
  return (
    <AlertDialog>
      <AlertDialogTrigger asChild>
        <button
          type="button"
          className="cx-link"
          data-quiet="true"
          aria-label="删除周期计划"
          disabled={busy}
        >
          <Trash2 className="size-3.5" />
        </button>
      </AlertDialogTrigger>
      <AlertDialogContent className="cx-portal">
        <AlertDialogHeader>
          <AlertDialogTitle>删除周期计划「{schedule.name}」？</AlertDialogTitle>
          <AlertDialogDescription>
            删除后将停止生成后续周期任务；已经生成或执行过的历史任务与抓取数据会完整保留。
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>取消</AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            onClick={() => onDelete(schedule)}
          >
            删除
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

function TriggerScheduleButton({
  schedule,
  onTrigger,
  busy,
}: {
  schedule: TaskSchedule
  onTrigger: (schedule: TaskSchedule) => void
  busy: boolean
}) {
  return (
    <AlertDialog>
      <AlertDialogTrigger asChild>
        <button
          type="button"
          className="cx-link disabled:opacity-50"
          disabled={busy}
          title="按今天日期立即生成一轮抓取任务（不影响原有周期排期）"
        >
          {busy ? <LoaderCircle className="size-3.5 animate-spin" /> : <Play className="size-3.5" />}
          立即执行
        </button>
      </AlertDialogTrigger>
      <AlertDialogContent className="cx-portal">
        <AlertDialogHeader>
          <AlertDialogTitle>立即执行「{schedule.name}」？</AlertDialogTitle>
          <AlertDialogDescription>
            将按今天（{todayKey()}，北京时间）的窗口规则「{formatWindowSummary(schedule.windowMode, schedule.windowConfig)}」立即生成 {schedule.activePlatformCount} 个平台（{schedule.activeAccountCount} 个启用账号）的抓取任务并进入待执行队列。不会改变原本的周期排期。
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>取消</AlertDialogCancel>
          <AlertDialogAction onClick={() => onTrigger(schedule)}>
            立即生成任务
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

function TaskSchedulesPage() {
  const queryClient = useQueryClient()
  const reduceMotion = useReducedMotion()
  const [createOpen, setCreateOpen] = useState(false)
  const [editing, setEditing] = useState<TaskSchedule | null>(null)
  const [actingId, setActingId] = useState<string | null>(null)

  const schedulesQuery = useQuery({
    queryKey: ['schedules'],
    queryFn: getSchedules,
  })
  const platformsQuery = useQuery({ queryKey: ['platforms'], queryFn: getPlatforms })
  const accountTypesQuery = useQuery({ queryKey: ['account-types'], queryFn: getAccountTypes })
  const workersQuery = useQuery({
    queryKey: ['workers'],
    queryFn: getWorkers,
    refetchInterval: 15_000,
  })

  useEffect(() => {
    document.documentElement.classList.add('cx-page')
    return () => document.documentElement.classList.remove('cx-page')
  }, [])

  const platformMap = useMemo(
    () => new Map((platformsQuery.data?.platforms ?? []).map((p) => [p.id, p])),
    [platformsQuery.data],
  )

  const schedules = schedulesQuery.data?.schedules ?? []
  const enabledCount = schedules.filter((s) => s.enabled).length
  const aliveWorkers = useMemo(
    () => (workersQuery.data?.workers ?? []).filter((w) => w.alive),
    [workersQuery.data],
  )
  const workerMap = useMemo(
    () => new Map((workersQuery.data?.workers ?? []).map((w) => [w.id, w])),
    [workersQuery.data],
  )

  const refresh = () => {
    void Promise.all([schedulesQuery.refetch(), workersQuery.refetch()])
  }

  const handleToggleEnabled = async (schedule: TaskSchedule, nextEnabled: boolean) => {
    setActingId(schedule.id)
    try {
      await setScheduleEnabled(schedule.id, nextEnabled)
      toast.success(nextEnabled ? `已启用「${schedule.name}」，将按排期自动执行` : `已停用「${schedule.name}」，不再生成新任务`)
      await queryClient.invalidateQueries({ queryKey: ['schedules'] })
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '更新状态失败')
    } finally {
      setActingId(null)
    }
  }

  const handleTrigger = async (schedule: TaskSchedule) => {
    setActingId(schedule.id)
    try {
      const res = await triggerSchedule(schedule.id)
      const endText = res.result.endsAtRunTime && res.result.windowEndTsMs
        ? `${res.result.windowEnd} ${formatClock(new Date(res.result.windowEndTsMs).toISOString())}`
        : res.result.windowEnd
      toast.success(
        `已生成 ${res.result.taskIds.length} 个任务（范围 ${res.result.windowStart} ~ ${endText}），进入待执行`,
      )
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['schedules'] }),
        queryClient.invalidateQueries({ queryKey: ['tasks'] }),
      ])
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '立即执行失败')
    } finally {
      setActingId(null)
    }
  }

  const handleDelete = async (schedule: TaskSchedule) => {
    setActingId(schedule.id)
    try {
      await deleteSchedule(schedule.id)
      toast.success('周期计划已删除')
      await queryClient.invalidateQueries({ queryKey: ['schedules'] })
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '删除周期计划失败')
    } finally {
      setActingId(null)
    }
  }

  const handleSaved = () => {
    void queryClient.invalidateQueries({ queryKey: ['schedules'] })
  }

  return (
    <ConsolePage>
      <ConsoleBar
        title="周期计划"
        description="按每小时、每天、每周或每月到点自动创建抓取任务；中途修改或停用只影响未生成的未来批次。"
      >
        <Button variant="outline" asChild className="gap-1.5">
          <Link to="/tasks" search={{ date: todayKey() }}>
            <ArrowLeft className="size-3.5" />
            返回任务列表
          </Link>
        </Button>
        <Button variant="outline" size="icon" aria-label="刷新" onClick={refresh}>
          <RefreshCw className={schedulesQuery.isFetching ? 'size-4 animate-spin' : 'size-4'} />
        </Button>
        <StarBorder
          as="button"
          className="cx-cta h-9 px-4 text-[13.5px]"
          radius={6}
          thickness={1}
          color="#ffffff"
          trailColor="#d7fff0"
          backgroundColor="var(--primary)"
          textColor="var(--primary-foreground)"
          borderColor="color-mix(in oklab, var(--primary) 70%, transparent)"
          duration={4}
          stars={1}
          trailLength={0.3}
          glow={0.6}
          hover="lap"
          disabled={!platformsQuery.data?.platforms.length || schedulesQuery.data?.migrationRequired}
          onClick={() => {
            setEditing(null)
            setCreateOpen(true)
          }}
        >
          <Plus className="size-4" />
          新建周期计划
        </StarBorder>
      </ConsoleBar>

      {schedulesQuery.data?.migrationRequired ? (
        <div className="cx-error" role="alert">
          <p className="flex items-center gap-2">
            <AlertTriangle className="size-4 shrink-0" />
            <span>数据库尚未创建周期计划表，请先执行升级脚本：<code>apps/crawler/db/task-schedules-upgrade.sql</code></span>
          </p>
        </div>
      ) : null}

      {schedulesQuery.isError ? (
        <div className="cx-error">
          <p>周期计划加载失败：{schedulesQuery.error.message}</p>
          <Button variant="outline" size="sm" onClick={() => schedulesQuery.refetch()}>重试</Button>
        </div>
      ) : null}

      <section className="cx-section">
        <div className="cx-section-head flex-wrap gap-2">
          <div className="flex items-center gap-2">
            <h2 className="cx-h2">全部计划</h2>
            <span className="cx-count">
              共 {schedules.length} 条 · {enabledCount} 条启用中
              {schedules.length - enabledCount > 0 ? ` · ${schedules.length - enabledCount} 条已停用` : ''}
            </span>
          </div>
          {!workersQuery.data?.migrationRequired ? (
            <div className="flex flex-wrap items-center gap-1.5 text-[11.5px]">
              <span className="inline-flex items-center gap-1 text-muted-foreground">
                <Server className="size-3.5" />
                <span>在线节点 {aliveWorkers.length} 台</span>
              </span>
              {aliveWorkers.map((worker) => (
                <span
                  key={worker.id}
                  title={`节点ID：${worker.id}${worker.hostname ? `\n主机：${worker.hostname}` : ''}${worker.platform ? `\n系统：${worker.platform}` : ''}`}
                  className="inline-flex items-center gap-1.5 rounded-md border border-border/80 bg-background/70 px-2 py-0.5 text-[11px]"
                >
                  <span
                    className={
                      worker.status === 'busy'
                        ? 'size-1.5 rounded-full bg-sky-500 animate-pulse'
                        : 'size-1.5 rounded-full bg-emerald-500'
                    }
                  />
                  <span className="font-medium text-foreground">{worker.name}</span>
                  <span className="text-muted-foreground">{worker.status === 'busy' ? '执行中' : '空闲'}</span>
                </span>
              ))}
            </div>
          ) : null}
        </div>

        <motion.div
          className="cx-surface"
          initial={reduceMotion ? false : { opacity: 0, y: 6 }}
          animate={{ opacity: 1, y: 0 }}
          transition={ROW_IN}
        >
          {schedulesQuery.isPending ? (
            <div className="cx-skel-table" />
          ) : schedules.length > 0 ? (
            <table className="cx-table">
              <thead>
                <tr>
                  <th>启用</th>
                  <th>计划名称</th>
                  <th>账号范围与平台</th>
                  <th>触发频率与数据范围</th>
                  <th>下次执行</th>
                  <th>最近一次</th>
                  <th className="cx-right">操作</th>
                </tr>
              </thead>
              <tbody>
                {schedules.map((schedule, index) => {
                  const busy = actingId === schedule.id
                  const cadenceText = formatCadenceSummary(schedule.cadenceType, schedule.cadenceConfig)
                  const windowText = formatWindowSummary(schedule.windowMode, schedule.windowConfig)
                  return (
                    <motion.tr
                      key={schedule.id}
                      className="cx-row"
                      initial={reduceMotion ? false : { opacity: 0 }}
                      animate={{ opacity: 1 }}
                      transition={{ ...ROW_IN, delay: Math.min(index * ROW_STAGGER, 0.2) }}
                    >
                      <td data-label="启用">
                        <Switch
                          checked={schedule.enabled}
                          disabled={busy}
                          aria-label={schedule.enabled ? '停用周期计划' : '启用周期计划'}
                          onCheckedChange={(checked) => handleToggleEnabled(schedule, checked)}
                        />
                      </td>
                      <td data-label="计划名称">
                        <div className="flex flex-col gap-0.5">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <Link
                              to="/tasks/schedules/$scheduleId"
                              params={{ scheduleId: schedule.id }}
                              className={schedule.enabled ? 'font-medium text-foreground hover:text-primary hover:underline' : 'font-medium text-muted-foreground hover:text-foreground hover:underline'}
                            >
                              {schedule.name}
                            </Link>
                            {schedule.cadenceType === 'hourly' ? (
                              <span className="rounded bg-primary/10 px-1.5 py-0.5 text-[10.5px] font-medium text-primary">
                                独立监控页
                              </span>
                            ) : null}
                          </div>
                          <span className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
                            <span>{schedule.priority !== 100 ? `优先级 ${schedule.priority}` : '默认优先级'}</span>
                            {schedule.taskLimit > 0 ? <span>· 上限 {schedule.taskLimit}</span> : null}
                            {schedule.targetWorkerId ? (() => {
                              const live = workerMap.get(schedule.targetWorkerId) || schedule.targetWorker
                              const isAlive = Boolean(live?.alive)
                              return (
                                <span
                                  className={
                                    isAlive
                                      ? 'inline-flex items-center gap-1 rounded bg-emerald-500/10 px-1.5 py-0.5 text-[10.5px] font-medium text-emerald-700 dark:text-emerald-400'
                                      : 'inline-flex items-center gap-1 rounded bg-amber-500/15 px-1.5 py-0.5 text-[10.5px] font-medium text-amber-700 dark:text-amber-400'
                                  }
                                  title={isAlive ? `指定节点在线（${live?.status === 'busy' ? '执行中' : '空闲'}）` : '指定节点当前离线，任务将等待该节点上线后执行'}
                                >
                                  <span className={isAlive ? 'size-1.5 rounded-full bg-emerald-500' : 'size-1.5 rounded-full bg-amber-500'} />
                                  节点：{live?.name || schedule.targetWorkerId}
                                  {!isAlive ? '（离线）' : ''}
                                </span>
                              )
                            })() : null}
                            {schedule.cadenceType === 'hourly' ? <span>· 不平铺至日常任务列表</span> : null}
                          </span>
                        </div>
                      </td>
                      <td data-label="账号范围与平台">
                        <div className="flex flex-col gap-0.5">
                          <div className="flex flex-wrap items-center gap-1.5">
                            {schedule.accountMode === 'accounts' ? (
                              <span className="rounded bg-sky-500/12 px-1.5 py-0.5 text-[10.5px] font-medium text-sky-700 dark:text-sky-400">
                                指定账号
                              </span>
                            ) : null}
                            <span
                              className="max-w-[240px] truncate font-medium"
                              title={
                                schedule.accountMode === 'accounts'
                                  ? (schedule.selectedAccounts || []).map((a) => `${a.platformName}/${a.handle}`).join('\n')
                                  : scheduleScopeHeading(schedule)
                              }
                            >
                              {scheduleScopeHeading(schedule)}
                            </span>
                            {schedule.accountMode === 'category' && schedule.accountIds.length > 0 ? (
                              <span className="rounded bg-primary/10 px-1.5 py-0.5 text-[10px] font-medium text-primary">
                                +{schedule.accountIds.length} 追加
                              </span>
                            ) : null}
                            {schedule.accountMode === 'category' && schedule.excludedAccountIds.length > 0 ? (
                              <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-400">
                                -{schedule.excludedAccountIds.length} 排除
                              </span>
                            ) : null}
                          </div>
                          <span
                            className={
                              schedule.activeAccountCount > 0
                                ? 'text-[11.5px] text-muted-foreground'
                                : 'text-[11.5px] text-amber-600'
                            }
                          >
                            {platformScopeText(schedule, platformMap)}
                          </span>
                        </div>
                      </td>
                      <td data-label="触发频率与数据范围">
                        <div className="flex flex-col gap-0.5">
                          <span className="inline-flex items-center gap-1.5 font-medium">
                            <Repeat className="size-3 text-primary" />
                            <span>{cadenceText}</span>
                          </span>
                          <span className="text-[11.5px] text-muted-foreground">{windowText}</span>
                        </div>
                      </td>
                      <td data-label="下次执行">
                        {schedule.enabled && schedule.nextRunAt ? (
                          <div className="flex flex-col gap-0.5">
                            <span className="cx-window font-medium text-foreground">
                              {formatDateTime(schedule.nextRunAt)}
                            </span>
                            <span className="text-[11px] tabular-nums text-muted-foreground">
                              {schedule.nextWindowStart && schedule.nextWindowEnd
                                ? `${schedule.nextWindowStart} → ${schedule.nextWindowEnd}${schedule.nextWindowEndsAtRunTime ? ` ${formatClock(schedule.nextRunAt)}` : ''}`
                                : '起始日期未到，将跳过'}
                            </span>
                          </div>
                        ) : (
                          <span className="text-[12px] text-muted-foreground">已停用</span>
                        )}
                      </td>
                      <td data-label="最近一次">
                        {schedule.lastError ? (
                          <span className="flex flex-col gap-0.5">
                            <span className="text-[11.5px] text-amber-600" title={schedule.lastError}>
                              跳过：{schedule.lastError}
                            </span>
                            {schedule.lastTriggeredAt ? (
                              <span className="text-[11px] text-muted-foreground">
                                {formatDateTime(schedule.lastTriggeredAt)}
                              </span>
                            ) : null}
                          </span>
                        ) : schedule.lastTriggeredAt ? (
                          <div className="flex flex-col gap-0.5">
                            <span className="cx-window">{formatDateTime(schedule.lastTriggeredAt)}</span>
                            <span className="text-[11px] text-muted-foreground">
                              生成 {schedule.lastTaskCount} 个任务
                              {schedule.cadenceType === 'hourly' ? (
                                <>
                                  {' · '}
                                  <Link
                                    className="cx-link"
                                    to="/tasks/schedules/$scheduleId"
                                    params={{ scheduleId: schedule.id }}
                                  >
                                    查看记录
                                  </Link>
                                </>
                              ) : schedule.lastRunDate ? (
                                <>
                                  {' · '}
                                  <Link
                                    className="cx-link"
                                    to="/tasks"
                                    search={{ date: schedule.lastRunDate }}
                                  >
                                    查看当天
                                  </Link>
                                </>
                              ) : null}
                            </span>
                          </div>
                        ) : (
                          <span className="text-[12px] text-muted-foreground">尚未触发</span>
                        )}
                      </td>
                      <td data-label="操作" className="cx-right">
                        <div className="cx-row-actions">
                          <Link
                            to="/tasks/schedules/$scheduleId"
                            params={{ scheduleId: schedule.id }}
                            className="cx-link"
                            title="按抓取轮次查看聚合状态与导出合并 Excel"
                          >
                            <Activity className="size-3.5" />
                            监控记录
                          </Link>
                          <TriggerScheduleButton
                            schedule={schedule}
                            onTrigger={handleTrigger}
                            busy={busy}
                          />
                          <button
                            type="button"
                            className="cx-link"
                            disabled={busy}
                            onClick={() => {
                              setCreateOpen(false)
                              setEditing(schedule)
                            }}
                          >
                            <Pencil className="size-3.5" />
                            编辑
                          </button>
                          <DeleteScheduleButton
                            schedule={schedule}
                            onDelete={handleDelete}
                            busy={busy}
                          />
                        </div>
                      </td>
                    </motion.tr>
                  )
                })}
              </tbody>
            </table>
          ) : (
            <div className="cx-empty">
              <span className="cx-empty-icon">
                <CalendarClock className="size-4" strokeWidth={1.7} />
              </span>
              <div className="cx-empty-body">
                <p className="cx-empty-title">还没有周期计划</p>
                <p className="cx-empty-hint">
                  点击右上角「新建周期计划」，配置每小时、每天、每周或每月规则，到点后会自动生成抓取任务。
                </p>
              </div>
            </div>
          )}
        </motion.div>
      </section>

      <ScheduleDialog
        open={createOpen || editing !== null}
        schedule={editing}
        onOpenChange={(open) => {
          if (!open) {
            setCreateOpen(false)
            setEditing(null)
          }
        }}
        platforms={platformsQuery.data?.platforms ?? []}
        accountTypes={accountTypesQuery.data?.accountTypes ?? []}
        platformCounts={accountTypesQuery.data?.platformCounts ?? NO_PLATFORM_COUNTS}
        onSaved={handleSaved}
      />
    </ConsolePage>
  )
}
