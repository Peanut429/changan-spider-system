# PROJECT.md

## 当前进度

- 2026-12-09 账号主页链接唯一化改造 + 生产库存量数据安全清洗：
  - 新增共用规范化模块 `packages/db/src/account-url.ts`（`normalizeAccountUrl`）：仅 Facebook `/profile.php?id=...` 保留 `id` 参数，其余平台全部剥离 query 与子 tab（如 LinkedIn `/posts/?feedView=all`、TikTok `?lang=en`），除 YouTube `/channel/UC...` 区分大小写外统一小写，`handle` 由规范化链接唯一推导。
  - `social_accounts` 新增 `canonical_url` 列与唯一索引 `uq_social_accounts_platform_canonical_url(platform_id, canonical_url)`（保留原 `(platform_id, handle)` 索引，向后兼容线上未更新的旧爬虫）。
  - 生产库先在 RDS 库内建立备份 schema `backup_20261209`（含 `rollback.sql` 与 650 任务清洗前后基线，脚本见 `.backfill/2026-12-09-account-url-dedup/`），单事务合并 126 组重复账号（690 → 561）、合并 4,032 对重复帖子（51,116 → 47,084）、规范化 561 条链接与 handle；647/650 个历史任务覆盖率与帖子数 0 差异（仅 3 个 `中南美-月报` LinkedIn 任务反映 `changan-el-salvador-8826543aa` 合并启用变化，帖子数完全一致），0 新增孤儿记录、0 行指标丢失。
  - 前后端改造：`api.server.ts` 导入/新建/编辑全部按 `canonical_url` 判重，新增 `POST /api/accounts/:id/merge` 一键合并接口；`account-dialog.tsx` 自动规范化 URL 并推导只读 `handle`，编辑冲突时展示冲突账号分组并提供一键合并；`excel-import-preview.tsx` 复用共用规范化模块并补上 `TicTok` 拼写映射；`apps/crawler/src/db/repositories/accounts.ts` 同步写入 `canonical_url`。
- 2026-12-08 远程服务器还在跑旧代码，今天的任务（`metric_day_key=20261208`）粉丝数又是空的，已按同一套流程回填 18 行：`.backfill/2026-12-08-youtube-followers/`（`metrics-before.csv` / `update.sql` / `rollback.sql`）。
- 2026-12-07 YouTube 粉丝数恢复（`apps/crawler/src/platforms/youtube/http.ts`）：
  - 起因：YouTube 从 12-04 起灰度把频道头的「订阅者/视频」文案换成内联图标，可见文本只剩数字（`"3.7万312"`），完整文案只留在 `accessibilityLabel`（`"3.7万位订阅者、312 个视频"`）。代码只读 `part.text.content`，正则要求出现 subscribers/videos 字样 → `followersText` 恒为空且不报错。
  - 改法：快照里额外透传 `accessibilityLabel` 到 `metricLabels`，`followersText` 再按标签兜一次；`SUBSCRIBER_PATTERNS` 放开 `thousand/million/billion`（英文标签是 "39 thousand subscribers"）。**只动粉丝获取，`postsText` 逻辑未改。**
  - 导出 `parseChannelSnapshot` 并补 4 条单测（旧版/新版/英文标签/无标签不误判）。
- 2026-12-07 回填今天（`metric_day_key=20261207`）32 行 YouTube 粉丝数，`followers_count` 与 `raw_metric_json.followersText` 一起补；备份与回滚见 `.backfill/2026-12-07-youtube-followers/`（`metrics-before.csv` / `update.sql` / `rollback.sql`）。

- 2026-11-27 `apps/web/src/components/excel-import-preview.tsx`：Excel 导入预览的异常行不再被截断。
  - 预览改为「前 50 行 + 全部异常行」（原来只渲染前 50 行，异常行超出行数就完全不可见）。
  - 新增「只看异常（N）」筛选；新增可折叠异常清单：Excel 行号 / 平台 / 原始账号 / 原因 / 链接，默认展开。
  - 异常计数改为全量统计（原来只算前 50 行，与按钮上的「跳过 N 行」对不上）。
  - 表格新增「行」列，显示 Excel 原始行号，方便回文件里定位。
  - 链接不合格时不再从路径硬猜账号标识（`/share/x`、`/add/x` 曾显示成 `share`、`add`），改为显示表格里原本的账号名兜底。
- 2026-11-27 手动「添加账号」不再因「同平台同 handle 已存在」直接报错（`api.server.ts` 的 `saveAccount`）：
  - 账号是平台级实体、分组只是标签，所以命中已有账号时改为复用原记录、只追加所选分组（`on conflict do nothing`），不再 insert 撞 `uq_social_accounts_platform_handle`。
  - 不复用时不覆盖原账号的显示名 / 主页链接；返回 `merged / mergedGroups / existingProfileUrl`，前端 toast 提示「已在号库中，已加入分组 X」并说明保留了原链接。
  - Excel 导入（`importAccounts`）本来就是复用 + 追加分组，两条入口行为现在一致。

## 待办

- **远程服务器还没更新 crawler 代码**，不打补丁的话每天的任务照样抓空粉丝数（12-08 已经中招）。
- 12-04 ~ 12-06 的 YouTube 粉丝数仍是空的，需要同法回填（重抓后 update）。
- YouTube 视频数（`postsText` / `posts_count`）从 12-04 起也不对（裸数字或空），本次按要求没修。
- 线上跑抓取的机器版本可能≠仓库 HEAD（今天的 `postsText` 裸数字用 HEAD 代码复现不出来），部署前先确认那台机器的 checkout。
- `platformCode` 映射缺 `TicTok` 拼写（`中东非周报账号.xlsx` 里有 6 处），目前靠「从链接识别平台」兜底；链接列为空会误判「缺少平台」。
- 系统只支持 YouTube/IG/X/FB/TikTok/LinkedIn，Snapchat 账号只能被跳过；要支持需在平台侧新增。
- Facebook 分享短链（如 `facebook.com/share/15W8hriw5D`）无法自动还原成主页链接，只能人工换成标准主页。
- 线上/部署实例需要重新构建部署后才会带上本次改动。
- 「添加账号」里账号类型默认选中第一个类型（总部），新建时容易误挂分组；是否需要改成「默认不选」待定。

## 踩过的坑

- `error_code` 为空 != 抓到了指标：YouTube 那个 bug 是「成功但字段空」，排查要看 `raw_metric_json.followersText`，别只看错误码。
- 频道头的数字可能被并进同一个 text（`"3.7万312"`），`parseLocalizedNumber` 会把视频数当后缀一起吞、算出看着像对的 37000。宁可返回空，也不要让裸文本进解析。
- 预览原先只渲染前 50 行，异常计数也只统计这 50 行，所以「跳过 2 行」在界面上完全看不到是哪两行；统计口径必须用全量 `normalizedRows`。
- 本机 3000 端口被别的项目（sungrow）占着，`pnpm dev:web` 会自动换到 3001；界面验证用 `.ui-review` 的 python playwright + `channel="chrome"`，默认 base 路径是 `/social-data/`。
- `apps/web/.env` 直连阿里云生产库（`changan_social_data`），本机没有 Postgres、Docker 也没起，所以接口级验证只能用真实库 + 可回滚 SQL（事务里 `rollback`）或零副作用请求（提交已存在的账号 + 已存在的分组）；`pnpm dev:web` 起的临时实例要记得关。
