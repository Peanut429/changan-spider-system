import { useQuery } from '@tanstack/react-query'
import { Check, ChevronLeft, ChevronRight, LoaderCircle, Search, X } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { toast } from 'sonner'

import { getAccounts } from '@/lib/api'
import type { Account, Platform, ScheduleAccountRef } from '@/lib/types'
import { cn } from '@/lib/utils'
import { PlatformMark } from '@/components/platform-mark'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'

const PAGE_SIZE = 30
const BULK_SELECT_LIMIT = 500

export function accountToRef(account: Account): ScheduleAccountRef {
  const types = account.accountTypes?.length
    ? account.accountTypes
    : account.accountType
      ? [account.accountType]
      : []
  return {
    id: account.id,
    platformId: account.platformId,
    platformCode: account.platformCode,
    platformName: account.platformName,
    handle: account.handle,
    displayName: account.displayName || null,
    active: account.active,
    accountTypes: types,
  }
}

export function ScheduleAccountPicker({
  platforms,
  accountTypes,
  selected,
  onChange,
  initialAccountTypeFilter,
  tone = 'include',
  emptyHint,
  compact = false,
}: {
  platforms: Platform[]
  accountTypes: string[]
  selected: Map<string, ScheduleAccountRef>
  onChange: (next: Map<string, ScheduleAccountRef>) => void
  initialAccountTypeFilter?: string
  tone?: 'include' | 'exclude'
  emptyHint?: string
  compact?: boolean
}) {
  const [view, setView] = useState<'browse' | 'selected'>('browse')
  const [platformId, setPlatformId] = useState('all')
  const [accountType, setAccountType] = useState(initialAccountTypeFilter || 'all')
  const [keyword, setKeyword] = useState('')
  const [debouncedKeyword, setDebouncedKeyword] = useState('')
  const [page, setPage] = useState(1)
  const [bulkBusy, setBulkBusy] = useState(false)

  useEffect(() => {
    if (initialAccountTypeFilter) {
      setAccountType(initialAccountTypeFilter)
      setPage(1)
    }
  }, [initialAccountTypeFilter])

  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedKeyword(keyword.trim())
      setPage(1)
    }, 200)
    return () => clearTimeout(timer)
  }, [keyword])

  useEffect(() => {
    setPage(1)
  }, [platformId, accountType])

  const accountsQuery = useQuery({
    queryKey: ['schedule-picker-accounts', platformId, accountType, debouncedKeyword, page],
    queryFn: () => getAccounts({
      platformId: platformId === 'all' ? undefined : platformId,
      accountType: accountType === 'all' ? undefined : accountType,
      active: 'true',
      q: debouncedKeyword || undefined,
      page,
      pageSize: PAGE_SIZE,
    }),
    enabled: view === 'browse',
    placeholderData: (prev) => prev,
  })

  const accounts = accountsQuery.data?.accounts ?? []
  const total = accountsQuery.data?.total ?? 0
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE))

  const selectedList = useMemo(() => [...selected.values()], [selected])
  const activeSelectedCount = useMemo(
    () => selectedList.filter((item) => item.active).length,
    [selectedList],
  )
  const inactiveSelectedCount = selectedList.length - activeSelectedCount

  const platformBreakdown = useMemo(() => {
    const byPlat = new Map<string, { id: string; code: string; name: string; count: number }>()
    for (const item of selectedList) {
      if (!item.active) continue
      const existing = byPlat.get(item.platformId)
      if (existing) existing.count += 1
      else {
        byPlat.set(item.platformId, {
          id: item.platformId,
          code: item.platformCode,
          name: item.platformName,
          count: 1,
        })
      }
    }
    return [...byPlat.values()].sort((a, b) => a.code.localeCompare(b.code))
  }, [selectedList])

  const allPageSelected = accounts.length > 0 && accounts.every((acc) => selected.has(acc.id))

  const toggleOne = (ref: ScheduleAccountRef) => {
    const next = new Map(selected)
    if (next.has(ref.id)) next.delete(ref.id)
    else next.set(ref.id, ref)
    onChange(next)
  }

  const togglePage = () => {
    const next = new Map(selected)
    for (const acc of accounts) {
      if (allPageSelected) next.delete(acc.id)
      else next.set(acc.id, accountToRef(acc))
    }
    onChange(next)
  }

  const selectAllFiltered = async () => {
    if (total === 0) return
    if (total <= accounts.length && page === 1) {
      const next = new Map(selected)
      for (const acc of accounts) next.set(acc.id, accountToRef(acc))
      onChange(next)
      return
    }
    if (total > BULK_SELECT_LIMIT) {
      toast.info(`当前筛选共 ${total} 个账号，请先缩小筛选范围（单次最多批量全选 ${BULK_SELECT_LIMIT} 个）`)
      return
    }
    setBulkBusy(true)
    try {
      const res = await getAccounts({
        platformId: platformId === 'all' ? undefined : platformId,
        accountType: accountType === 'all' ? undefined : accountType,
        active: 'true',
        q: debouncedKeyword || undefined,
        page: 1,
        pageSize: BULK_SELECT_LIMIT,
      })
      const next = new Map(selected)
      for (const acc of res.accounts) {
        next.set(acc.id, accountToRef(acc))
      }
      onChange(next)
      toast.success(`已勾选当前筛选下的 ${res.accounts.length} 个账号`)
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '批量勾选失败')
    } finally {
      setBulkBusy(false)
    }
  }

  const isExclude = tone === 'exclude'
  const accentBorder = isExclude ? 'border-amber-500/50 bg-amber-500/[0.08]' : 'border-primary/45 bg-primary/[0.07]'
  const accentCheck = isExclude
    ? 'border-amber-600 bg-amber-600 text-white'
    : 'border-primary bg-primary text-primary-foreground'

  return (
    <div className="grid gap-2 rounded-md border border-border/80 bg-muted/20 p-2.5">
      {/* 顶部模式切换 + 清空 */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="inline-flex rounded-md border border-border bg-background/70 p-0.5">
          <button
            type="button"
            onClick={() => setView('browse')}
            className={cn(
              'rounded px-2.5 py-1 text-[11.5px] font-medium transition-colors',
              view === 'browse'
                ? 'bg-primary text-primary-foreground'
                : 'text-muted-foreground hover:text-foreground',
            )}
          >
            浏览账号库
          </button>
          <button
            type="button"
            onClick={() => setView('selected')}
            className={cn(
              'rounded px-2.5 py-1 text-[11.5px] font-medium tabular-nums transition-colors',
              view === 'selected'
                ? (isExclude ? 'bg-amber-600 text-white' : 'bg-primary text-primary-foreground')
                : 'text-muted-foreground hover:text-foreground',
            )}
          >
            已选 ({selected.size})
          </button>
        </div>

        <div className="flex items-center gap-2 text-[11px]">
          {selected.size > 0 ? (
            <>
              <span className="tabular-nums text-muted-foreground">
                {isExclude
                  ? `将排除 ${selected.size} 个账号`
                  : `${platformBreakdown.length} 平台 · ${activeSelectedCount} 启用账号`}
              </span>
              <button
                type="button"
                onClick={() => onChange(new Map())}
                className="inline-flex items-center gap-0.5 text-muted-foreground hover:text-foreground"
              >
                <X className="size-3" />
                清空
              </button>
            </>
          ) : (
            <span className="text-muted-foreground">
              {emptyHint || (isExclude ? '勾选需要从类型范围中排除的账号' : '支持跨类型、跨平台自由勾选')}
            </span>
          )}
        </div>
      </div>

      {/* 平台分布摘要条 */}
      {selected.size > 0 && !isExclude ? (
        <div className="flex flex-wrap items-center gap-1">
          {platformBreakdown.map((item) => (
            <span
              key={item.id}
              className="inline-flex items-center gap-1 rounded border border-border/80 bg-background/80 px-1.5 py-0.5 text-[11px] tabular-nums text-foreground"
            >
              <PlatformMark code={item.code} name={item.name} size="sm" />
              <span>{item.name}</span>
              <span className="font-medium text-primary">{item.count}</span>
            </span>
          ))}
          {inactiveSelectedCount > 0 ? (
            <span className="rounded border border-amber-500/40 bg-amber-500/10 px-1.5 py-0.5 text-[10.5px] text-amber-700 dark:text-amber-400">
              含 {inactiveSelectedCount} 个已停用账号（触发时自动跳过）
            </span>
          ) : null}
        </div>
      ) : null}

      {view === 'browse' ? (
        <>
          {/* 搜索 + 类型 + 平台筛选 */}
          <div className="grid gap-1.5 sm:grid-cols-[minmax(0,1fr)_136px_128px]">
            <div className="relative">
              <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
              <Input
                value={keyword}
                onChange={(event) => setKeyword(event.target.value)}
                placeholder="搜索账号标识或显示名称"
                className="h-8 pl-8 text-[12px]"
              />
            </div>
            <Select value={accountType} onValueChange={setAccountType}>
              <SelectTrigger className="h-8 w-full text-[12px]">
                <SelectValue placeholder="账号类型" />
              </SelectTrigger>
              <SelectContent className="cx-portal">
                <SelectItem value="all">全部账号类型</SelectItem>
                {accountTypes.map((type) => (
                  <SelectItem key={type} value={type}>{type}</SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Select value={platformId} onValueChange={setPlatformId}>
              <SelectTrigger className="h-8 w-full text-[12px]">
                <SelectValue placeholder="平台" />
              </SelectTrigger>
              <SelectContent className="cx-portal">
                <SelectItem value="all">全部平台</SelectItem>
                {platforms.map((platform) => (
                  <SelectItem key={platform.id} value={platform.id}>{platform.name}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          {/* 快捷批量选择栏 */}
          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted-foreground">
            <span className="tabular-nums">
              {accountsQuery.isPending ? '加载账号中…' : `匹配 ${total} 个启用账号`}
              {accountsQuery.isFetching && !accountsQuery.isPending ? ' · 更新中…' : ''}
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={!accounts.length || bulkBusy}
                onClick={togglePage}
                className="text-primary transition-opacity hover:opacity-75 disabled:opacity-40"
              >
                {allPageSelected ? '取消当前页' : '全选当前页'}
              </button>
              {total > accounts.length && total <= BULK_SELECT_LIMIT ? (
                <>
                  <span className="text-border">|</span>
                  <button
                    type="button"
                    disabled={bulkBusy}
                    onClick={selectAllFiltered}
                    className="inline-flex items-center gap-1 text-primary transition-opacity hover:opacity-75 disabled:opacity-40"
                  >
                    {bulkBusy ? <LoaderCircle className="size-3 animate-spin" /> : null}
                    全选当前筛选 ({total})
                  </button>
                </>
              ) : null}
            </div>
          </div>

          {/* 账号列表 */}
          <div
            className={cn(
              'overflow-y-auto rounded-md border border-border/70 bg-background/80',
              compact ? 'max-h-[190px]' : 'max-h-[250px]',
            )}
          >
            {accountsQuery.isError ? (
              <div className="px-3 py-5 text-center text-[12px] text-destructive">
                账号加载失败：{accountsQuery.error.message}
              </div>
            ) : accountsQuery.isPending ? (
              <div className="flex items-center justify-center gap-2 py-8 text-[12px] text-muted-foreground">
                <LoaderCircle className="size-4 animate-spin" />
                <span>正在加载账号…</span>
              </div>
            ) : accounts.length === 0 ? (
              <div className="px-3 py-6 text-center text-[12px] text-muted-foreground">
                当前筛选条件下没有启用中的账号
              </div>
            ) : (
              <div className="divide-y divide-border/60">
                {accounts.map((acc) => {
                  const ref = accountToRef(acc)
                  const checked = selected.has(acc.id)
                  return (
                    <button
                      key={acc.id}
                      type="button"
                      role="checkbox"
                      aria-checked={checked}
                      onClick={() => toggleOne(ref)}
                      className={cn(
                        'flex w-full items-center gap-2.5 px-2.5 py-1.5 text-left transition-colors',
                        checked ? accentBorder : 'hover:bg-muted/45',
                      )}
                    >
                      <span
                        aria-hidden="true"
                        className={cn(
                          'flex size-4 shrink-0 items-center justify-center rounded-[4px] border transition-colors',
                          checked ? accentCheck : 'border-input bg-transparent',
                        )}
                      >
                        {checked ? <Check className="size-3" /> : null}
                      </span>
                      <PlatformMark code={acc.platformCode} name={acc.platformName} size="sm" />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          <span className="truncate text-[12px] font-medium text-foreground">{acc.handle}</span>
                          {acc.displayName && acc.displayName !== acc.handle ? (
                            <span className="truncate text-[11px] text-muted-foreground">{acc.displayName}</span>
                          ) : null}
                        </div>
                      </div>
                      <div className="flex shrink-0 flex-wrap justify-end gap-1">
                        {ref.accountTypes.slice(0, 2).map((type) => (
                          <span
                            key={type}
                            className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground"
                          >
                            {type}
                          </span>
                        ))}
                        {ref.accountTypes.length > 2 ? (
                          <span className="text-[10px] text-muted-foreground">+{ref.accountTypes.length - 2}</span>
                        ) : null}
                      </div>
                    </button>
                  )
                })}
              </div>
            )}
          </div>

          {/* 分页 */}
          {totalPages > 1 ? (
            <div className="flex items-center justify-between text-[11px] text-muted-foreground">
              <span className="tabular-nums">第 {page} / {totalPages} 页</span>
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  disabled={page <= 1}
                  onClick={() => setPage((p) => Math.max(1, p - 1))}
                  className="inline-flex h-6 items-center gap-0.5 rounded border border-border px-2 text-[11px] transition-colors hover:bg-muted disabled:opacity-40"
                >
                  <ChevronLeft className="size-3" />
                  上一页
                </button>
                <button
                  type="button"
                  disabled={page >= totalPages}
                  onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                  className="inline-flex h-6 items-center gap-0.5 rounded border border-border px-2 text-[11px] transition-colors hover:bg-muted disabled:opacity-40"
                >
                  下一页
                  <ChevronRight className="size-3" />
                </button>
              </div>
            </div>
          ) : null}
        </>
      ) : (
        /* 已选账号列表视图 */
        <div
          className={cn(
            'overflow-y-auto rounded-md border border-border/70 bg-background/80',
            compact ? 'max-h-[210px]' : 'max-h-[280px]',
          )}
        >
          {selectedList.length === 0 ? (
            <div className="px-3 py-6 text-center text-[12px] text-muted-foreground">
              还没有选择任何账号，请切回「浏览账号库」勾选。
            </div>
          ) : (
            <div className="divide-y divide-border/60">
              {selectedList.map((item) => (
                <div
                  key={item.id}
                  className="flex items-center gap-2.5 px-2.5 py-1.5 text-[12px]"
                >
                  <PlatformMark code={item.platformCode} name={item.platformName} size="sm" />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span className={cn('truncate font-medium', !item.active && 'text-muted-foreground line-through')}>
                        {item.handle}
                      </span>
                      {item.displayName && item.displayName !== item.handle ? (
                        <span className="truncate text-[11px] text-muted-foreground">{item.displayName}</span>
                      ) : null}
                      {!item.active ? (
                        <span className="rounded bg-amber-500/15 px-1 py-0.5 text-[10px] text-amber-700 dark:text-amber-400">
                          已停用
                        </span>
                      ) : null}
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    {item.accountTypes.slice(0, 2).map((type) => (
                      <span key={type} className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                        {type}
                      </span>
                    ))}
                    <button
                      type="button"
                      aria-label={`移除 ${item.handle}`}
                      onClick={() => toggleOne(item)}
                      className="ml-1 rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
                    >
                      <X className="size-3.5" />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  )
}
