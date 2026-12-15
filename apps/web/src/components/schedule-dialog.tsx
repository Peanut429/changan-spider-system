import { useCallback, useEffect, useMemo, useState } from 'react'
import { AlertTriangle, CalendarClock, Check, LoaderCircle, Pencil, Plus, Sparkles } from 'lucide-react'
import { toast } from 'sonner'
import {
  buildDefaultScheduleName,
  isoWeekdayOfDateKey,
  previewScheduleOccurrences,
  resolveEndOffsetDays,
  type ScheduleCadenceType,
  type SchedulePlatformMode,
  type ScheduleWindowMode,
} from '@changan/db/schedule-calc'

import { createSchedule, updateSchedule } from '@/lib/api'
import { formatClock } from '@/lib/format'
import type { Platform, ScheduleInput, TaskSchedule } from '@/lib/types'
import { cn } from '@/lib/utils'
import { PlatformMark } from '@/components/platform-mark'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'

const WEEKDAYS = [
  { value: 1, label: '周一' },
  { value: 2, label: '周二' },
  { value: 3, label: '周三' },
  { value: 4, label: '周四' },
  { value: 5, label: '周五' },
  { value: 6, label: '周六' },
  { value: 7, label: '周日' },
] as const

const MONTH_DAYS = Array.from({ length: 31 }, (_, i) => i + 1)

const ROLLING_PRESETS = [7, 14, 30, 90] as const
const END_DAYS_AGO_PRESETS = [2, 3, 7] as const
const HOURLY_INTERVAL_PRESETS = [1, 2, 4, 6] as const

type EndDatePreset = 'today' | 'yesterday' | 'days_ago'

const WEEKDAY_NAME: Record<number, string> = {
  1: '周一',
  2: '周二',
  3: '周三',
  4: '周四',
  5: '周五',
  6: '周六',
  7: '周日',
}

type ScenarioPreset = {
  id: string
  label: string
  hint: string
  cadenceType: ScheduleCadenceType
  time?: string
  intervalHours?: number
  minute?: number
  weekdays?: number[]
  monthDays?: number[]
  windowMode: ScheduleWindowMode
  startDate?: string
  days?: number
  endOffsetDays?: number
  priority?: number
}

const SCENARIO_PRESETS: ScenarioPreset[] = [
  {
    id: 'hourly-monitor',
    label: '每小时监控',
    hint: '每小时整点抓至当前时间',
    cadenceType: 'hourly',
    intervalHours: 1,
    minute: 0,
    windowMode: 'fixed_start',
    startDate: '2026-12-12',
    endOffsetDays: 0,
    priority: 10,
  },
  {
    id: 'hq-daily',
    label: '每日累计',
    hint: '每天跑 2026-01-01 至昨天',
    cadenceType: 'daily',
    time: '09:00',
    windowMode: 'fixed_start',
    startDate: '2026-01-01',
  },
  {
    id: 'rolling-90',
    label: '每日近 90 天',
    hint: '每天跑最近 90 天至昨天',
    cadenceType: 'daily',
    time: '09:00',
    windowMode: 'rolling_days',
    days: 90,
  },
  {
    id: 'weekly-7',
    label: '每周近 7 天',
    hint: '每周固定日跑近 7 天',
    cadenceType: 'weekly',
    time: '09:00',
    weekdays: [1],
    windowMode: 'rolling_days',
    days: 7,
  },
  {
    id: 'monthly-prev',
    label: '每月上自然月',
    hint: '每月 1 日跑上月整月',
    cadenceType: 'monthly',
    time: '09:00',
    monthDays: [1],
    windowMode: 'previous_month',
  },
]

