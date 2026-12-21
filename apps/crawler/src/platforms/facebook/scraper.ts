import { assertPublishTime } from "../publish-time.ts";
import { dateRangePosition, nowInDisplayTimeZone } from "../../core/time.ts";
import { pageFetch } from "../../core/page-http.ts";
import { FatalPlatformError } from "../errors.ts";
import {
  createFacebookApiClient,
  FacebookApiError,
  fetchFacebookPagePostsPage,
  fetchFacebookPageProfile,
  fetchFacebookPostDetail,
  normalizeFacebookApiPost,
  normalizeFacebookApiProfile,
  normalizeFacebookContentUrl,
  resolveFacebookDataSource,
  resolveFacebookPageQuery,
} from "./api.ts";
import type { FacebookApiClient, FacebookDataSource, FacebookPageQuery } from "./api.ts";
import { extractFacebookUfiTexts } from "./ufi.ts";
import type { AccountContext, AccountScrapeResult, PlatformScraper } from "../types.ts";

const STOP_AFTER_BEFORE_RANGE = 3;
const STOP_AFTER_EMPTY_PAGES = 2;
const DEFAULT_MAX_PAGES = 200;

type FacebookArgs = {
  sinceTime: number | null;
  untilTime: number | null;
  rangeTimeZone: string;
  limitPages: number;
  maxContents: number;
};

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function decodeJsonFragment(raw) {
  try { return JSON.parse(`"${raw}"`); } catch { return raw; }
}

function firstMatch(text, patterns) {
  for (const pattern of patterns) {
    const match = pattern.exec(text);
    if (match) return match[1] || "";
  }
  return "";
}

function normalizeProfileUrl(href) {
  try {
    const url = new URL(href, "https://www.facebook.com");
    if (!/(^|\.)facebook\.com$/i.test(url.hostname)) return "";
    return `${url.origin}${url.pathname}`;
  } catch {
    return "";
  }
}

function handleFromProfileUrl(href) {
  try {
    const url = new URL(href);
    if (/\/profile\.php$/i.test(url.pathname)) return url.searchParams.get("id") || "";
    return decodeURIComponent(url.pathname.split("/").filter(Boolean).pop() || "");
  } catch {
    return "";
  }
}

function classifyStory(story) {
  for (const attachment of story.attachments || []) {
    const mediaType = attachment?.media?.__typename || attachment?.styles?.attachment?.media?.__typename || "";
    const styleType = attachment?.styles?.__typename || "";
    if (/Video/i.test(mediaType) || /Video/i.test(styleType)) return "视频";
    if (/Photo|Image/i.test(mediaType) || /Photo|Image/i.test(styleType)) return "图片帖";
  }
  return "帖子";
}

function collectStoryObjects(parsedLine) {
  const out = [];
  const data = parsedLine?.data;
  if (!data || typeof data !== "object") return out;
  if (Array.isArray(data)) {
    for (const item of data) {
      const node = item?.node;
      if (node && node.__typename === "Story") out.push(node);
    }
    return out;
  }
  const node = data.node;
  if (!node || typeof node !== "object") return out;
  if (node.__typename === "Story") out.push(node);
  const timeline = node.timeline_list_feed_units;
  if (timeline && Array.isArray(timeline.edges)) {
    for (const edge of timeline.edges) {
      const story = edge?.node;
      if (story && story.__typename === "Story") out.push(story);
    }
  }
  return out;
}

function findPageInfo(node) {
  if (!node || typeof node !== "object") return null;
  if (Array.isArray(node)) {
    for (const item of node) {
      const found = findPageInfo(item);
      if (found) return found;
    }
    return null;
  }
  if (node.end_cursor && typeof node.has_next_page === "boolean") return node;
  if (node.page_info?.end_cursor) return node.page_info;
  for (const value of Object.values(node)) {
    const found = findPageInfo(value);
    if (found) return found;
  }
  return null;
}

