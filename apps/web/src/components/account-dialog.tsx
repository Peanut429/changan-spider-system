import { useEffect, useMemo, useState } from 'react'
import { AlertTriangle, GitMerge, LoaderCircle, Plus, Save } from 'lucide-react'
import { toast } from 'sonner'
import { normalizeAccountUrl } from '@changan/db/account-url'

import { ApiError, createAccount, mergeAccount, updateAccount } from '@/lib/api'
import type { Account, AccountConflictInfo, Platform } from '@/lib/types'
import { cn } from '@/lib/utils'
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
import { Switch } from '@/components/ui/switch'

type FormState = {
  platformId: string
  displayName: string
  profileUrl: string
  accountTypes: string[]
  active: boolean
}

const EMPTY_FORM: FormState = {
  platformId: '',
  displayName: '',
  profileUrl: '',
  accountTypes: ['总部'],
  active: true,
}

export function AccountDialog({
  open,
  onOpenChange,
  account,
  platforms,
  accountTypes,
  onSaved,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  account: Account | null
  platforms: Platform[]
  accountTypes: string[]
  onSaved: () => void
}) {
  const [form, setForm] = useState<FormState>(EMPTY_FORM)
  const [saving, setSaving] = useState(false)
  const [merging, setMerging] = useState(false)
  const [conflict, setConflict] = useState<AccountConflictInfo | null>(null)
  const editing = Boolean(account)

  useEffect(() => {
    if (!open) return
    setConflict(null)
    const fallback = accountTypes.includes('总部') ? ['总部'] : accountTypes[0] ? [accountTypes[0]] : []
    if (account) {
      const currentTypes = account.accountTypes?.length
        ? account.accountTypes
        : account.accountType
          ? [account.accountType]
          : []
      setForm({
        platformId: account.platformId,
        displayName: account.displayName || '',
        profileUrl: account.profileUrl,
        accountTypes: currentTypes.length ? currentTypes : fallback,
        active: account.active,
      })
    } else {
      setForm({ ...EMPTY_FORM, platformId: platforms[0]?.id || '', accountTypes: fallback })
    }
  }, [open, account, platforms, accountTypes])

  const selectedPlatform = useMemo(
    () => platforms.find((item) => item.id === form.platformId) ?? null,
    [platforms, form.platformId],
  )

  const urlCheck = useMemo(() => {
    if (!form.profileUrl.trim()) return null
    return normalizeAccountUrl(form.profileUrl, selectedPlatform?.code)
  }, [form.profileUrl, selectedPlatform?.code])

  const derivedHandle = urlCheck?.ok ? urlCheck.handle : (account?.handle || '')

  const canSubmit = useMemo(
    () => Boolean(
      form.platformId
      && urlCheck?.ok
      && form.accountTypes.length > 0
      && !saving
      && !merging,
    ),
    [form.platformId, form.accountTypes.length, urlCheck?.ok, saving, merging],
  )

  const toggleType = (type: string) => {
    setForm((current) => ({
      ...current,
      accountTypes: current.accountTypes.includes(type)
        ? current.accountTypes.filter((item) => item !== type)
        : [...current.accountTypes, type],
    }))
  }

  const submit = async () => {
    if (!canSubmit || !urlCheck?.ok) return
    setSaving(true)
    setConflict(null)
    try {
      const input = {
        platformId: form.platformId,
        handle: urlCheck.handle,
        displayName: form.displayName.trim(),
        profileUrl: urlCheck.profileUrl,
        accountTypes: form.accountTypes,
        active: form.active,
      }
      if (editing && account) {
        await updateAccount(account.id, input)
        toast.success('账号已更新')
      } else {
        const { account: saved } = await createAccount(input)
        if (saved.merged) {
          // 同平台同规范化链接是同一个账号：这里复用原账号并补上所选分组，不是新建。
          const groups = saved.mergedGroups?.length ? saved.mergedGroups.join('、') : ''
          toast.success(
            groups
              ? `「${saved.handle}」已在号库中，已加入分组「${groups}」`
              : `「${saved.handle}」已在号库中，且已属于所选分组`,
            {
              description: saved.existingProfileUrl && saved.existingProfileUrl !== input.profileUrl
                ? `已保留原有主页链接：${saved.existingProfileUrl}`
                : undefined,
            },
          )
        } else {
          toast.success('账号已添加')
        }
      }
      onOpenChange(false)
      onSaved()
    } catch (error) {
      if (error instanceof ApiError && error.code === 'ACCOUNT_CONFLICT' && error.data?.conflict) {
        setConflict(error.data.conflict as AccountConflictInfo)
        toast.error(error.message)
      } else {
        toast.error(error instanceof Error ? error.message : '保存失败')
      }
    } finally {
      setSaving(false)
    }
  }

  const handleMerge = async () => {
    if (!account || !conflict || merging) return
    setMerging(true)
    try {
      const result = await mergeAccount(account.id, {
        targetAccountId: conflict.id,
        accountTypes: form.accountTypes,
      })
      const groups = result.account.mergedGroups?.length ? result.account.mergedGroups.join('、') : ''
      toast.success(
        groups
          ? `已合并至「${result.account.handle}」，并归并分组「${groups}」`
          : `已合并至已有账号「${result.account.handle}」`,
      )
      setConflict(null)
      onOpenChange(false)
      onSaved()
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '合并失败')
    } finally {
      setMerging(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="cx-portal max-h-[90vh] overflow-y-auto sm:max-w-[560px]">
        <DialogHeader>
          <DialogTitle>{editing ? '编辑账号' : '添加账号'}</DialogTitle>
          <DialogDescription>
            {editing ? '账号以规范化主页链接唯一标识，修改后不会影响历史数据。' : '填写平台与主页链接，系统自动规范化链接并推导账号标识。'}
          </DialogDescription>
        </DialogHeader>

        <div className="grid gap-4 py-2">
          <div className="grid gap-2">
            <Label htmlFor="account-platform">平台</Label>
            <Select
              value={form.platformId}
              onValueChange={(value) => {
                setConflict(null)
                setForm((current) => ({ ...current, platformId: value }))
              }}
              disabled={editing}
            >
              <SelectTrigger id="account-platform" className="w-full">
                <SelectValue placeholder="选择平台" />
              </SelectTrigger>
              <SelectContent className="cx-portal">
                {platforms.map((platform) => (
                  <SelectItem key={platform.id} value={platform.id}>{platform.name}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          <div className="grid gap-2">
            <Label htmlFor="account-url">主页 URL</Label>
            <Input
              id="account-url"
              value={form.profileUrl}
              onChange={(event) => {
                setConflict(null)
                setForm((current) => ({ ...current, profileUrl: event.target.value }))
              }}
              placeholder="https://..."
            />
            {urlCheck && !urlCheck.ok ? (
              <p className="text-[11px] text-rose-600">{urlCheck.message}</p>
            ) : urlCheck?.ok && urlCheck.profileUrl !== form.profileUrl.trim() ? (
              <p className="text-[11px] text-muted-foreground">
                保存时将自动规范化为：<span className="font-mono text-foreground">{urlCheck.profileUrl}</span>
              </p>
            ) : null}
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            <div className="grid gap-2">
              <Label htmlFor="account-handle">账号标识（由链接自动生成）</Label>
              <Input
                id="account-handle"
                value={derivedHandle}
                readOnly
                disabled
                placeholder="输入有效主页 URL 后自动识别"
              />
            </div>
            <div className="grid gap-2">
              <Label htmlFor="account-display">显示名称</Label>
              <Input
                id="account-display"
                value={form.displayName}
                onChange={(event) => setForm((current) => ({ ...current, displayName: event.target.value }))}
                placeholder="可选，业务侧展示名"
              />
            </div>
          </div>

          {conflict ? (
            <div className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-3 text-xs">
              <div className="flex items-start gap-2">
                <AlertTriangle className="mt-0.5 size-4 shrink-0 text-amber-600" />
                <div className="min-w-0 flex-1 space-y-1">
                  <p className="font-medium text-foreground">
                    该主页链接已存在于账号「{conflict.displayName || conflict.handle}」
                  </p>
                  <p className="text-muted-foreground">
                    账号标识：<span className="font-mono text-foreground">{conflict.handle}</span>
                    {' · '}当前分组：{conflict.accountTypes.length ? conflict.accountTypes.join('、') : '未分组'}
                    {' · '}历史帖子：{conflict.contentCount} 条
                  </p>
                  <p className="text-muted-foreground">
                    点击下方按钮可将当前账号的分组与历史数据安全合并到该账号，并移除这条重复记录。
                  </p>
                  <div className="pt-1">
                    <Button
                      type="button"
                      size="sm"
                      variant="default"
                      className="h-7 gap-1.5 text-xs"
                      disabled={merging}
                      onClick={handleMerge}
                    >
                      {merging ? <LoaderCircle className="size-3.5 animate-spin" /> : <GitMerge className="size-3.5" />}
                      合并到已有账号
                    </Button>
                  </div>
                </div>
              </div>
            </div>
          ) : null}

          <div className="grid gap-2">
            <Label>账号类型</Label>
            <div className="flex flex-wrap gap-1.5">
              {accountTypes.map((type) => {
                const checked = form.accountTypes.includes(type)
                return (
                  <button
                    key={type}
                    type="button"
                    className={cn('cx-chip', checked && 'cx-chip--on')}
                    aria-pressed={checked}
                    onClick={() => toggleType(type)}
                  >
                    {type}
                  </button>
                )
              })}
            </div>
            <p className={cn('text-[11px]', form.accountTypes.length ? 'text-muted-foreground' : 'text-rose-600')}>
              {form.accountTypes.length
                ? '可多选。任务仍按单一类型创建；账号会同时进入它所属的每个类型的任务。'
                : '请至少选择一个账号类型。'}
            </p>
          </div>

          <div className="flex items-center justify-between rounded-xl border border-border/80 bg-muted/20 px-3 py-2.5">
            <div>
              <p className="text-sm font-medium">启用账号</p>
              <p className="mt-0.5 text-[11px] text-muted-foreground">停用后不会进入新的抓取任务。</p>
            </div>
            <Switch
              checked={form.active}
              onCheckedChange={(checked) => setForm((current) => ({ ...current, active: checked }))}
            />
          </div>
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={saving || merging}>取消</Button>
          <Button onClick={submit} disabled={!canSubmit} className="gap-1.5">
            {saving ? <LoaderCircle className="size-3.5 animate-spin" /> : editing ? <Save className="size-3.5" /> : <Plus className="size-3.5" />}
            {editing ? '保存' : '添加账号'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
