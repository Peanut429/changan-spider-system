import { useQuery, useQueryClient } from '@tanstack/react-query'
import { createFileRoute, Link, useNavigate } from '@tanstack/react-router'
import {
  Activity,
  AlertTriangle,
  ArrowLeft,
  CalendarDays,
  ChevronDown,
  ChevronRight,
  Download,
  ExternalLink,
  FileSpreadsheet,
  LoaderCircle,
  Pencil,
  Play,
  RefreshCw,
  Repeat,
} from 'lucide-react'
import { format } from 'date-fns'
import { zhCN } from 'date-fns/locale'
import { motion, useReducedMotion } from 'motion/react'
import { Fragment, useEffect, useMemo, useState } from 'react'
import { toast } from 'sonner'
import { formatCadenceSummary, formatWindowSummary } from '@changan/db/schedule-calc'

import {
  getAccountTypes,
  getPlatforms,
  getScheduleBatches,
  getScheduleExport,
  setScheduleEnabled,
  triggerSchedule,
} from '@/lib/api'
import { downloadScheduleExcel } from '@/lib/export-schedule'
import { dateFromKey, dateKeyFromDate, formatClock, formatDateTime, formatNumber, formatWindow, todayKey } from '@/lib/format'
import type { ScheduleBatch, ScheduleBatchTask } from '@/lib/types'
import { cn } from '@/lib/utils'
import { ConsoleBar } from '@/components/console/console-bar'
import { ConsolePage } from '@/components/console/console-page'
import { ROW_IN, ROW_STAGGER } from '@/components/console/motion'
import { PlatformMark } from '@/components/platform-mark'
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
import { Calendar } from '@/components/ui/calendar'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Switch } from '@/components/ui/switch'
import '@/components/console/console.css'

type ScheduleDetailSearch = { date?: string }

const NO_PLATFORM_COUNTS: Record<string, Record<string, number>> = {}

export const Route = createFileRoute('/tasks/schedules_/$scheduleId')({
  validateSearch: (search: Record<string, unknown>): ScheduleDetailSearch => {
    const date = typeof search.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(search.date)
      ? search.date
      : undefined
    return date ? { date } : {}
  },
  component: ScheduleMonitorPage,
})

type StatusTone = 'running' | 'ok' | 'fail' | 'idle' | 'queue'

function batchStatusMeta(batch: ScheduleBatch): { label: string; tone: StatusTone; detail: string } {
  if (batch.status === 'running') {
    return {
      label: '抓取中',
      tone: 'running',
      detail: `${batch.completedPlatformCount}/${batch.platformCount} 平台已完成`,
    }
  }
  if (batch.status === 'pending') {
    return {
      label: '排队中',
      tone: 'queue',
      detail: `${batch.platformCount} 个平台等待执行`,
    }
  }
  if (batch.status === 'paused') {
    return { label: '已暂停', tone: 'idle', detail: '含已暂停任务' }
  }
  if (batch.status === 'cancelled') {
    return { label: '已取消', tone: 'idle', detail: '未执行' }
  }
  if (batch.status === 'failed') {
    return { label: '失败', tone: 'fail', detail: `${batch.failedAccounts} 个账号失败` }
  }
  if (batch.status === 'partial_failed') {
    return { label: '部分失败', tone: 'fail', detail: `${batch.failedAccounts} 个账号失败` }
  }
  return {
    label: '已完成',
    tone: 'ok',
    detail: durationText(batch.startedAt, batch.finishedAt),
  }
}

function durationText(startedAt: string | null, finishedAt: string | null): string {
  if (!startedAt) return '已完成'
  const start = new Date(startedAt).getTime()
  const end = finishedAt ? new Date(finishedAt).getTime() : Date.now()
  if (Number.isNaN(start) || Number.isNaN(end)) return '已完成'
  const seconds = Math.max(0, Math.round((end - start) / 1000))
  if (seconds < 60) return `用时 ${seconds} 秒`
  const minutes = Math.floor(seconds / 60)
  const restSec = seconds % 60
  if (minutes < 60) return restSec > 0 ? `用时 ${minutes} 分 ${restSec} 秒` : `用时 ${minutes} 分`
  const hours = Math.floor(minutes / 60)
  return `用时 ${hours} 小时 ${minutes % 60} 分`
}