function parseFeedResponse(text) {
  const stories = [];
  let pageInfo = null;
  for (const line of String(text || "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed;
    try { parsed = JSON.parse(trimmed); } catch { continue; }
    const info = findPageInfo(parsed);
    if (info) pageInfo = info;
    stories.push(...collectStoryObjects(parsed));
  }
  return { stories, pageInfo };
}

function extractStoryRow(story, account) {
  const contentStory = story.comet_sections?.content?.story;
  const publishSeconds = Number(
    story.creation_time
    ?? story.comet_sections?.timestamp?.story?.creation_time,
  );
  const url = normalizeFacebookContentUrl(contentStory?.wwwURL || story.permalink_url || "");
  if (!url) return null;
  // 时间不能丢：判不出来就没法算窗口，直接把现场数据打进日志并抛错。
  assertPublishTime({ platform: "facebook", account, kind: classifyStory(story), url, publishTime: publishSeconds, source: story });

  const postId = String(story.post_id || contentStory?.post_id || "");
  const actors = contentStory?.actors || [];
  const ownerUrls = actors.map((a) => normalizeProfileUrl(String(a?.url || ""))).filter(Boolean);
  const ownerUrl = ownerUrls[0] || "";
  const ownerHandle = handleFromProfileUrl(ownerUrl);
  const excerpt = String(contentStory?.message?.text || "");
  const feedbackRoot = story.comet_sections?.feedback?.story?.story_ufi_container?.story
    ?.feedback_context?.feedback_target_with_context?.comet_ufi_summary_and_actions_renderer?.feedback;
  const metrics = extractFacebookUfiTexts(feedbackRoot);
  const publishTsMs = publishSeconds * 1000;

  return {
    account,
    index: 0,
    type: classifyStory(story),
    url,
    postId,
    relativeTimeText: "",
    isPinned: false,
    exposureText: "",
    readText: "",
    playText: metrics.playText,
    likeText: metrics.likeText,
    commentText: metrics.commentText,
    shareText: metrics.shareText,
    excerpt,
    visibleText: excerpt,
    publishTime: new Date(publishTsMs).toISOString(),
    publishTimePrecision: "second",
    publishTimeRaw: String(publishSeconds),
    scrapedAt: nowInDisplayTimeZone(),
    networkSource: "graphql",
    networkPublishTime: new Date(publishTsMs).toISOString(),
    networkPublishTsMs: publishTsMs,
    networkPublishTimeRaw: String(publishSeconds),
    networkPublishTimePrecision: "second",
    networkUrl: url,
    networkPostId: postId,
    ownerHandle,
    ownerUrl,
    ownerUrls,
    ownerName: "",
    error: "",
  };
}

function mergeStoryRow(current, incoming) {
  return {
    ...current,
    likeText: incoming.likeText || current.likeText,
    commentText: incoming.commentText || current.commentText,
    shareText: incoming.shareText || current.shareText,
    playText: incoming.playText || current.playText,
    excerpt: String(incoming.excerpt || "").length > String(current.excerpt || "").length ? incoming.excerpt : current.excerpt,
    visibleText: String(incoming.visibleText || "").length > String(current.visibleText || "").length ? incoming.visibleText : current.visibleText,
    isPinned: Boolean(current.isPinned || incoming.isPinned),
    type: current.type === "帖子" ? incoming.type : current.type,
  };
}

function normalizeFacebookLink(link: string): string {
  try {
    const url = new URL(link);
    if (url.hostname === "facebook.com") url.hostname = "www.facebook.com";
    return url.toString();
  } catch {
    return link;
  }
}

async function bootstrap(page, firstLink) {
  let captured = null;
  const onResponse = async (response) => {
    if (captured) return;
    const url = response.url();
    if (!/facebook\.com\/api\/graphql(?:\/|\?|$)/i.test(url)) return;
    let text = "";
    try { text = await response.text(); } catch { return; }
    if (!text.includes("timeline_list_feed_units")) return;
    const request = response.request();
    captured = {
      url: request.url(),
      method: request.method(),
      headers: request.headers(),
      postData: request.postData() || "",
    };
  };
  page.on("response", onResponse);
  try {
    await page.goto(normalizeFacebookLink(firstLink), { waitUntil: "domcontentloaded", timeout: 90000 });
    for (let i = 0; i < 60 && !captured; i++) await page.waitForTimeout(500);
  } finally {
    page.off("response", onResponse);
  }
  const cookies = await page.context().cookies("https://www.facebook.com").catch(() => []);
  if (!cookies.length) console.warn("[http] 未读取到 cookie 列表，继续使用页面当前登录态");
  if (!captured) throw new Error("未能捕获 Facebook feed 请求模板");
  if (!captured.postData.includes("ProfileCometTimelineFeedRefetchQuery")) {
    throw new Error("捕获到的请求模板不是 ProfileCometTimelineFeedRefetchQuery");
  }
  return { cookies, template: captured };
}

/**
 * 在已登录的 Facebook 页面里发 HTTP 请求：
 * - 继承浏览器已有的 cookie / 代理 / TLS；
 * - 不滚动页面、不创建新 DOM。
 */
function profileRequestHeaders() {
  return {
    accept: "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
    "accept-language": "zh-CN,zh;q=0.9",
  };
}

function feedRequestHeaders(template, lsd) {
  const headers = {
    "content-type": "application/x-www-form-urlencoded",
    "x-fb-lsd": lsd,
    "x-fb-friendly-name": template.headers["x-fb-friendly-name"] || "ProfileCometTimelineFeedRefetchQuery",
    accept: "*/*",
    "accept-language": "zh-CN,zh;q=0.9",
  };
  if (template.headers["x-asbd-id"]) headers["x-asbd-id"] = template.headers["x-asbd-id"];
  return headers;
}

async function fetchProfilePage(page, link) {
  const result = await pageFetch(page, normalizeFacebookLink(link), { headers: profileRequestHeaders() });
  const html = result.text;
  if (result.status !== 200) throw new Error(`打开主页失败：HTTP ${result.status}`);
  if (/\/login|checkpoint/i.test(result.url)) throw new Error("Facebook 登录态失效或需要验证");
  const userId = firstMatch(html, [/"userID":"(\d+)"/]);
  const lsd = firstMatch(html, [/"LSD",\[\],\{"token":"([^"]+)"/]);
  const dtsg = firstMatch(html, [/"DTSGInitialData",\[\],\{"token":"([^"]+)"/]);
  if (!userId) throw new Error("主页 HTML 中没有找到 userID（登录态或页面结构异常）");
  if (!lsd || !dtsg) throw new Error("主页 HTML 中没有找到 LSD / DTSG token");
  const followersRaw = firstMatch(html, [/"text":"([^"]*\\u4f4d\\u7c89\\u4e1d)"/]);
  const followingRaw = firstMatch(html, [/"text":"([^"]*\\u5173\\u6ce8[^"]*\\u4eba)"/]);
  const title = firstMatch(html, [/<title[^>]*>([^<]*)<\/title>/i]);
  return {
    userId,
    lsd,
    dtsg,
    followersText: followersRaw ? decodeJsonFragment(followersRaw) : "",
    followingText: followingRaw ? decodeJsonFragment(followingRaw) : "",
    pageTitle: title ? decodeJsonFragment(title.replace(/&amp;/g, "&")) : "",
  };
}

function buildFeedBody(templatePostData, { userId, cursor, lsd, dtsg }) {
  const params = new URLSearchParams(templatePostData);
  const variables = JSON.parse(params.get("variables") || "{}");
  variables.id = userId;
  variables.cursor = cursor;
  if (!variables.count || variables.count < 10) variables.count = 10;
  params.set("variables", JSON.stringify(variables));
  params.set("lsd", lsd);
  params.set("fb_dtsg", dtsg);
  let sum = 0;
  for (const ch of dtsg) sum += ch.charCodeAt(0);
  params.set("jazoest", `2${sum}`);
  return params.toString();
}

async function fetchFeedPage(page, template, { userId, cursor, lsd, dtsg }) {
  const body = buildFeedBody(template.postData, { userId, cursor, lsd, dtsg });
  const result = await pageFetch(page, template.url, {
    method: "POST",
    headers: feedRequestHeaders(template, lsd),
    body,
  });
  const text = result.text;
  if (result.status !== 200) throw new Error(`GraphQL HTTP ${result.status}`);
  if (/"error":1357054/.test(text)) throw new Error("Facebook 拒绝了请求：1357054（cookie/token 或请求参数失效）");
  if (/"error":\d+/.test(text) && !text.includes("timeline_list_feed_units")) {
    const errorCode = firstMatch(text, [/"error":(\d+)/]);
    throw new Error(`Facebook GraphQL 返回错误 ${errorCode || ""}`.trim());
  }
  return parseFeedResponse(text);
}

export type FacebookFeedPageResult = {
  stories: any[];
  pageInfo: { end_cursor?: string; has_next_page?: boolean } | null;
};

export async function collectFacebookFeedPages({
  account,
  args,
  fetchPage,
  sleepFn = sleep,
  log = console.log,
}: {
  account: string;
  args: FacebookArgs;
  fetchPage: (cursor: string | null) => Promise<FacebookFeedPageResult>;
  sleepFn?: (ms: number) => Promise<void>;
  log?: (message: string) => void;
}) {
  const rows = new Map();
  const seenKeys = new Set<string>();
  let cursor: string | null = null;
  let pageCount = 0;
  let consecutiveBefore = 0;
  let emptyPages = 0;
  let lastPageInfo: { end_cursor?: string; has_next_page?: boolean } | null = null;
  let stopReason = "";
  const maxPages = args.limitPages > 0 ? args.limitPages : DEFAULT_MAX_PAGES;

  while (true) {
    if (pageCount >= maxPages) {
      stopReason = `达到最大翻页上限 ${maxPages}`;
      break;
    }
    const { stories, pageInfo } = await fetchPage(cursor);
    lastPageInfo = pageInfo;
    pageCount += 1;

    let pageFresh = 0;
    for (const story of stories) {
      const row = extractStoryRow(story, account);
      if (!row) continue;
      const key = row.postId || row.url;
      const isDuplicate = seenKeys.has(key);
      seenKeys.add(key);
      if (!isDuplicate) pageFresh += 1;

      const position = dateRangePosition(row.publishTime, args);
      if (position === "inside") {
        consecutiveBefore = 0;
        const existing = rows.get(key);
        rows.set(key, existing ? mergeStoryRow(existing, row) : row);
      } else if (position === "after") {
        consecutiveBefore = 0;
      } else if (position === "before" && !row.isPinned && !isDuplicate) {
        consecutiveBefore += 1;
      }
    }

    if (stories.length === 0 || pageFresh === 0) {
      emptyPages += 1;
    } else {
      emptyPages = 0;
    }

    log(`[http] ${account} 第 ${pageCount} 页：本页 ${stories.length} 条（新增 ${pageFresh} 条），窗口内累计 ${rows.size} 条，连续早于窗口 ${consecutiveBefore} 条`);

    if (args.maxContents && rows.size >= args.maxContents) {
      stopReason = `达到内容上限 ${args.maxContents}`;
      break;
    }
    // 不依赖 seenInside：窗口内 0 帖的账号在连续遇到早于 sinceTime 的帖子时也要立即停止，
    // 否则会把整个主页历史翻到底。
    if (args.sinceTime != null && consecutiveBefore >= STOP_AFTER_BEFORE_RANGE) {
      stopReason = `连续 ${consecutiveBefore} 条早于窗口起点`;
      break;
    }
    if (emptyPages >= STOP_AFTER_EMPTY_PAGES) {
      stopReason = `连续 ${emptyPages} 页无新帖子`;
      break;
    }
    if (!pageInfo?.end_cursor || pageInfo.has_next_page === false || pageInfo.end_cursor === cursor) {
      stopReason = "已到最后一页";
      break;
    }
    cursor = pageInfo.end_cursor;
    await sleepFn(600 + Math.floor(Math.random() * 400));
  }

  return {
    rows: [...rows.values()],
    pages: pageCount,
    hasNext: Boolean(lastPageInfo?.has_next_page),
    stopReason,
  };
}

async function scrapeFacebookAccount(page, accountRow, template, args) {
  const profile = await fetchProfilePage(page, accountRow.link);
  const feed = await collectFacebookFeedPages({
    account: accountRow.account,
    args,
    fetchPage: (cursor) => fetchFeedPage(page, template, {
      userId: profile.userId,
      cursor,
      lsd: profile.lsd,
      dtsg: profile.dtsg,
    }),
  });

  return {
    profile,
    rows: feed.rows,
    pages: feed.pages,
    hasNext: feed.hasNext,
    stopReason: feed.stopReason,
  };
}

async function scrapeFacebookViaApi(
  client: FacebookApiClient,
  source: { account: string; link: string; externalAccountId?: string | null; [key: string]: any },
  args: FacebookArgs,
): Promise<AccountScrapeResult> {
  const initialQuery = resolveFacebookPageQuery(source);
  console.log(`[api] ${source.account} 开始抓取（${initialQuery.param}=${initialQuery.value}）`);

  const profileRes = await fetchFacebookPageProfile(client, initialQuery);
  const resolvedPageId = String(profileRes.item?.id || "").trim();
  const profileName = String(profileRes.item?.name || source.account).trim();
  const profileFollowers = profileRes.item?.metrics?.followers ?? "-";
  console.log(
    `[api] ${source.account} 主页资料已获取：${profileName}（id=${resolvedPageId || "-"}，粉丝=${profileFollowers}，request_id=${profileRes.requestId || "-"}）`,
  );

  // 主页帖子列表按数字 ID 查询比按 username 更快（DataXAPI 文档建议）。
  const postsQuery: FacebookPageQuery = /^\d+$/.test(resolvedPageId)
    ? { param: "id", value: resolvedPageId }
    : initialQuery;

  type InWindowEntry = {
    listItem: Record<string, any>;
    row: Record<string, any>;
    listRequestId: string;
  };

  const inWindow = new Map<string, InWindowEntry>();
  const seenKeys = new Set<string>();
  let cursor: string | null = null;
  let pageCount = 0;
  let totalFetched = 0;
  let consecutiveBefore = 0;
  let emptyPages = 0;
  let stopReason = "";
  const maxPages = args.limitPages > 0 ? args.limitPages : DEFAULT_MAX_PAGES;

  while (true) {
    if (pageCount >= maxPages) {
      stopReason = `达到最大翻页上限 ${maxPages}`;
      break;
    }

    const page = await fetchFacebookPagePostsPage(client, { query: postsQuery, cursor });
    pageCount += 1;
    totalFetched += page.items.length;

    let pageFresh = 0;
    for (const item of page.items) {
      const row = normalizeFacebookApiPost(item, source.account, {
        listRequestId: page.requestId,
      });
      if (!row) continue;

      const key = row.postId || row.url;
      const isDuplicate = seenKeys.has(key);
      seenKeys.add(key);
      if (!isDuplicate) pageFresh += 1;

      const position = dateRangePosition(row.publishTime, args);
      if (position === "inside") {
        consecutiveBefore = 0;
        if (!inWindow.has(key)) {
          inWindow.set(key, { listItem: item, row, listRequestId: page.requestId });
        }
      } else if (position === "after") {
        consecutiveBefore = 0;
      } else if (position === "before" && !row.isPinned && !isDuplicate) {
        consecutiveBefore += 1;
      }
    }

    if (page.items.length === 0 || pageFresh === 0) {
      emptyPages += 1;
    } else {
      emptyPages = 0;
    }

    console.log(
      `[api] ${source.account} 第 ${pageCount} 页：本页 ${page.items.length} 条（新增 ${pageFresh} 条），窗口内累计 ${inWindow.size} 条，连续早于窗口 ${consecutiveBefore} 条`,
    );

    if (args.maxContents && inWindow.size >= args.maxContents) {
      stopReason = `达到内容上限 ${args.maxContents}`;
      break;
    }
    if (args.sinceTime != null && consecutiveBefore >= STOP_AFTER_BEFORE_RANGE) {
      stopReason = `连续 ${consecutiveBefore} 条早于窗口起点`;
      break;
    }
    if (emptyPages >= STOP_AFTER_EMPTY_PAGES) {
      stopReason = `连续 ${emptyPages} 页无新帖子`;
      break;
    }
    if (!page.page.hasMore || !page.page.nextCursor || page.page.nextCursor === cursor) {
      stopReason = "已到最后一页";
      break;
    }
    cursor = page.page.nextCursor;
  }

  const targetEntries = args.maxContents > 0
    ? [...inWindow.values()].slice(0, args.maxContents)
    : [...inWindow.values()];

  const contentRows: Record<string, any>[] = [];
  let detailFetched = 0;
  let detailFailed = 0;

  for (const entry of targetEntries) {
    const detailUrl = entry.row.rawPostUrl || entry.row.url;
    try {
      const detailRes = await fetchFacebookPostDetail(client, detailUrl);
      detailFetched += 1;
      const mergedRow = normalizeFacebookApiPost(entry.listItem, source.account, {
        detailItem: detailRes.item,
        detailRequestId: detailRes.requestId,
        detailFetchedAt: detailRes.fetchedAt,
        listRequestId: entry.listRequestId,
      });
      contentRows.push(mergedRow || entry.row);
    } catch (error: any) {
      if (error instanceof FacebookApiError && error.fatal) {
        throw error;
      }
      detailFailed += 1;
      const reason = error?.message || String(error);
      console.warn(`[api] ${source.account} 帖子详情获取失败（保留列表字段，缺分享/播放数）${detailUrl}：${reason}`);
      contentRows.push({
        ...entry.row,
        dataxDetailError: reason,
      });
    }
  }

  const accountRow = normalizeFacebookApiProfile(profileRes.item, source, {
    requestId: profileRes.requestId,
    fetchedAt: profileRes.fetchedAt,
    pages: pageCount,
    fetched: totalFetched,
    detailFetched,
    detailFailed,
  });

  console.log(
    `[api] ${source.account}: pages=${pageCount} contents=${contentRows.length} detail=${detailFetched}/${targetEntries.length}`
    + `${detailFailed ? ` (detailFailed=${detailFailed})` : ""}${stopReason ? ` (${stopReason})` : ""}`,
  );
  return { accountRow, contentRows };
}

export type FacebookScraperOptions = {
  source?: FacebookDataSource;
  apiClient?: FacebookApiClient;
  maxPages?: number;
};

export function createFacebookScraper(options: FacebookScraperOptions = {}): PlatformScraper {
  const dataSource = resolveFacebookDataSource({
    source: options.source,
    hasApiClient: Boolean(options.apiClient),
  });
  const apiPreferred = dataSource === "api";

  let apiClient: FacebookApiClient | null = options.apiClient ?? null;
  let template: any = null;

  return {
    code: "facebook",
    name: "Facebook",
    requiresBrowser: !apiPreferred,

    async prepare(ctx) {
      if (apiPreferred) {
        if (!apiClient) {
          apiClient = await createFacebookApiClient({ workspace: process.cwd() });
        }
        if (!apiClient.enabled) {
          throw new FatalPlatformError("Facebook API 未启用：缺少 DATAXAPI_API_KEY");
        }
        console.log("已启用 Facebook 数据源：DataXAPI（不需要浏览器）");
        return;
      }

      if (!ctx.accounts?.length) throw new Error("Facebook 缺少账号，无法 bootstrap");
      console.log("正在捕获 Facebook feed 请求模板...");
      const boot = await bootstrap(ctx.page, ctx.accounts[0].link);
      template = boot.template;
      console.log("Facebook feed 请求模板已捕获");
    },

    async scrapeAccount(ctx: AccountContext): Promise<AccountScrapeResult> {
      const source = ctx.account;
      const maxPagesEnv = Number(options.maxPages ?? process.env.FACEBOOK_MAX_PAGES ?? DEFAULT_MAX_PAGES);
      const args: FacebookArgs = {
        sinceTime: ctx.sinceTsMs,
        untilTime: ctx.untilTsMs,
        rangeTimeZone: process.env.SCRAPE_TIMEZONE || "Asia/Shanghai",
        limitPages: Number.isFinite(maxPagesEnv) && maxPagesEnv > 0 ? maxPagesEnv : DEFAULT_MAX_PAGES,
        maxContents: ctx.limit,
      };

      if (apiPreferred) {
        if (!apiClient) throw new Error("Facebook API client 未初始化");
        try {
          return await scrapeFacebookViaApi(apiClient, source, args);
        } catch (error: any) {
          if (error instanceof FacebookApiError && error.fatal) {
            throw new FatalPlatformError(`Facebook API 抓取已停止：${error.message}`);
          }
          throw error;
        }
      }

      if (!template) throw new Error("Facebook feed 请求模板未初始化");

      console.log(`[http] ${source.account} 开始抓取`);
      const result = await scrapeFacebookAccount(ctx.page, source, template, args);
      const accountRow = {
        account: source.account,
        link: source.link,
        profileUrl: source.link,
        followersText: result.profile.followersText,
        followingText: result.profile.followingText,
        externalAccountId: result.profile.userId,
        pageTitle: result.profile.pageTitle,
        scrapedAt: nowInDisplayTimeZone(),
        error: "",
      };
      console.log(`[http] ${source.account}: pages=${result.pages} contents=${result.rows.length}${result.stopReason ? ` (${result.stopReason})` : ""}`);
      return { accountRow, contentRows: result.rows };
    },
  };
}