export function ScheduleDialog({
  open,
  onOpenChange,
  platforms,
  accountTypes,
  platformCounts,
  schedule,
  onSaved,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  platforms: Platform[]
  accountTypes: string[]
  platformCounts: Record<string, Record<string, number>>
  schedule?: TaskSchedule | null
  onSaved: (schedule: TaskSchedule) => void
}) {
  const [name, setName] = useState('')
  const [accountType, setAccountType] = useState('')
  const [platformMode, setPlatformMode] = useState<SchedulePlatformMode>('all_active')
  const [platformIds, setPlatformIds] = useState<string[]>([])
  const [cadenceType, setCadenceType] = useState<ScheduleCadenceType>('daily')
  const [time, setTime] = useState('09:00')
  const [intervalHours, setIntervalHours] = useState('1')
  const [hourlyMinute, setHourlyMinute] = useState('0')
  const [weekdays, setWeekdays] = useState<number[]>([1])
  const [monthDays, setMonthDays] = useState<number[]>([1])
  const [windowMode, setWindowMode] = useState<ScheduleWindowMode>('fixed_start')
  const [startDate, setStartDate] = useState('2026-01-01')
  const [rollingDays, setRollingDays] = useState('90')
  const [endPreset, setEndPreset] = useState<EndDatePreset>('yesterday')
  const [endDaysAgo, setEndDaysAgo] = useState('2')
  const [taskLimit, setTaskLimit] = useState('0')
  const [priority, setPriority] = useState('100')
  const [saving, setSaving] = useState(false)

  const supportedPlatformIds = useCallback(
    (type: string) => {
      const counts = platformCounts[type] || {}
      return platforms
        .filter((platform) => (counts[platform.id] || 0) > 0)
        .map((platform) => platform.id)
    },
    [platformCounts, platforms],
  )

  useEffect(() => {
    if (!open) return

    if (schedule) {
      setName(schedule.name)
      setAccountType(schedule.accountType || '')
      setPlatformMode(schedule.platformMode)
      setPlatformIds(schedule.platformMode === 'selected'
        ? schedule.platformIds
        : supportedPlatformIds(schedule.accountType || ''))
      setCadenceType(schedule.cadenceType)
      setTime(schedule.cadenceConfig.time || '09:00')
      setIntervalHours(String(schedule.cadenceConfig.intervalHours ?? 1))
      setHourlyMinute(String(schedule.cadenceConfig.minute ?? 0))
      setWeekdays(schedule.cadenceConfig.weekdays?.length ? schedule.cadenceConfig.weekdays : [1])
      setMonthDays(schedule.cadenceConfig.monthDays?.length ? schedule.cadenceConfig.monthDays : [1])
      setWindowMode(schedule.windowMode)
      setStartDate(schedule.windowConfig.startDate || '2026-01-01')
      setRollingDays(String(schedule.windowConfig.days ?? 90))
      let savedOffset = -1
      try {
        savedOffset = resolveEndOffsetDays(schedule.windowConfig)
      } catch {
        savedOffset = -1
      }
      if (savedOffset === 0) {
        setEndPreset('today')
        setEndDaysAgo('2')
      } else if (savedOffset === -1) {
        setEndPreset('yesterday')
        setEndDaysAgo('2')
      } else {
        setEndPreset('days_ago')
        setEndDaysAgo(String(Math.abs(savedOffset)))
      }
      setTaskLimit(String(schedule.taskLimit ?? 0))
      setPriority(String(schedule.priority ?? 100))
      return
    }

    const initialType = accountTypes.includes('总部') ? '总部' : (accountTypes[0] || '')
    setName('')
    setAccountType(initialType)
    setPlatformMode('all_active')
    setPlatformIds(supportedPlatformIds(initialType))
    setCadenceType('daily')
    setTime('09:00')
    setIntervalHours('1')
    setHourlyMinute('0')
    setWeekdays([1])
    setMonthDays([1])
    setWindowMode('fixed_start')
    setStartDate('2026-01-01')
    setRollingDays('90')
    setEndPreset('yesterday')
    setEndDaysAgo('2')
    setTaskLimit('0')
    setPriority('100')
  }, [open, schedule, accountTypes, supportedPlatformIds])

  const typeCounts = platformCounts[accountType] || {}
  const platformCount = (id: string) => typeCounts[id] || 0
  const activePlatformsForType = platforms.filter((p) => platformCount(p.id) > 0)
  const totalActiveAccounts = activePlatformsForType.reduce((sum, p) => sum + platformCount(p.id), 0)
  const selectedAccounts = platformIds.reduce((sum, id) => sum + platformCount(id), 0)

  const changeAccountType = (next: string) => {
    setAccountType(next)
    if (platformMode === 'all_active' || !schedule) {
      setPlatformIds(supportedPlatformIds(next))
    }
  }

  const togglePlatform = (id: string) => {
    setPlatformIds((current) => current.includes(id)
      ? current.filter((value) => value !== id)
      : [...current, id])
  }

  const toggleWeekday = (day: number) => {
    setWeekdays((current) => {
      if (current.includes(day)) {
        return current.length > 1 ? current.filter((d) => d !== day) : current
      }
      return [...current, day].sort((a, b) => a - b)
    })
  }

  const toggleMonthDay = (day: number) => {
    setMonthDays((current) => {
      if (current.includes(day)) {
        return current.length > 1 ? current.filter((d) => d !== day) : current
      }
      return [...current, day].sort((a, b) => a - b)
    })
  }

  const applyPreset = (preset: ScenarioPreset) => {
    setCadenceType(preset.cadenceType)
    if (preset.time) setTime(preset.time)
    if (preset.intervalHours !== undefined) setIntervalHours(String(preset.intervalHours))
    if (preset.minute !== undefined) setHourlyMinute(String(preset.minute))
    if (preset.weekdays) setWeekdays(preset.weekdays)
    if (preset.monthDays) setMonthDays(preset.monthDays)
    setWindowMode(preset.windowMode)
    if (preset.startDate) setStartDate(preset.startDate)
    if (preset.days) setRollingDays(String(preset.days))
    if (preset.priority !== undefined) setPriority(String(preset.priority))
    const nextOffset = preset.endOffsetDays ?? -1
    if (nextOffset === 0) {
      setEndPreset('today')
    } else if (nextOffset === -1) {
      setEndPreset('yesterday')
    } else {
      setEndPreset('days_ago')
      setEndDaysAgo(String(Math.abs(nextOffset)))
    }
  }

  const cadenceConfig = useMemo(() => {
    if (cadenceType === 'hourly') {
      return {
        intervalHours: Number(intervalHours),
        minute: Number(hourlyMinute),
      }
    }
    return {
      time,
      ...(cadenceType === 'weekly' ? { weekdays } : {}),
      ...(cadenceType === 'monthly' ? { monthDays } : {}),
    }
  }, [cadenceType, time, intervalHours, hourlyMinute, weekdays, monthDays])

  const endOffsetDays = useMemo(() => {
    if (endPreset === 'today') return 0
    if (endPreset === 'yesterday') return -1
    const trimmed = endDaysAgo.trim()
    if (!trimmed) return Number.NaN
    const parsed = Number(trimmed)
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 3650) return Number.NaN
    return -parsed
  }, [endPreset, endDaysAgo])

  const windowConfig = useMemo(() => {
    if (windowMode === 'fixed_start') return { startDate, endOffsetDays }
    if (windowMode === 'rolling_days') return { days: Number(rollingDays), endOffsetDays }
    return {}
  }, [windowMode, startDate, rollingDays, endOffsetDays])

  const suggestedName = useMemo(() => {
    try {
      return buildDefaultScheduleName(accountType, cadenceType, cadenceConfig, windowMode, windowConfig)
    } catch {
      return ''
    }
  }, [accountType, cadenceType, cadenceConfig, windowMode, windowConfig])

  const preview = useMemo(() => {
    if (windowMode !== 'previous_month' && endPreset === 'days_ago') {
      const trimmed = endDaysAgo.trim()
      const parsed = Number(trimmed)
      if (!trimmed || !Number.isInteger(parsed) || parsed < 1 || parsed > 3650) {
        return { items: [], error: '前推天数必须是 1 ~ 3650 之间的整数（截止到当天请直接选择「当天」）' }
      }
    }
    try {
      const items = previewScheduleOccurrences(
        {
          timezone: 'Asia/Shanghai',
          cadenceType,
          cadenceConfig,
          windowMode,
          windowConfig,
        },
        3,
        Date.now(),
        cadenceType === 'hourly'
          ? (schedule?.lastRunSlot || undefined)
          : (schedule?.lastRunDate || undefined),
      )
      return { items, error: null as string | null }
    } catch (error) {
      return { items: [], error: error instanceof Error ? error.message : '规则配置无效' }
    }
  }, [cadenceType, cadenceConfig, windowMode, windowConfig, endPreset, endDaysAgo, schedule?.lastRunDate, schedule?.lastRunSlot])

  const hasClampedMonthDay = cadenceType === 'monthly' && monthDays.some((d) => d >= 29)

  const canSubmit = Boolean(
    accountType
    && (platformMode === 'all_active' || platformIds.length > 0)
    && !preview.error
    && !saving,
  )

  const submit = async () => {
    if (!canSubmit) return
    const limitNumber = Number(taskLimit)
    if (!Number.isInteger(limitNumber) || limitNumber < 0) {
      toast.error('内容上限必须是非负整数')
      return
    }
    const priorityNumber = Number(priority)
    if (!Number.isInteger(priorityNumber) || priorityNumber < 0 || priorityNumber > 1000) {
      toast.error('优先级必须是 0~1000 的整数')
      return
    }

    setSaving(true)
    try {
      const payload: ScheduleInput = {
        name: name.trim() || undefined,
        accountType: accountType.trim(),
        platformMode,
        platformIds: platformMode === 'selected' ? platformIds : [],
        taskLimit: limitNumber,
        priority: priorityNumber,
        cadenceType,
        cadenceConfig,
        windowMode,
        windowConfig,
      }
      const res = schedule
        ? await updateSchedule(schedule.id, payload)
        : await createSchedule(payload)
      toast.success(schedule ? '周期计划已更新（仅影响未生成的未来批次）' : '周期计划已创建，将到点自动生成任务')
      onOpenChange(false)
      onSaved(res.schedule)
    } catch (error) {
      toast.error(error instanceof Error ? error.message : schedule ? '更新计划失败' : '创建计划失败')
    } finally {
      setSaving(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="cx-portal max-h-[90vh] overflow-y-auto sm:max-w-[640px]">
        <DialogHeader>
          <DialogTitle>{schedule ? '编辑周期计划' : '新建周期计划'}</DialogTitle>
          <DialogDescription>
            {schedule
              ? '修改只影响未来未生成的任务，已生成或历史任务不受影响。'
              : '配置触发频率与动态时间窗口；系统到点再生成当次任务，中途随时可改或停用。'}
          </DialogDescription>
        </DialogHeader>

        <div className="grid gap-4 py-2">
          {!schedule ? (
            <div className="grid gap-1.5">
              <div className="flex items-center gap-1.5 text-[11.5px] font-medium text-muted-foreground">
                <Sparkles className="size-3.5 text-primary" />
                <span>常用模板（一键填充）</span>
              </div>
              <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-5">
                {SCENARIO_PRESETS.map((preset) => (
                  <button
                    key={preset.id}
                    type="button"
                    onClick={() => applyPreset(preset)}
                    title={preset.hint}
                    className="rounded-md border border-border bg-muted/35 px-2.5 py-2 text-left transition-colors hover:border-primary/45 hover:bg-primary/[0.06]"
                  >
                    <div className="text-[12px] font-medium text-foreground">{preset.label}</div>
                    <div className="mt-0.5 truncate text-[10.5px] text-muted-foreground">{preset.hint}</div>
                  </button>
                ))}
              </div>
            </div>
          ) : null}

          <div className="grid gap-3 sm:grid-cols-2">
            <div className="grid gap-1.5">
              <Label>账号类型</Label>
              <Select value={accountType} onValueChange={changeAccountType}>
                <SelectTrigger className="w-full"><SelectValue placeholder="选择账号类型" /></SelectTrigger>
                <SelectContent className="cx-portal">
                  {accountTypes.map((type) => (
                    <SelectItem key={type} value={type}>{type}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <div className="grid gap-1.5">
              <Label htmlFor="schedule-name">计划名称（可选）</Label>
              <Input
                id="schedule-name"
                value={name}
                placeholder={suggestedName || '留空将按规则自动生成'}
                onChange={(event) => setName(event.target.value)}
              />
            </div>
          </div>

          <div className="grid gap-2">
            <Label>平台范围</Label>
            <div className="grid grid-cols-2 gap-1.5">
              <button
                type="button"
                onClick={() => setPlatformMode('all_active')}
                className={cn(
                  'rounded-md border px-3 py-2 text-left transition-colors',
                  platformMode === 'all_active'
                    ? 'border-primary/50 bg-primary/[0.07]'
                    : 'border-border hover:border-muted-foreground/35',
                )}
              >
                <div className="text-[12.5px] font-medium">自动覆盖全部有账号平台</div>
                <div className="mt-0.5 text-[11px] text-muted-foreground">
                  当前 {activePlatformsForType.length} 个平台 · {totalActiveAccounts} 个启用账号
                </div>
              </button>
              <button
                type="button"
                onClick={() => {
                  setPlatformMode('selected')
                  if (!platformIds.length) setPlatformIds(supportedPlatformIds(accountType))
                }}
                className={cn(
                  'rounded-md border px-3 py-2 text-left transition-colors',
                  platformMode === 'selected'
                    ? 'border-primary/50 bg-primary/[0.07]'
                    : 'border-border hover:border-muted-foreground/35',
                )}
              >
                <div className="text-[12.5px] font-medium">仅指定平台</div>
                <div className="mt-0.5 text-[11px] text-muted-foreground">
                  手动勾选需要定时抓取的平台
                </div>
              </button>
            </div>

            {platformMode === 'selected' ? (
              <div className="grid gap-1.5 rounded-md border border-border/80 bg-muted/20 p-2.5">
                <div className="flex items-center justify-between text-[11px]">
                  <span className="text-muted-foreground">
                    已选 {platformIds.length} 个平台 · {selectedAccounts} 个启用账号
                  </span>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      className="text-primary hover:opacity-75"
                      onClick={() => setPlatformIds(activePlatformsForType.map((p) => p.id))}
                    >
                      全选有账号平台
                    </button>
                    <span className="text-border">|</span>
                    <button
                      type="button"
                      className="text-muted-foreground hover:text-foreground"
                      onClick={() => setPlatformIds([])}
                    >
                      清空
                    </button>
                  </div>
                </div>
                <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-3">
                  {platforms.map((platform) => {
                    const count = platformCount(platform.id)
                    const checked = platformIds.includes(platform.id)
                    return (
                      <button
                        key={platform.id}
                        type="button"
                        role="checkbox"
                        aria-checked={checked}
                        onClick={() => togglePlatform(platform.id)}
                        className={cn(
                          'flex items-center gap-2 rounded-md border px-2.5 py-1.5 text-left transition-colors',
                          checked
                            ? 'border-primary/45 bg-primary/[0.07]'
                            : 'border-border hover:border-muted-foreground/35',
                          count === 0 && !checked ? 'opacity-60' : '',
                        )}
                      >
                        <span
                          aria-hidden="true"
                          className={cn(
                            'flex size-4 shrink-0 items-center justify-center rounded-[4px] border',
                            checked ? 'border-primary bg-primary text-primary-foreground' : 'border-input',
                          )}
                        >
                          {checked ? <Check className="size-3.5" /> : null}
                        </span>
                        <PlatformMark code={platform.code} name={platform.name} size="sm" />
                        <span className="min-w-0 flex-1 truncate text-[12px] font-medium">{platform.name}</span>
                        <span className="shrink-0 text-[11px] tabular-nums text-muted-foreground">{count}</span>
                      </button>
                    )
                  })}
                </div>
              </div>
            ) : totalActiveAccounts === 0 ? (
              <p className="text-[11px] text-amber-600">
                当前该账号类型下暂无启用账号；计划可以保存，但到点时会跳过直到添加账号。
              </p>
            ) : null}
          </div>

          <div className="grid gap-2.5">
            <Label>执行频率（北京时间 UTC+8）</Label>
            <div className={cn('grid items-center gap-2', cadenceType === 'hourly' ? 'grid-cols-1' : 'grid-cols-[1fr_120px]')}>
              <div className="grid grid-cols-4 gap-1.5">
                {([
                  { value: 'hourly', label: '每小时' },
                  { value: 'daily', label: '每天' },
                  { value: 'weekly', label: '每周' },
                  { value: 'monthly', label: '每月' },
                ] as const).map((item) => (
                  <button
                    key={item.value}
                    type="button"
                    onClick={() => {
                      setCadenceType(item.value)
                      if (item.value === 'hourly' && !schedule) {
                        setEndPreset('today')
                        if (priority === '100') setPriority('10')
                      }
                    }}
                    className={cn(
                      'h-9 rounded-md border text-[12.5px] font-medium transition-colors',
                      cadenceType === item.value
                        ? 'border-primary/50 bg-primary/[0.09] text-primary'
                        : 'border-border text-foreground hover:border-muted-foreground/40',
                    )}
                  >
                    {item.label}
                  </button>
                ))}
              </div>
              {cadenceType !== 'hourly' ? (
                <Input type="time" value={time} onChange={(event) => setTime(event.target.value)} />
              ) : null}
            </div>

            {cadenceType === 'hourly' ? (
              <div className="grid gap-2 rounded-md border border-border/80 bg-muted/20 p-2.5">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-xs text-muted-foreground">每隔</span>
                  <Input
                    type="number"
                    min={1}
                    max={24}
                    step={1}
                    value={intervalHours}
                    onChange={(event) => setIntervalHours(event.target.value)}
                    className="h-8 w-20 tabular-nums"
                  />
                  <span className="text-xs text-muted-foreground">小时，在第</span>
                  <Input
                    type="number"
                    min={0}
                    max={59}
                    step={1}
                    value={hourlyMinute}
                    onChange={(event) => setHourlyMinute(event.target.value)}
                    className="h-8 w-20 tabular-nums"
                  />
                  <span className="text-xs text-muted-foreground">分触发</span>
                  <div className="flex items-center gap-1">
                    {HOURLY_INTERVAL_PRESETS.map((h) => (
                      <button
                        key={h}
                        type="button"
                        onClick={() => setIntervalHours(String(h))}
                        className={cn(
                          'rounded border px-2 py-0.5 text-[11px] tabular-nums transition-colors',
                          Number(intervalHours) === h
                            ? 'border-primary/50 bg-primary/10 text-primary'
                            : 'border-border text-muted-foreground hover:text-foreground',
                        )}
                      >
                        每{h}小时
                      </button>
                    ))}
                  </div>
                </div>
                <p className="text-[11px] text-muted-foreground">
                  每小时计划的批次将按轮次聚合在「监控记录」页查看与导出，不会平铺到日常任务列表；建议设较高优先级（如 10）以便及时插队执行。
                </p>
              </div>
            ) : null}

            {cadenceType === 'weekly' ? (
              <div className="grid gap-1.5">
                <div className="grid grid-cols-7 gap-1.5">
                  {WEEKDAYS.map((item) => {
                    const active = weekdays.includes(item.value)
                    return (
                      <button
                        key={item.value}
                        type="button"
                        onClick={() => toggleWeekday(item.value)}
                        className={cn(
                          'h-8 rounded-md border text-[12px] font-medium transition-colors',
                          active
                            ? 'border-primary/50 bg-primary text-primary-foreground'
                            : 'border-border text-muted-foreground hover:border-muted-foreground/40 hover:text-foreground',
                        )}
                      >
                        {item.label}
                      </button>
                    )
                  })}
                </div>
                <p className="text-[11px] text-muted-foreground">可多选星期；到点后按当天自动计算数据范围。</p>
              </div>
            ) : null}

            {cadenceType === 'monthly' ? (
              <div className="grid gap-1.5">
                <div className="grid grid-cols-8 gap-1 sm:grid-cols-11">
                  {MONTH_DAYS.map((day) => {
                    const active = monthDays.includes(day)
                    return (
                      <button
                        key={day}
                        type="button"
                        onClick={() => toggleMonthDay(day)}
                        className={cn(
                          'h-7 rounded border text-[11.5px] tabular-nums transition-colors',
                          active
                            ? 'border-primary/50 bg-primary font-semibold text-primary-foreground'
                            : 'border-border text-muted-foreground hover:border-muted-foreground/40 hover:text-foreground',
                        )}
                      >
                        {day}
                      </button>
                    )
                  })}
                </div>
                <p className="text-[11px] text-muted-foreground">
                  {hasClampedMonthDay
                    ? '已选 29~31 日：遇到小月（如 2 月）将自动按当月最后一天执行。'
                    : '选择每月执行日期（可多选，例如选 1 日跑上月整月数据）。'}
                </p>
              </div>
            ) : null}
          </div>

          <div className="grid gap-2.5">
            <Label>抓取数据范围（相对于触发当天）</Label>
            <div className="grid grid-cols-3 gap-1.5">
              {([
                { value: 'fixed_start', label: '固定起始日', sub: '如 2026-01-01 起' },
                { value: 'rolling_days', label: '最近 N 天', sub: '如近 7 / 90 天' },
                { value: 'previous_month', label: '上一自然月', sub: '上月 1 日 ~ 月末' },
              ] as const).map((item) => (
                <button
                  key={item.value}
                  type="button"
                  onClick={() => setWindowMode(item.value)}
                  className={cn(
                    'rounded-md border px-2.5 py-2 text-left transition-colors',
                    windowMode === item.value
                      ? 'border-primary/50 bg-primary/[0.08]'
                      : 'border-border hover:border-muted-foreground/35',
                  )}
                >
                  <div className="text-[12px] font-medium">{item.label}</div>
                  <div className="mt-0.5 text-[10.5px] text-muted-foreground">{item.sub}</div>
                </button>
              ))}
            </div>

            {windowMode === 'fixed_start' ? (
              <div className="grid gap-1.5">
                <div className="flex flex-wrap items-center gap-2">
                  <Input
                    type="date"
                    value={startDate}
                    onChange={(event) => setStartDate(event.target.value)}
                    className="w-44"
                  />
                  <span className="text-xs text-muted-foreground">
                    00:00:00 起，{endPreset === 'today' ? '至当天运行时间' : endPreset === 'yesterday' ? '至昨天 23:59:59' : `至前 ${endDaysAgo || '?'} 天 23:59:59`}
                  </span>
                </div>
              </div>
            ) : null}

            {windowMode === 'rolling_days' ? (
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-xs text-muted-foreground">最近</span>
                <Input
                  type="number"
                  min={1}
                  max={3650}
                  step={1}
                  value={rollingDays}
                  onChange={(event) => setRollingDays(event.target.value)}
                  className="w-24 tabular-nums"
                />
                <span className="text-xs text-muted-foreground">
                  {endPreset === 'today'
                    ? '天（含当天，截至运行时间）'
                    : `个完整自然日（截至${endPreset === 'yesterday' ? '昨天' : `前 ${endDaysAgo || '?'} 天`} 23:59:59）`}
                </span>
                <div className="flex items-center gap-1">
                  {ROLLING_PRESETS.map((days) => (
                    <button
                      key={days}
                      type="button"
                      onClick={() => setRollingDays(String(days))}
                      className={cn(
                        'rounded border px-2 py-0.5 text-[11px] tabular-nums transition-colors',
                        Number(rollingDays) === days
                          ? 'border-primary/50 bg-primary/10 text-primary'
                          : 'border-border text-muted-foreground hover:text-foreground',
                      )}
                    >
                      {days}天
                    </button>
                  ))}
                </div>
              </div>
            ) : null}

            {windowMode !== 'previous_month' ? (
              <div className="grid gap-1.5 rounded-md border border-border/80 bg-muted/20 p-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-[11.5px] font-medium text-foreground">截止时间（最晚至当天运行时间）</span>
                  <div className="flex items-center gap-1">
                    {([
                      { value: 'today', label: '当天（运行时间）' },
                      { value: 'yesterday', label: '昨天（前 1 天）' },
                      { value: 'days_ago', label: '前 N 天' },
                    ] as const).map((opt) => (
                      <button
                        key={opt.value}
                        type="button"
                        onClick={() => {
                          setEndPreset(opt.value)
                          if (opt.value === 'days_ago' && (!Number.isInteger(Number(endDaysAgo)) || Number(endDaysAgo) < 1)) {
                            setEndDaysAgo('2')
                          }
                        }}
                        className={cn(
                          'rounded border px-2 py-1 text-[11px] font-medium transition-colors',
                          endPreset === opt.value
                            ? 'border-primary/50 bg-primary/10 text-primary'
                            : 'border-border bg-background text-muted-foreground hover:text-foreground',
                        )}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>

                {endPreset === 'days_ago' ? (
                  <div className="flex flex-wrap items-center gap-2 pt-0.5">
                    <span className="text-xs text-muted-foreground">截止至触发前</span>
                    <Input
                      type="number"
                      min={1}
                      max={3650}
                      step={1}
                      value={endDaysAgo}
                      onChange={(event) => setEndDaysAgo(event.target.value)}
                      className="h-8 w-20 tabular-nums"
                    />
                    <span className="text-xs text-muted-foreground">天 23:59:59</span>
                    <div className="flex items-center gap-1">
                      {END_DAYS_AGO_PRESETS.map((n) => (
                        <button
                          key={n}
                          type="button"
                          onClick={() => setEndDaysAgo(String(n))}
                          className={cn(
                            'rounded border px-2 py-0.5 text-[11px] tabular-nums transition-colors',
                            Number(endDaysAgo) === n
                              ? 'border-primary/50 bg-primary/10 text-primary'
                              : 'border-border text-muted-foreground hover:text-foreground',
                          )}
                        >
                          前{n}天
                        </button>
                      ))}
                    </div>
                  </div>
                ) : (
                  <p className="text-[11px] text-muted-foreground">
                    {endPreset === 'today'
                      ? '抓取至触发当天的实际运行时刻为止，不会晚于运行时间。'
                      : '抓取至触发前一天 23:59:59，覆盖完整自然日。'}
                  </p>
                )}
              </div>
            ) : null}

            {windowMode === 'previous_month' ? (
              <p className="text-[11.5px] text-muted-foreground">
                每次触发时自动抓取上个月 1 日 00:00:00 至上个月最后一天 23:59:59 的完整月度数据。
              </p>
            ) : null}
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div className="grid gap-1.5">
              <Label htmlFor="schedule-limit">内容上限</Label>
              <Input
                id="schedule-limit"
                type="number"
                min={0}
                step={1}
                value={taskLimit}
                onChange={(event) => setTaskLimit(event.target.value)}
              />
              <p className="text-[11px] text-muted-foreground">0 表示不限制，每个平台任务各自计算。</p>
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="schedule-priority">优先级（0~1000）</Label>
              <Input
                id="schedule-priority"
                type="number"
                min={0}
                max={1000}
                step={1}
                value={priority}
                onChange={(event) => setPriority(event.target.value)}
              />
              <p className="text-[11px] text-muted-foreground">数字越小越先执行；默认 100。</p>
            </div>
          </div>

          <div className="rounded-md border border-border/90 bg-muted/30 p-3">
            <div className="flex items-center gap-1.5 text-[12px] font-medium text-foreground">
              <CalendarClock className="size-3.5 text-primary" />
              <span>未来 3 次排期与抓取范围预览</span>
            </div>
            {preview.error ? (
              <div className="mt-2 flex items-center gap-1.5 text-[12px] text-amber-600">
                <AlertTriangle className="size-3.5 shrink-0" />
                <span>{preview.error}</span>
              </div>
            ) : (
              <ul className="mt-2 grid gap-1.5">
                {preview.items.map((item, index) => {
                  const weekdayLabel = WEEKDAY_NAME[isoWeekdayOfDateKey(item.runDate)] || ''
                  const runClock = formatClock(new Date(item.runAtMs).toISOString())
                  return (
                    <li
                      key={`${item.slotKey}-${index}`}
                      className="flex flex-wrap items-center justify-between gap-2 text-[12px] tabular-nums"
                    >
                      <span className="font-medium text-foreground">
                        {item.runDate} ({weekdayLabel}) {runClock}
                      </span>
                      {item.windowStart && item.windowEnd ? (
                        <span className="text-muted-foreground">
                          抓取 <strong className="font-medium text-foreground">{item.windowStart}</strong> 00:00
                          {' → '}
                          <strong className="font-medium text-foreground">{item.windowEnd}</strong>{' '}
                          {item.endsAtRunTime ? `${runClock}（运行时间）` : '23:59'}
                        </span>
                      ) : (
                        <span className="text-amber-600">起始日期晚于截止日期，本次将跳过</span>
                      )}
                    </li>
                  )
                })}
              </ul>
            )}
          </div>
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={saving}>取消</Button>
          <Button onClick={submit} disabled={!canSubmit} className="gap-1.5">
            {saving ? <LoaderCircle className="size-3.5 animate-spin" /> : schedule ? <Pencil className="size-3.5" /> : <Plus className="size-3.5" />}
            {schedule ? '保存修改' : '创建周期计划'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