function platformChipTone(task: ScheduleBatchTask): string {
  if (task.status === 'running') {
    return 'border-sky-500/45 bg-sky-500/10 text-sky-600 dark:text-sky-400'
  }
  if (task.status === 'pending') {
    return 'border-border bg-muted/40 text-muted-foreground'
  }
  if (task.status === 'paused' || task.status === 'cancelled') {
    return 'border-border bg-muted/30 text-muted-foreground opacity-70'
  }
  if (task.status === 'failed' || task.runStatus === 'partial_failed' || task.failedAccounts > 0) {
    return 'border-destructive/45 bg-destructive/10 text-destructive'
  }
  return 'border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400'
}

function taskStatusLabel(task: ScheduleBatchTask): string {
  if (task.status === 'running') return '运行中'
  if (task.status === 'pending') return '待执行'
  if (task.status === 'paused') return '已暂停'
  if (task.status === 'cancelled') return '已取消'
  if (task.status === 'failed' || task.runStatus === 'partial_failed') {
    return task.successAccounts > 0 ? '部分失败' : '失败'
  }
  return '成功'
}

function batchWindowText(batch: ScheduleBatch): string {
  if (batch.windowSince && batch.windowUntil) {
    return formatWindow(batch.windowSince, batch.windowUntil)
  }
  return '—'
}

