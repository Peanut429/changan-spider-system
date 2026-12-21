import { exportNumber, exportText, formatExportDateTime } from './export-format'
import type { ScheduleExportResponse } from './types'

function accountStatusText(status: string): string {
  if (status === 'success') return '成功'
  if (status === 'partial_failed') return '部分失败'
  if (status === 'failed') return '失败'
  if (status === 'running') return '运行中'
  return status || ''
}

function safeFilePart(text: string): string {
  return text.replace(/[\\/:*?"<>|\s]+/g, '_').replace(/_+/g, '_').replace(/^_|_$/g, '')
}

/**
 * 导出周期计划的合并数据 Excel：
 * - mode='batch'：单轮次多平台合并导出（账号数据 + 帖子数据）
 * - mode='summary'：多轮次趋势汇总导出（每行带「抓取轮次」与「采集时间」，便于做每小时变化透视表）
 */
export async function downloadScheduleExcel(data: ScheduleExportResponse) {
  const XLSX = await import('xlsx')
  const workbook = XLSX.utils.book_new()
  const isSummary = data.mode === 'summary'

  const accountHeaders = isSummary
    ? [
        '抓取轮次', '触发方式', '平台', '账号', 'Handle', '主页链接', '账号类型',
        '状态', '粉丝数', '关注数', '总帖子数', '窗口内帖子数', '采集时间', '错误信息',
      ]
    : [
        '平台', '账号', 'Handle', '主页链接', '账号类型',
        '状态', '粉丝数', '关注数', '总帖子数', '窗口内帖子数', '采集时间', '错误信息',
      ]

  const accountRows = data.accounts.map((row) => {
    const base = [
      exportText(row.platformCode),
      exportText(row.displayName).trim(),
      exportText(row.handle).trim(),
      exportText(row.profileUrl),
      exportText(row.accountType),
      exportText(accountStatusText(row.status)),
      exportNumber(row.followersCount),
      exportNumber(row.followingCount),
      exportNumber(row.postsCount),
      exportNumber(row.contentCountInWindow),
      formatExportDateTime(row.capturedAt),
      exportText(row.errorMessage),
    ]
    return isSummary
      ? [exportText(row.batchTime), exportText(row.triggerMode === 'manual' ? '手动' : '定时'), ...base]
      : base
  })

  const accountSheet = XLSX.utils.aoa_to_sheet([accountHeaders, ...accountRows])
  accountSheet['!cols'] = isSummary
    ? [
        { wch: 18 }, { wch: 8 }, { wch: 12 }, { wch: 24 }, { wch: 24 }, { wch: 46 }, { wch: 14 },
        { wch: 10 }, { wch: 12 }, { wch: 10 }, { wch: 10 }, { wch: 12 }, { wch: 20 }, { wch: 30 },
      ]
    : [
        { wch: 12 }, { wch: 24 }, { wch: 24 }, { wch: 46 }, { wch: 14 },
        { wch: 10 }, { wch: 12 }, { wch: 10 }, { wch: 10 }, { wch: 12 }, { wch: 20 }, { wch: 30 },
      ]
  XLSX.utils.book_append_sheet(workbook, accountSheet, '账号数据')

  const postHeaders = isSummary
    ? [
        '抓取轮次', '平台', '账号', 'Handle', '内容类型', '标题', '摘要', '链接', '发布时间',
        '播放数', '阅读数', '曝光数', '点赞数', '评论数', '转发数', '收藏数', '采集时间',
      ]
    : [
        '平台', '账号', 'Handle', '内容类型', '标题', '摘要', '链接', '发布时间',
        '播放数', '阅读数', '曝光数', '点赞数', '评论数', '转发数', '收藏数', '采集时间',
      ]

  const postRows = data.contents.map((row) => {
    const base = [
      exportText(row.platformCode),
      exportText(row.accountDisplayName).trim(),
      exportText(row.accountHandle).trim(),
      exportText(row.contentType),
      exportText(row.title),
      exportText(row.summary),
      exportText(row.url),
      formatExportDateTime(row.publishTime),
      exportNumber(row.playCount),
      exportNumber(row.readCount),
      exportNumber(row.exposureCount),
      exportNumber(row.likeCount),
      exportNumber(row.commentCount),
      exportNumber(row.shareCount),
      exportNumber(row.collectCount),
      formatExportDateTime(row.capturedAt),
    ]
    return isSummary ? [exportText(row.batchTime), ...base] : base
  })

  const postSheet = XLSX.utils.aoa_to_sheet([postHeaders, ...postRows])
  postSheet['!cols'] = isSummary
    ? [
        { wch: 18 }, { wch: 12 }, { wch: 24 }, { wch: 24 }, { wch: 12 }, { wch: 34 }, { wch: 56 }, { wch: 52 },
        { wch: 20 }, { wch: 11 }, { wch: 10 }, { wch: 10 }, { wch: 10 }, { wch: 10 }, { wch: 10 }, { wch: 10 }, { wch: 20 },
      ]
    : [
        { wch: 12 }, { wch: 24 }, { wch: 24 }, { wch: 12 }, { wch: 34 }, { wch: 56 }, { wch: 52 },
        { wch: 20 }, { wch: 11 }, { wch: 10 }, { wch: 10 }, { wch: 10 }, { wch: 10 }, { wch: 10 }, { wch: 10 }, { wch: 20 },
      ]
  XLSX.utils.book_append_sheet(workbook, postSheet, '帖子数据')

  const baseName = safeFilePart(data.schedule.name || data.schedule.accountType || '周期计划')
  const suffix = isSummary
    ? `多轮汇总_${safeFilePart(data.scopeLabel || '全部')}`
    : `单轮_${safeFilePart(data.accounts[0]?.batchTime || data.scopeLabel || '')}`
  XLSX.writeFile(workbook, `${baseName}_${suffix}.xlsx`, { compression: true })
}