function ScheduleMonitorPage() {
  const { scheduleId } = Route.useParams()
  const { date } = Route.useSearch()
  const navigate = useNavigate({ from: '/tasks/schedules/$scheduleId' })
  const queryClient = useQueryClient()
  const reduceMotion = useReducedMotion()

  const [calendarOpen, setCalendarOpen] = useState(false)
  const [editOpen, setEditOpen] = useState(false)
  const [expandedBatchKey, setExpandedBatchKey] = useState<string | null>(null)
  const [toggling, setToggling] = useState(false)
  const [triggering, setTriggering] = useState(false)
  const [exportingKey, setExportingKey] = useState<string | null>(null)

  const batchesQuery = useQuery({
    queryKey: ['schedule-batches', scheduleId, date || 'all'],
    queryFn: () => getScheduleBatches(scheduleId, { date }),
    refetchInterval: (current) => {
      const data = current.state.data
      if (!data) return false
      const hasLive = data.batches.some((b) => b.status === 'running' || b.status === 'pending')
      return hasLive ? 8000 : false
    },
  })
  const platformsQuery = useQuery({ queryKey: ['platforms'], queryFn: getPlatforms })
  const accountTypesQuery = useQuery({ queryKey: ['account-types'], queryFn: getAccountTypes })

  useEffect(() => {
    document.documentElement.classList.add('cx-page')
    return () => document.documentElement.classList.remove('cx-page')
  }, [])

  const schedule = batchesQuery.data?.schedule ?? null
  const batches = batchesQuery.data?.batches ?? []
  const availableDates = batchesQuery.data?.availableDates ?? []
  const selectedDateObj = useMemo(() => (date ? dateFromKey(date) : undefined), [date])

  const setDateFilter = (nextDate?: string) => {
    setCalendarOpen(false)
    void navigate({
      search: nextDate ? { date: nextDate } : {},
    })
  }

  const handleToggleEnabled = async (nextEnabled: boolean) => {
    if (!schedule) return
    setToggling(true)
    try {
      await setScheduleEnabled(schedule.id, nextEnabled)
      toast.success(nextEnabled ? `已启用「${schedule.name}」` : `已停用「${schedule.name}」，不再生成新轮次`)
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['schedule-batches', scheduleId] }),
        queryClient.invalidateQueries({ queryKey: ['schedules'] }),
      ])
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '更新状态失败')
    } finally {
      setToggling(false)
    }
  }

  const handleTrigger = async () => {
    if (!schedule) return
    setTriggering(true)
    try {
      const res = await triggerSchedule(schedule.id)
      const endText = res.result.endsAtRunTime && res.result.windowEndTsMs
        ? `${res.result.windowEnd} ${formatClock(new Date(res.result.windowEndTsMs).toISOString())}`
        : res.result.windowEnd
      toast.success(`已生成新一轮 ${res.result.taskIds.length} 个平台任务（${res.result.windowStart} ~ ${endText}）`)
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['schedule-batches', scheduleId] }),
        queryClient.invalidateQueries({ queryKey: ['schedules'] }),
      ])
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '立即执行失败')
    } finally {
      setTriggering(false)
    }
  }

  const handleExportBatch = async (batch: ScheduleBatch) => {
    if (!schedule) return
    const key = `batch:${batch.batchKey}`
    setExportingKey(key)
    try {
      const data = await getScheduleExport(schedule.id, { mode: 'batch', batchKey: batch.batchKey })
      if (!data.accounts.length && !data.contents.length) {
        toast.info('该轮次暂无已抓取的账号或帖子数据')
        return
      }
      await downloadScheduleExcel(data)
      toast.success(`已导出本轮数据（${data.accounts.length} 条账号 · ${data.contents.length} 条帖子）`)
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '导出失败')
    } finally {
      setExportingKey(null)
    }
  }

  const handleExportSummary = async (scope: 'date' | 'all') => {
    if (!schedule) return
    const targetDate = scope === 'date' ? (date || todayKey()) : undefined
    const key = scope === 'date' ? `summary:${targetDate}` : 'summary:all'
    setExportingKey(key)
    try {
      const data = await getScheduleExport(schedule.id, {
        mode: 'summary',
        date: targetDate,
      })
      if (!data.accounts.length && !data.contents.length) {
        toast.info(targetDate ? `${targetDate} 暂无已抓取数据` : '当前计划暂无已抓取数据')
        return
      }
      await downloadScheduleExcel(data)
      toast.success(
        `已导出多轮汇总（${data.batchCount} 轮 · ${data.accounts.length} 条账号快照 · ${data.contents.length} 条帖子快照）`,
      )
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '汇总导出失败')
    } finally {
      setExportingKey(null)
    }
  }

  const cadenceText = schedule ? formatCadenceSummary(schedule.cadenceType, schedule.cadenceConfig) : ''
  const windowText = schedule ? formatWindowSummary(schedule.windowMode, schedule.windowConfig) : ''
  const latestBatch = batches[0] ?? null

  return (
    <ConsolePage>
      <ConsoleBar
        title={schedule ? schedule.name : '周期计划监控记录'}
        description={
          schedule
            ? `${schedule.scopeSummary || schedule.accountType || '—'} · ${cadenceText} · ${windowText}`
            : '按抓取轮次聚合查看多平台执行状态与合并导出数据。'
        }
      >
        <Button variant="outline" asChild className="gap-1.5">
          <Link to="/tasks/schedules">
            <ArrowLeft className="size-3.5" />
            返回周期计划
          </Link>
        </Button>

        {schedule ? (
          <>
            <div className="flex items-center gap-2 rounded-md border border-border bg-background/60 px-2.5 py-1.5">
              <Switch
                checked={schedule.enabled}
                disabled={toggling}
                aria-label={schedule.enabled ? '停用周期计划' : '启用周期计划'}
                onCheckedChange={handleToggleEnabled}
              />
              <span className="text-[12px] font-medium">
                {schedule.enabled ? '运行中' : '已停用'}
              </span>
            </div>

            <AlertDialog>
              <AlertDialogTrigger asChild>
                <Button variant="outline" className="gap-1.5" disabled={triggering}>
                  {triggering ? <LoaderCircle className="size-3.5 animate-spin" /> : <Play className="size-3.5" />}
                  立即抓一轮
                </Button>
              </AlertDialogTrigger>
              <AlertDialogContent className="cx-portal">
                <AlertDialogHeader>
                  <AlertDialogTitle>立即抓取一轮「{schedule.name}」？</AlertDialogTitle>
                  <AlertDialogDescription>
                    将按当前窗口规则「{windowText}」立即为 {schedule.activePlatformCount} 个平台（{schedule.activeAccountCount} 个账号）生成一轮抓取任务，不影响原有定时间隔。
                  </AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                  <AlertDialogCancel>取消</AlertDialogCancel>
                  <AlertDialogAction onClick={handleTrigger}>立即生成任务</AlertDialogAction>
                </AlertDialogFooter>
              </AlertDialogContent>
            </AlertDialog>

            <Button variant="outline" className="gap-1.5" onClick={() => setEditOpen(true)}>
              <Pencil className="size-3.5" />
              编辑规则
            </Button>
          </>
        ) : null}

        <Button
          variant="outline"
          size="icon"
          aria-label="刷新"
          onClick={() => void batchesQuery.refetch()}
        >
          <RefreshCw className={batchesQuery.isFetching ? 'size-4 animate-spin' : 'size-4'} />
        </Button>
      </ConsoleBar>

      {batchesQuery.isError ? (
        <div className="cx-error">
          <p>监控记录加载失败：{batchesQuery.error.message}</p>
          <Button variant="outline" size="sm" onClick={() => batchesQuery.refetch()}>重试</Button>
        </div>
      ) : null}

      {schedule ? (
        <>
          {/* 顶部概览信息 */}
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <div className="cx-surface flex flex-col gap-1 p-3.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] text-muted-foreground">监控范围</span>
                {(schedule.selectedAccounts?.length || schedule.excludedAccounts?.length) ? (
                  <Popover>
                    <PopoverTrigger asChild>
                      <button
                        type="button"
                        className="text-[11px] text-primary hover:underline"
                      >
                        查看指定账号
                      </button>
                    </PopoverTrigger>
                    <PopoverContent align="start" className="cx-portal w-80 p-3">
                      <div className="grid gap-2">
                        {schedule.selectedAccounts.length > 0 ? (
                          <div className="grid gap-1">
                            <div className="text-[11.5px] font-medium text-foreground">
                              {schedule.accountMode === 'accounts'
                                ? `已指定账号（${schedule.selectedAccounts.length}）`
                                : `额外追加账号（${schedule.selectedAccounts.length}）`}
                            </div>
                            <div className="max-h-44 divide-y divide-border/60 overflow-y-auto rounded border border-border/70">
                              {schedule.selectedAccounts.map((acc) => (
                                <div key={acc.id} className="flex items-center gap-2 px-2 py-1 text-[11.5px]">
                                  <PlatformMark code={acc.platformCode} name={acc.platformName} size="sm" />
                                  <span className={cn('min-w-0 flex-1 truncate', !acc.active && 'text-muted-foreground line-through')}>
                                    {acc.handle}
                                  </span>
                                  {!acc.active ? (
                                    <span className="shrink-0 text-[10px] text-amber-600">已停用</span>
                                  ) : null}
                                </div>
                              ))}
                            </div>
                          </div>
                        ) : null}
                        {schedule.excludedAccounts.length > 0 ? (
                          <div className="grid gap-1">
                            <div className="text-[11.5px] font-medium text-amber-700 dark:text-amber-400">
                              已排除账号（{schedule.excludedAccounts.length}）
                            </div>
                            <div className="max-h-36 divide-y divide-border/60 overflow-y-auto rounded border border-border/70">
                              {schedule.excludedAccounts.map((acc) => (
                                <div key={acc.id} className="flex items-center gap-2 px-2 py-1 text-[11.5px]">
                                  <PlatformMark code={acc.platformCode} name={acc.platformName} size="sm" />
                                  <span className="min-w-0 flex-1 truncate">{acc.handle}</span>
                                </div>
                              ))}
                            </div>
                          </div>
                        ) : null}
                      </div>
                    </PopoverContent>
                  </Popover>
                ) : null}
              </div>
              <span className="text-[15px] font-semibold tabular-nums text-foreground">
                {schedule.activePlatformCount} 平台 · {schedule.activeAccountCount} 账号
              </span>
              <span className="truncate text-[11.5px] text-muted-foreground" title={schedule.scopeSummary}>
                {schedule.accountMode === 'accounts'
                  ? `指定账号（共选 ${schedule.accountIds.length} 个${schedule.inactiveSelectedCount > 0 ? `，${schedule.inactiveSelectedCount} 已停用` : ''}）· 优先级 ${schedule.priority}`
                  : `分组「${(schedule.accountTypes?.length ? schedule.accountTypes.join('、') : schedule.accountType) || '—'}」${
                      schedule.accountIds.length || schedule.excludedAccountIds.length
                        ? ` (${[
                            schedule.accountIds.length ? `+${schedule.accountIds.length}` : '',
                            schedule.excludedAccountIds.length ? `-${schedule.excludedAccountIds.length}` : '',
                          ].filter(Boolean).join(' / ')})`
                        : ''
                    } · 优先级 ${schedule.priority}`}
                {schedule.targetWorkerId
                  ? ` · 节点「${schedule.targetWorker?.name || schedule.targetWorkerId}」${schedule.targetWorker?.alive ? '（在线）' : '（离线）'}`
                  : ''}
              </span>
            </div>

            <div className="cx-surface flex flex-col gap-1 p-3.5">
              <span className="text-[11px] text-muted-foreground">下次自动触发</span>
              <span className="text-[15px] font-semibold tabular-nums text-foreground">
                {schedule.enabled && schedule.nextRunAt ? formatDateTime(schedule.nextRunAt) : '已停用'}
              </span>
              <span className="text-[11.5px] text-muted-foreground">
                {schedule.enabled && schedule.nextWindowStart && schedule.nextWindowEnd
                  ? `窗口 ${schedule.nextWindowStart} → ${schedule.nextWindowEnd}${schedule.nextWindowEndsAtRunTime && schedule.nextRunAt ? ` ${formatClock(schedule.nextRunAt)}` : ''}`
                  : '需要结束时直接关闭右上角开关即可'}
              </span>
            </div>

            <div className="cx-surface flex flex-col gap-1 p-3.5">
              <span className="text-[11px] text-muted-foreground">
                {date ? `${date} 轮次` : '当前显示轮次'}
              </span>
              <span className="text-[15px] font-semibold tabular-nums text-foreground">
                {batches.length} 轮
              </span>
              <span className="text-[11.5px] text-muted-foreground">
                {latestBatch
                  ? `最新 ${latestBatch.batchLabel} · ${latestBatch.successAccounts}/${latestBatch.totalAccounts} 账号`
                  : '暂无抓取记录'}
              </span>
            </div>

            <div className="cx-surface flex flex-col justify-between gap-2 p-3.5">
              <span className="text-[11px] text-muted-foreground">多轮趋势汇总导出（含抓取轮次列）</span>
              <div className="flex flex-wrap items-center gap-1.5">
                {date ? (
                  <Button
                    size="sm"
                    variant="default"
                    className="h-7 gap-1.5 px-2.5 text-[12px]"
                    disabled={Boolean(exportingKey) || batches.length === 0}
                    onClick={() => handleExportSummary('date')}
                  >
                    {exportingKey === `summary:${date}` ? (
                      <LoaderCircle className="size-3.5 animate-spin" />
                    ) : (
                      <FileSpreadsheet className="size-3.5" />
                    )}
                    导出 {date.slice(5)} 汇总
                  </Button>
                ) : null}
                <Button
                  size="sm"
                  variant={date ? 'outline' : 'default'}
                  className="h-7 gap-1.5 px-2.5 text-[12px]"
                  disabled={Boolean(exportingKey) || availableDates.length === 0}
                  onClick={() => handleExportSummary('all')}
                >
                  {exportingKey === 'summary:all' ? (
                    <LoaderCircle className="size-3.5 animate-spin" />
                  ) : (
                    <FileSpreadsheet className="size-3.5" />
                  )}
                  导出全部轮次汇总
                </Button>
              </div>
            </div>
          </div>

          {schedule.lastError ? (
            <div className="flex items-center gap-2 rounded-md border border-amber-500/35 bg-amber-500/10 px-3.5 py-2 text-[12px] text-amber-700 dark:text-amber-400">
              <AlertTriangle className="size-4 shrink-0" />
              <span>最近一次调度提示：{schedule.lastError}</span>
            </div>
          ) : null}

          <section className="cx-section">
            <div className="cx-section-head flex-wrap gap-2">
              <div className="flex items-center gap-2">
                <h2 className="cx-h2">抓取轮次</h2>
                <span className="cx-count">
                  {date ? `${date} 共 ${batches.length} 轮` : `最近 ${batches.length} 轮`}
                </span>
              </div>

              {/* 日期筛选栏 */}
              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => setDateFilter(undefined)}
                  className={cn(
                    'rounded-md border px-2.5 py-1 text-[12px] font-medium transition-colors',
                    !date
                      ? 'border-primary/50 bg-primary/10 text-primary'
                      : 'border-border text-muted-foreground hover:text-foreground',
                  )}
                >
                  全部最近
                </button>
                {availableDates.slice(0, 5).map((day) => (
                  <button
                    key={day}
                    type="button"
                    onClick={() => setDateFilter(day)}
                    className={cn(
                      'rounded-md border px-2.5 py-1 text-[12px] tabular-nums transition-colors',
                      date === day
                        ? 'border-primary/50 bg-primary/10 font-medium text-primary'
                        : 'border-border text-muted-foreground hover:text-foreground',
                    )}
                  >
                    {day === todayKey() ? `今天 (${day.slice(5)})` : day.slice(5)}
                  </button>
                ))}
                <Popover open={calendarOpen} onOpenChange={setCalendarOpen}>
                  <PopoverTrigger asChild>
                    <Button variant="outline" size="sm" className="h-7 gap-1.5 px-2.5 text-[12px] font-normal">
                      <CalendarDays className="size-3.5 text-muted-foreground" />
                      <span>{date ? format(dateFromKey(date), 'M月d日', { locale: zhCN }) : '按日期'}</span>
                    </Button>
                  </PopoverTrigger>
                  <PopoverContent align="end" className="cx-portal w-auto p-0">
                    <Calendar
                      mode="single"
                      selected={selectedDateObj}
                      onSelect={(next) => {
                        if (next) setDateFilter(dateKeyFromDate(next))
                      }}
                      locale={zhCN}
                    />
                  </PopoverContent>
                </Popover>
              </div>
            </div>

            {schedule.cadenceType === 'hourly' ? (
              <p className="mb-2 text-[11.5px] text-muted-foreground">
                每小时监控任务已从日常「任务数据」列表隐藏，按轮次聚合在此展示。点击任意平台标签可进入单任务详情排查报错或补跑失败账号；每行可一键合并导出该轮全部平台数据。
              </p>
            ) : null}

            <motion.div
              className="cx-surface"
              initial={reduceMotion ? false : { opacity: 0, y: 6 }}
              animate={{ opacity: 1, y: 0 }}
              transition={ROW_IN}
            >
              {batchesQuery.isPending ? (
                <div className="cx-skel-table" />
              ) : batches.length > 0 ? (
                <table className="cx-table">
                  <thead>
                    <tr>
                      <th style={{ width: 28 }} aria-label="展开" />
                      <th>轮次时间</th>
                      <th>抓取窗口</th>
                      <th className="cx-num">账号覆盖</th>
                      <th className="cx-num">帖子数</th>
                      <th>平台状态（点击进明细）</th>
                      <th>状态</th>
                      <th className="cx-right">操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {batches.map((batch, index) => {
                      const expanded = expandedBatchKey === batch.batchKey
                      const meta = batchStatusMeta(batch)
                      const isExportingThis = exportingKey === `batch:${batch.batchKey}`
                      return (
                        <Fragment key={batch.batchKey}>
                          <motion.tr
                            className="cx-row"
                            initial={reduceMotion ? false : { opacity: 0 }}
                            animate={{ opacity: 1 }}
                            transition={{ ...ROW_IN, delay: Math.min(index * ROW_STAGGER, 0.2) }}
                          >
                            <td>
                              <button
                                type="button"
                                className="flex size-6 items-center justify-center rounded text-muted-foreground hover:bg-muted/60 hover:text-foreground"
                                aria-label={expanded ? '收起平台明细' : '展开平台明细'}
                                onClick={() => setExpandedBatchKey(expanded ? null : batch.batchKey)}
                              >
                                {expanded ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
                              </button>
                            </td>
                            <td data-label="轮次时间">
                              <div className="flex items-center gap-1.5">
                                <span className="font-medium tabular-nums text-foreground">{batch.batchLabel}</span>
                                <span
                                  className={cn(
                                    'rounded px-1.5 py-0.5 text-[10px] font-medium',
                                    batch.triggerMode === 'manual'
                                      ? 'bg-amber-500/12 text-amber-700 dark:text-amber-400'
                                      : 'bg-muted text-muted-foreground',
                                  )}
                                >
                                  {batch.triggerMode === 'manual' ? '手动' : '定时'}
                                </span>
                              </div>
                            </td>
                            <td data-label="抓取窗口">
                              <span className="cx-window">{batchWindowText(batch)}</span>
                            </td>
                            <td data-label="账号覆盖" className="cx-num tabular-nums">
                              <span className={batch.failedAccounts > 0 ? 'font-medium text-destructive' : 'font-medium text-foreground'}>
                                {batch.successAccounts}/{batch.totalAccounts}
                              </span>
                              {batch.failedAccounts > 0 ? (
                                <span className="ml-1 text-[11px] text-destructive">({batch.failedAccounts}失败)</span>
                              ) : null}
                            </td>
                            <td data-label="帖子数" className="cx-num tabular-nums">
                              {formatNumber(batch.contentCount)}
                            </td>
                            <td data-label="平台状态">
                              <div className="flex flex-wrap items-center gap-1">
                                {batch.tasks.map((task) => (
                                  <Link
                                    key={task.id}
                                    to="/tasks/$taskId"
                                    params={{ taskId: task.id }}
                                    search={{ date: batch.date }}
                                    title={`${task.platformName}：${taskStatusLabel(task)}（${task.successAccounts}/${task.totalAccounts} 账号 · ${task.contentCount} 帖子）${task.lastError ? `\n错误：${task.lastError}` : ''}`}
                                    className={cn(
                                      'inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[11px] font-medium tabular-nums transition-opacity hover:opacity-80',
                                      platformChipTone(task),
                                    )}
                                  >
                                    <span>{task.platformName}</span>
                                    <span>{task.successAccounts}/{task.totalAccounts}</span>
                                  </Link>
                                ))}
                              </div>
                            </td>
                            <td data-label="状态">
                              <span className="cx-run" data-tone={meta.tone}>
                                <span className="cx-run-label">{meta.label}</span>
                                <span className="cx-run-detail">{meta.detail}</span>
                              </span>
                            </td>
                            <td data-label="操作" className="cx-right">
                              <div className="cx-row-actions">
                                <button
                                  type="button"
                                  className="cx-link disabled:opacity-50"
                                  disabled={Boolean(exportingKey)}
                                  title="合并导出本轮次所有平台的账号与帖子数据 Excel"
                                  onClick={() => handleExportBatch(batch)}
                                >
                                  {isExportingThis ? (
                                    <LoaderCircle className="size-3.5 animate-spin" />
                                  ) : (
                                    <Download className="size-3.5" />
                                  )}
                                  导出本轮
                                </button>
                              </div>
                            </td>
                          </motion.tr>

                          {expanded ? (
                            <tr className="bg-muted/20">
                              <td colSpan={8} className="p-0">
                                <div className="border-t border-border/60 px-6 py-3">
                                  <div className="grid gap-1.5">
                                    {batch.tasks.map((task) => (
                                      <div
                                        key={task.id}
                                        className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-border/70 bg-background/80 px-3 py-2 text-[12px]"
                                      >
                                        <div className="flex items-center gap-2.5">
                                          <PlatformMark code={task.platformCode} name={task.platformName} size="sm" />
                                          <span className="font-medium text-foreground">{task.platformName}</span>
                                          <span className={cn('rounded border px-1.5 py-0.5 text-[11px]', platformChipTone(task))}>
                                            {taskStatusLabel(task)}
                                          </span>
                                          <span className="tabular-nums text-muted-foreground">
                                            账号 {task.successAccounts}/{task.totalAccounts}
                                            {task.failedAccounts > 0 ? `（${task.failedAccounts} 失败）` : ''}
                                            {' · '}帖子 {formatNumber(task.contentCount)}
                                          </span>
                                          {task.runStartedAt ? (
                                            <span className="tabular-nums text-muted-foreground">
                                              {formatClock(task.runStartedAt)}
                                              {task.runFinishedAt ? ` → ${formatClock(task.runFinishedAt)}` : ' → 进行中'}
                                            </span>
                                          ) : null}
                                        </div>
                                        <div className="flex items-center gap-3">
                                          {task.lastError ? (
                                            <span className="max-w-[320px] truncate text-[11.5px] text-destructive" title={task.lastError}>
                                              {task.lastError}
                                            </span>
                                          ) : null}
                                          <Link
                                            to="/tasks/$taskId"
                                            params={{ taskId: task.id }}
                                            search={{ date: batch.date }}
                                            className="cx-link text-[12px]"
                                          >
                                            <span>查看详情 / 补跑</span>
                                            <ExternalLink className="size-3" />
                                          </Link>
                                        </div>
                                      </div>
                                    ))}
                                  </div>
                                </div>
                              </td>
                            </tr>
                          ) : null}
                        </Fragment>
                      )
                    })}
                  </tbody>
                </table>
              ) : (
                <div className="cx-empty">
                  <span className="cx-empty-icon">
                    {schedule.cadenceType === 'hourly'
                      ? <Activity className="size-4" strokeWidth={1.7} />
                      : <Repeat className="size-4" strokeWidth={1.7} />}
                  </span>
                  <div className="cx-empty-body">
                    <p className="cx-empty-title">{date ? `${date} 暂无抓取轮次` : '还没有抓取记录'}</p>
                    <p className="cx-empty-hint">
                      {date
                        ? '可以切换其他日期，或点击「全部最近」查看历史轮次。'
                        : '计划到点后会自动生成抓取轮次，也可以点击右上角「立即抓一轮」马上试跑。'}
                    </p>
                  </div>
                </div>
              )}
            </motion.div>
          </section>

          <ScheduleDialog
            open={editOpen}
            schedule={schedule}
            onOpenChange={setEditOpen}
            platforms={platformsQuery.data?.platforms ?? []}
            accountTypes={accountTypesQuery.data?.accountTypes ?? []}
            platformCounts={accountTypesQuery.data?.platformCounts ?? NO_PLATFORM_COUNTS}
            onSaved={() => {
              void Promise.all([
                queryClient.invalidateQueries({ queryKey: ['schedule-batches', scheduleId] }),
                queryClient.invalidateQueries({ queryKey: ['schedules'] }),
              ])
            }}
          />
        </>
      ) : batchesQuery.isPending ? (
        <div className="cx-skel-table" />
      ) : null}
    </ConsolePage>
  )
}
