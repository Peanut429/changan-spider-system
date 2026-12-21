import { assertPublishTime } from "../publish-time.ts";
import { dateRangePosition } from "../../core/time.ts";
import { activityIdsFromRsc, parseRscFeed } from "./rsc-parser.ts";
import type { RscPost } from "./rsc-parser.ts";
import { pageFetch } from "../../core/page-http.ts";
import { FatalPlatformError } from "../errors.ts";
import {
  canonicalLinkedInCompanyUrl,
  canonicalLinkedInPersonalUrl,
  createLinkedInApiClient,
  fetchLinkedInCompanyPostsPage,
  fetchLinkedInCompanyProfile,
  fetchLinkedInUserPosts,
  fetchLinkedInUserProfile,
  LINKEDIN_API_PAGE_SIZE,
  LinkedInApiError,
  normalizeLinkedInApiPost,
  normalizeLinkedInProfile,
} from "./api.ts";
import type { LinkedInApiClient } from "./api.ts";
import type { AccountContext, AccountScrapeResult, PlatformScraper } from "../types.ts";

type LinkedInArgs = {
  sinceTime: number | null;
  untilTime: number | null;
  rangeTimeZone: string;
  limit: number;
  waitTimeoutMs: number;
};

export type LinkedInTarget =
  | { kind: "company"; slug: string; url: string }
  | { kind: "personal"; slug: string; vanityName: string; profileUrl: string; activityUrl: string }
  | { kind: "other"; url: string };

function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function parseLinkedInTarget(input: string): LinkedInTarget {
  const url = new URL(input);
  // 国家子域（de/uk/fr...）和 www 是同一个页面，但页面内 fetch 会变成跨源；
  // 统一到 www，保证分页请求和页面同源。
  if (/(^|\.)linkedin\.com$/i.test(url.hostname)) {
    url.hostname = "www.linkedin.com";
  }
  url.hash = "";
  url.search = "";
  const parts = url.pathname.split("/").filter(Boolean);
  const lowerParts = parts.map((p) => p.toLowerCase());

  const companyIndex = lowerParts.indexOf("company");
  if (companyIndex >= 0 && parts[companyIndex + 1]) {
    const slug = parts[companyIndex + 1];
    url.pathname = `/company/${slug}/posts/`;
    url.searchParams.set("feedView", "all");
    return { kind: "company", slug, url: url.toString() };
  }

  const inIndex = lowerParts.indexOf("in");
  if (inIndex >= 0 && parts[inIndex + 1]) {
    const slug = parts[inIndex + 1];
    const vanityName = safeDecodeURIComponent(slug);
    const profileUrl = `https://www.linkedin.com/in/${slug}/`;
    const activityUrl = `https://www.linkedin.com/in/${slug}/recent-activity/all/`;
    return { kind: "personal", slug, vanityName, profileUrl, activityUrl };
  }

  if (!url.pathname.endsWith("/")) {
    url.pathname += "/";
  }
  return { kind: "other", url: url.toString() };
}

export function normalizeCompanyPostsUrl(input) {
  const target = parseLinkedInTarget(input);
  if (target.kind === "company") return target.url;
  if (target.kind === "personal") return target.activityUrl;
  return target.url;
}

function isFatalAccountError(error) {
  const message = String(error?.message || error || "");
  return /未登录|登录 LinkedIn|无法连接到 Chrome/i.test(message);
}

const INVALID_COMPANY_LINK_MESSAGE = "链接不对，逆风车下";

function isUnavailableLinkedInUrl(url: string): boolean {
  try {
    const path = new URL(url).pathname.replace(/\/+$/, "");
    return path === "/company/unavailable" || path === "/in/unavailable" || path === "/404";
  } catch {
    return false;
  }
}

function isLinkedInLoginUrl(url: string): boolean {
  try {
    const path = new URL(url).pathname;
    return /^\/(?:login|uas\/login|authwall|checkpoint|signup)\b/i.test(path);
  } catch {
    return false;
  }
}

function assertCompanyPageAvailable(page): void {
  const currentUrl = page.url();
  if (isLinkedInLoginUrl(currentUrl)) {
    throw new Error("未登录 LinkedIn，请先在浏览器中登录");
  }
  if (isUnavailableLinkedInUrl(currentUrl)) {
    throw new Error(INVALID_COMPANY_LINK_MESSAGE);
  }
}

function isInvalidCompanyLinkError(error): boolean {
  return String(error?.message || error || "") === INVALID_COMPANY_LINK_MESSAGE;
}

// ── 内容行构建（对齐 persistScrapeAccountResult 的字段） ──

function toContentRows(posts, source, args) {
  let rows = posts.map((post) => {
    // 时间是 activityId 里编的 Snowflake 时间戳；推不出来就是上游 ID 格式变了，不能丢。
    assertPublishTime({ platform: "linkedin", account: source.account, kind: "帖子", url: post.url, publishTime: post.publishIso, source: post });
    return {
    account: source.account,
    activityId: post.activityId,
    url: post.url,
    title: "",
    excerpt: post.excerpt || "",
    publishTime: post.publishIso,
    likeText: post.likeCount != null ? String(post.likeCount) : "",
    commentText: post.commentCount != null ? String(post.commentCount) : "",
    shareText: post.repostCount != null ? String(post.repostCount) : "",
    type: "帖子",
    };
  });
  // 只保留抓取窗口内的内容
  rows = rows.filter((row) => dateRangePosition(row.publishTime, args) === "inside");

  // 注意：之前加的“按正文去重”会误伤——正文抽取是按顺序对齐的，不同帖子可能被抽成同一段
  // 导致被当成重复删掉（BYD 213 → 203 就是被误删了 10 条）。这里先去掉这种不可靠的去重；
  // 真正要“只算当前帖、去掉转发”，需要更可靠的“转发关系”判断（activity 里嵌的 share/ugc
  // 指向另一条 activity），而不是按一个不可靠的正文键去重。

  if (args.limit && rows.length > args.limit) rows = rows.slice(0, args.limit);
  return rows;
}

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#(?:39|x27);/gi, "'");
}

function stripNonVisibleHtml(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ");
}

const GENERIC_LINKEDIN_TITLE_PARTS = new Set([
  "linkedin",
  "领英",
  "动态",
  "活动",
  "activity",
  "posts",
  "recent activity",
  "feed",
  "login",
  "sign in",
  "登录",
]);

export type PersonalProfileHtmlResult = {
  valid: boolean;
  displayName: string;
  followersText: string;
  hasEmptyFeedCopy: boolean;
  activityCount: number;
};

/**
 * 解析个人动态页（/in/<slug>/recent-activity/all/）HTML：
 *   - 个人主页 SSR 里普通账号常不带粉丝数，但动态页 HTML 稳定带有「关注者 N」或「N followers」；
 *   - title 形如「动态 | Changan El Salvador | LinkedIn」或「Activity | Bill Gates | LinkedIn」；
 *   - 无效个人链接也会返回 HTTP 200，但 title 会退化成「LinkedIn / 领英 | LinkedIn」且没有任何资料信号。
 */
export function parsePersonalProfileHtml(html: string): PersonalProfileHtmlResult {
  const titleMatch = html.match(/<title>([^<]*)<\/title>/i);
  const rawTitle = titleMatch ? decodeHtmlEntities(titleMatch[1]).trim() : "";
  const titleParts = rawTitle
    .split("|")
    .map((part) => part.trim())
    .filter(Boolean);
  const namePart = titleParts.find((part) => !GENERIC_LINKEDIN_TITLE_PARTS.has(part.toLowerCase())) || "";

  const visibleText = stripNonVisibleHtml(html);
  const followers =
    visibleText.match(/([\d.,]+\s*万?)\s*位关注者/)
    || visibleText.match(/关注者\s*([\d.,]+\s*万?)/)
    || visibleText.match(/([\d.,]+[KMB]?)\s*followers\b/i)
    || visibleText.match(/\bfollowers\s*([\d.,]+[KMB]?)/i);
  const followersText = followers ? followers[1].trim() : "";

  // 只看可见正文，不扫描 <script> 里的客户端文案字典（无效页面同样会打包“目前没有可查看的内容”模板）。
  const hasEmptyFeedCopy = containsEmptyFeedCopy(visibleText);
  const activityCount = activityIdsFromRsc(html).length;
  const valid = Boolean(namePart || followersText || activityCount > 0 || hasEmptyFeedCopy);

  return {
    valid,
    displayName: namePart,
    followersText,
    hasEmptyFeedCopy,
    activityCount,
  };
}

// ── 账号资料（公司头 / 个人头） ──

// 只取公司页 HTML 里的资料，不渲染页面；这样跳过主页导航时也能拿到 followers。
async function collectProfileFromHtml(page, source) {
  const response = await pageFetch(page, source.link);
  if (response.status !== 200) throw new Error(`HTTP ${response.status}`);
  const html = response.text;

  const text = html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
  const followers = text.match(/([\d.,]+\s*万?)\s*位关注者/) || text.match(/([\d.,]+[KMB]?)\s*followers/i);
  const title = html.match(/<title>([^<]*)<\/title>/i);
  const displayName = title ? decodeHtmlEntities(title[1]).split(/[:：]/)[0].trim() : "";

  return {
    ...source,
    displayName: displayName || source.account,
    followersText: followers ? followers[1].trim() : "",
    followingText: "",
    postsText: "",
  };
}

async function collectPersonalProfileFromHtml(page, source, activityUrl: string) {
  const response = await pageFetch(page, activityUrl);
  if (isLinkedInLoginUrl(response.url)) {
    throw new Error("未登录 LinkedIn，请先在浏览器中登录");
  }
  if (response.status === 404 || isUnavailableLinkedInUrl(response.url)) {
    throw new Error(INVALID_COMPANY_LINK_MESSAGE);
  }
  if (response.status !== 200) throw new Error(`HTTP ${response.status}`);

  const parsed = parsePersonalProfileHtml(response.text);
  if (!parsed.valid) {
    throw new Error(INVALID_COMPANY_LINK_MESSAGE);
  }

  return {
    ...source,
    displayName: parsed.displayName || source.account,
    followersText: parsed.followersText,
    followingText: "",
    postsText: "",
  };
}

// 没有动态的账号也要落一条账号指标（粉丝数等）。公司页 HTML 读不到时退化成账号名，
// 不因为资料缺失把“0 条动态”变成一条失败记录。
async function collectEmptyAccountProfile(page, source) {
  try {
    return await collectProfileFromHtml(page, source);
  } catch (error: any) {
    console.error(`账号 ${source.account} 资料读取失败（不影响 0 条记录）：${error?.message || error}`);
    return {
      ...source,
      displayName: source.account,
      followersText: "",
      followingText: "",
      postsText: "",
    };
  }
}

// ── RSC feed 抓取 ──

// 公司动态只需要文字和互动数，不需要图片/视频。整条 feed 滚下来会渲染几百条帖子，
// 图片和视频是页面内存的大头；在请求层直接拦掉，避免渲染进程内存被顶爆。
async function blockHeavyResources(page) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Fetch.enable", {
    patterns: [
      { urlPattern: "*", resourceType: "Image", requestStage: "Request" },
      { urlPattern: "*", resourceType: "Media", requestStage: "Request" },
      // 原生视频经常走 media.licdn.com 的 XHR/MSE 分片，resourceType 不一定是 Media；
      // 按域名再拦一层，图片/视频/封面都不会进渲染进程。
      { urlPattern: "*media.licdn.com*", requestStage: "Request" },
      { urlPattern: "*video.licdn.com*", requestStage: "Request" },
    ],
  });
  cdp.on("Fetch.requestPaused", (event) => {
    cdp.send("Fetch.failRequest", {
      requestId: event.requestId,
      errorReason: "BlockedByClient",
    }).catch(() => {});
  });
  console.log("已拦截图片/视频请求（只保留文字和互动数），降低页面内存占用。");
}

const PAGINATION_PAGE_SIZE = 10;
const PAGINATION_MIN_DELAY_MS = 3000;
const PAGINATION_MAX_DELAY_MS = 5000;
const PAGINATION_MAX_PAGES = 200;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function requestPayload(request) {
  try {
    return JSON.parse(request.body).clientArguments?.payload ?? null;
  } catch {
    return null;
  }
}

function sanitizeHeaders(headers) {
  const copy = { ...headers };
  for (const key of ["cookie", "content-length", "host", "connection", "origin"]) {
    delete copy[key];
  }
  return copy;
}

async function waitForPaginationRequest(requests, predicate, timeoutMs = 15000) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    const found = [...requests].reverse().find(predicate);
    if (found) return found;
    await sleep(250);
  }
  return null;
}

function replaceOrganizationId(body, fromOrganizationId, toOrganizationId) {
  if (fromOrganizationId === toOrganizationId) return body;
  return body
    .split(`"organizationId":"${fromOrganizationId}"`).join(`"organizationId":"${toOrganizationId}"`)
    .split(`organizationFeed_${fromOrganizationId}_`).join(`organizationFeed_${toOrganizationId}_`);
}

async function fetchPagination(page, connection, body) {
  const result = await pageFetch(page, connection.url, {
    method: "POST",
    headers: connection.headers,
    body,
  });
  if (result.status !== 200) {
    throw new Error(`LinkedIn 分页请求失败：HTTP ${result.status}`);
  }
  return result.text;
}

function capturePaginationRequests(page, requests) {
  const handler = (req) => {
    if (!/rsc-action\/actions\/pagination/.test(req.url())) return;
    requests.push({
      url: req.url(),
      headers: req.headers(),
      body: req.postData() || "",
      at: Date.now(),
    });
  };
  page.on("request", handler);
  return () => page.off("request", handler);
}

const TEMPLATE_CAPTURE_ATTEMPTS = 3;
const ORGANIZATION_DISCOVERY_ATTEMPTS = 3;
const ACCOUNT_SCRAPE_ATTEMPTS = 3;
const RETRY_DELAY_MS = 3000;

// 公司页顶卡组件的 componentkey 形如 pages.topCard.<organizationId> / pages.section.StickyTopCard.<organizationId>，
// 这是页面 SSR 里就带的结构化数据，不依赖文案，也不用等分页请求。
async function readCompanyOrganizationId(page) {
  return page.evaluate(() => {
    const keys = [...document.querySelectorAll("[componentkey]")].map((el) => el.getAttribute("componentkey"));
    for (const key of keys) {
      const match = String(key || "").match(/(?:pages\.topCard\.|StickyTopCard\.|organizationFollowDrawer[-.])(\d+)/);
      if (match) return match[1];
    }
    return null;
  });
}

// 打开一个公司页，切一次“最新”，抓一个 count=3 的分页请求作为模板：
//   - initialBody 用来请求每个 organization 的第一页并拿 token；
//   - pageBody 复用同一个结构，翻页时再改 count/startIndex/token。
// 公司页没有动态时没有排序控件、也没有分页请求，返回 { kind: "empty" }，不是失败。
async function captureTemplateOnce(page, source) {
  const requests = [];
  const detach = capturePaginationRequests(page, requests);
  try {
    await page.goto(source.link, { waitUntil: "domcontentloaded", timeout: 90000 }).catch(() => null);
    await page.waitForTimeout(3000);
    assertCompanyPageAvailable(page);
    try {
      await ensureSortRecent(page, 15000, () => {
        requests.length = 0;
      });
    } catch (error) {
      if (isEmptyCompanyFeedError(error)) {
        console.log(`公司页没有动态，跳过模板抓取：${source.link}`);
        return { kind: "empty" };
      }
      throw error;
    }

    const initial = await waitForPaginationRequest(requests, (request) => {
      const payload = requestPayload(request);
      return payload?.count === 3 && !payload.token;
    }, 15000);
    if (!initial) throw new Error("没有捕获到排序后的初始分页请求，无法生成 HTTP 分页模板。");
    const organizationId = String(requestPayload(initial).organizationId);

    console.log(`模板已就绪：organizationId=${organizationId}（count=3 模板，翻页时再改 count/startIndex/token）`);
    return {
      kind: "template",
      organizationId,
      initialBody: initial.body,
      // 翻页只需要这个结构，scrapeAccountViaHttp 会自己改 count/startIndex/token。
      // 不再等页面发出 count=10 请求，避免页面没滚动/没加载下一页时整条任务挂掉。
      pageBody: initial.body,
      connection: { url: initial.url, headers: sanitizeHeaders(initial.headers) },
    };
  } finally {
    detach();
  }
}

// 模板抓取失败通常是页面/接口还没就绪（15 秒内没等到分页请求），不是账号问题，重试同一页即可。
// 公司页没有动态是确定结果（{ kind: "empty" }），不重试。
async function captureTemplate(page, source) {
  let lastError = null;
  for (let attempt = 1; attempt <= TEMPLATE_CAPTURE_ATTEMPTS; attempt++) {
    console.log(`LinkedIn 模板页（第 ${attempt}/${TEMPLATE_CAPTURE_ATTEMPTS} 次）：${source.link}`);
    try {
      return await captureTemplateOnce(page, source);
    } catch (error) {
      lastError = error;
      if (isInvalidCompanyLinkError(error) || isFatalAccountError(error)) throw error;
      console.error(`模板抓取失败（第 ${attempt}/${TEMPLATE_CAPTURE_ATTEMPTS} 次）：${error.message}`);
      if (attempt < TEMPLATE_CAPTURE_ATTEMPTS) await sleep(RETRY_DELAY_MS);
    }
  }
  throw lastError;
}

// 只有账号还没有 organizationId 时才走这里：打开公司页，从顶卡组件的 componentkey 里读 organizationId。
// 读不到时再退回最早的方案：等页面发出一次分页请求，从 payload 里读。
async function discoverOrganizationIdOnce(page, source) {
  const requests = [];
  const detach = capturePaginationRequests(page, requests);
  try {
    await page.goto(source.link, { waitUntil: "domcontentloaded", timeout: 90000 }).catch(() => null);
    assertCompanyPageAvailable(page);
    // 等顶卡渲染出来（有 componentkey）；这是页面结构信号，不用固定 sleep 猜。
    await page.waitForFunction(() => {
      return [...document.querySelectorAll("[componentkey]")]
        .some((el) => /(?:pages\.topCard\.|StickyTopCard\.)/.test(el.getAttribute("componentkey") || ""));
    }, null, { timeout: 15000 }).catch(() => null);
    const organizationIdFromDom = await readCompanyOrganizationId(page);
    if (organizationIdFromDom) {
      return { organizationId: organizationIdFromDom, connection: null };
    }

    const hasOrganizationId = (item) => Boolean(requestPayload(item)?.organizationId);
    let request = await waitForPaginationRequest(requests, hasOrganizationId, 10000);
    if (!request) {
      await page.mouse.move(400, 400).catch(() => {});
      await page.mouse.wheel(0, 1200).catch(() => {});
      request = await waitForPaginationRequest(requests, hasOrganizationId, 10000);
    }
    if (!request) throw new Error(`账号 ${source.account} 没有捕获到分页请求，无法解析 organizationId。`);

    const organizationId = String(requestPayload(request).organizationId);
    return {
      organizationId,
      connection: { url: request.url, headers: sanitizeHeaders(request.headers) },
    };
  } finally {
    detach();
  }
}

async function discoverOrganizationId(page, source) {
  let lastError = null;
  for (let attempt = 1; attempt <= ORGANIZATION_DISCOVERY_ATTEMPTS; attempt++) {
    console.log(`账号 ${source.account} 没有 organizationId，打开主页解析（第 ${attempt}/${ORGANIZATION_DISCOVERY_ATTEMPTS} 次）：${source.link}`);
    try {
      return await discoverOrganizationIdOnce(page, source);
    } catch (error) {
      lastError = error;
      if (isInvalidCompanyLinkError(error) || isFatalAccountError(error)) throw error;
      console.error(`账号 ${source.account} 解析 organizationId 失败（第 ${attempt}/${ORGANIZATION_DISCOVERY_ATTEMPTS} 次）：${error.message}`);
      if (attempt < ORGANIZATION_DISCOVERY_ATTEMPTS) await sleep(RETRY_DELAY_MS);
    }
  }
  throw lastError;
}

// ── 空状态判断 ──

// 主页一条动态都没有时，页面不渲染 feed：公司页显示“还没有动态”等，个人动态页显示“目前没有可查看的内容”等。
// 这种情况是“0 条”，不是抓取失败；文案随账号语言变，中英文都收几条。
const EMPTY_FEED_COPY = /还没有动态|暂无企业快讯|暂时没有动态|还没有发布|目前没有可查看的内容|最近没有动态|Nothing to see for now|No posts yet|No updates yet|No company updates|hasn['’]t posted|has not posted/i;

// RSC 响应里的中文可能是 \uXXXX 转义，原始文本和反转义后的文本都看一遍。
function containsEmptyFeedCopy(text) {
  if (EMPTY_FEED_COPY.test(text)) return true;
  if (!/\\u[0-9a-fA-F]{4}/.test(text)) return false;
  return EMPTY_FEED_COPY.test(
    text.replace(/\\u([0-9a-fA-F]{4})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16))),
  );
}

/** 公司页没有任何动态：按 0 条入库，不当抓取失败。 */
class EmptyCompanyFeedError extends Error {
  constructor() {
    super("LinkedIn 公司页没有动态");
    this.name = "EmptyCompanyFeedError";
  }
}

function isEmptyCompanyFeedError(error) {
  return error?.name === "EmptyCompanyFeedError";
}

export type CompanyFeedSnapshot = {
  text: string;
  hasSortControl: boolean;
  hasPost: boolean;
  hasHeader: boolean;
};

/**
 * 公司页 feed 的状态：
 *   control  排序控件在 → 正常的有动态页面
 *   empty    明确显示“还没有动态”
 *   posts    有帖子但没有排序控件 → 页面结构变了，要报错
 *   blank    什么都没认出来（页面还没渲染完，或者整页没加载出来）
 *
 * 先判排序控件：有控件的页面一定是正常 feed，帖子正文里恰好出现“还没有动态”也不会被误判成空账号。
 */
export function classifyCompanyFeed(
  snapshot: CompanyFeedSnapshot,
): "control" | "empty" | "posts" | "blank" {
  if (snapshot.hasSortControl) return "control";
  if (EMPTY_FEED_COPY.test(snapshot.text)) return "empty";
  if (snapshot.hasPost) return "posts";
  return "blank";
}

async function readCompanyFeedSnapshot(page): Promise<CompanyFeedSnapshot> {
  return page.evaluate(() => {
    const text = (document.body?.innerText || "").replace(/\s+/g, " ").slice(0, 100000);
    const buttons = [...document.querySelectorAll('[role="button"]')];
    const hasSortControl = buttons.some((el) =>
      /^排序条件/.test((el.innerText || "").replace(/\s+/g, " ").trim()));
    const hasPost = Boolean(document.querySelector(
      'a[href*="urn:li:activity"], [data-urn*="urn:li:activity"], [componentkey*="update-card"], [componentkey*="feed-commentary"]',
    ));
    const hasHeader = [...document.querySelectorAll("[componentkey]")]
      .some((el) => /(?:pages\.topCard\.|StickyTopCard\.)/.test(el.getAttribute("componentkey") || ""))
      || Boolean(document.querySelector("h1"));
    return { text, hasSortControl, hasPost, hasHeader };
  }).catch(() => ({ text: "", hasSortControl: false, hasPost: false, hasHeader: false }));
}

const FEED_STATE_POLL_MS = 500;

// 等页面自己给出结论。中途滚一下，避免 feed 因为没滚动而一直不渲染。
async function waitForCompanyFeed(page, timeoutMs) {
  const startedAt = Date.now();
  let snapshot = await readCompanyFeedSnapshot(page);
  let state = classifyCompanyFeed(snapshot);
  let nudged = false;
  while (state === "blank" && Date.now() - startedAt < timeoutMs) {
    if (!nudged && Date.now() - startedAt > timeoutMs / 2) {
      nudged = true;
      await page.mouse.move(400, 400).catch(() => {});
      await page.mouse.wheel(0, 900).catch(() => {});
    }
    await page.waitForTimeout(FEED_STATE_POLL_MS);
    snapshot = await readCompanyFeedSnapshot(page);
    state = classifyCompanyFeed(snapshot);
  }
  return { state, snapshot };
}

// 抓取失败后的二次确认：打开公司页看看是不是“压根没有动态”。
// 只有公司头已经渲染、并且完全没有 feed 迹象时才认定为空账号；确认不了就返回 null，交给原来的失败流程。
async function confirmEmptyCompanyFeed(page, source) {
  try {
    await page.goto(source.link, { waitUntil: "domcontentloaded", timeout: 90000 }).catch(() => null);
    await page.waitForTimeout(3000);
    assertCompanyPageAvailable(page);
    const { state, snapshot } = await waitForCompanyFeed(page, 15000);
    if (state !== "empty" && !(state === "blank" && snapshot.hasHeader)) return null;
    console.log(`账号 ${source.account} 公司页没有动态，按 0 条记录。`);
    return await collectEmptyAccountProfile(page, source);
  } catch {
    return null;
  }
}

async function scrapeAccountViaHttp(page, source, organizationId, template, connection, args) {
  console.log(`正在抓取账号：${source.account} ${source.link}（organizationId=${organizationId}）`);

  await sleep(PAGINATION_MIN_DELAY_MS + Math.floor(Math.random() * (PAGINATION_MAX_DELAY_MS - PAGINATION_MIN_DELAY_MS)));
  const initialText = await fetchPagination(
    page,
    connection,
    replaceOrganizationId(template.initialBody, template.organizationId, organizationId),
  );

  const initialActivityIds = activityIdsFromRsc(initialText);
  const initialPosts = parseRscFeed(initialText, initialActivityIds);
  const posts = [];
  const seen = new Set();
  for (const post of initialPosts) {
    if (seen.has(post.activityId)) continue;
    seen.add(post.activityId);
    posts.push(post);
  }

  const tokenMatch = initialText.match(/"token":"([^"]+)"/);
  if (!tokenMatch) {
    // 某些公司页的分页 POST 会直接返回整页 RSC，而不是 feed + token；
    // 这种响应里仍然包含首屏帖子，可以按首屏解析，不能再因为缺少 token 失败。
    if (initialPosts.length > 0) {
      console.log(`账号 ${source.account} 没有分页 token，按整页首屏解析 ${initialPosts.length} 条。`);
      return initialPosts;
    }
    // 公司没有任何动态时，接口返回 200 + 空内容：没有 activityId、没有 token，
    // 但响应里会带“还没有动态”这类空状态文案。两者同时成立才是确定的 0 条，不是失败。
    if (initialActivityIds.length === 0 && containsEmptyFeedCopy(initialText)) {
      console.log(`账号 ${source.account} 没有企业动态，按 0 条记录。`);
      return [];
    }
    throw new Error(`账号 ${source.account} 初始分页响应里没有 token。`);
  }
  let token = tokenMatch[1];
  const expiryMatch = initialText.match(/"tokenExpiryTime":"?(\d+)"?/);
  let tokenExpiryTime = expiryMatch
    ? Number(expiryMatch[1])
    : JSON.parse(template.pageBody)?.clientArguments?.payload?.tokenExpiryTime;
  console.log(`账号 ${source.account} 初始页：${initialPosts.length} 条，token=${token.slice(0, 24)}...`);

  const initialPageSize = Number(JSON.parse(template.initialBody).clientArguments?.payload?.count || 3);
  let startIndex = initialPageSize;
  let emptyStreak = 0;

  for (let pageNo = 1; pageNo <= PAGINATION_MAX_PAGES; pageNo++) {
    const body = JSON.parse(replaceOrganizationId(template.pageBody, template.organizationId, organizationId));
    for (const payload of [
      body.clientArguments?.payload,
      body.paginationRequest?.requestedArguments?.payload,
    ]) {
      if (!payload) continue;
      payload.count = PAGINATION_PAGE_SIZE;
      payload.startIndex = startIndex;
      payload.token = token;
      payload.tokenExpiryTime = String(tokenExpiryTime ?? "");
    }

    await sleep(PAGINATION_MIN_DELAY_MS + Math.floor(Math.random() * (PAGINATION_MAX_DELAY_MS - PAGINATION_MIN_DELAY_MS)));
    const text = await fetchPagination(page, connection, JSON.stringify(body));

    const activityIds = activityIdsFromRsc(text);
    const pagePosts = parseRscFeed(text, activityIds);
    let added = 0;
    let oldestPublishMs = Infinity;
    for (const post of pagePosts) {
      const publishMs = Date.parse(post.publishIso);
      if (Number.isFinite(publishMs)) oldestPublishMs = Math.min(oldestPublishMs, publishMs);
      if (seen.has(post.activityId)) continue;
      seen.add(post.activityId);
      posts.push(post);
      added += 1;
    }

    console.log(
      `第 ${pageNo} 页：startIndex=${startIndex} 返回 ${pagePosts.length} 条，新增 ${added} 条，累计 ${posts.length} 条，`
      + `最早 ${Number.isFinite(oldestPublishMs) ? new Date(oldestPublishMs).toISOString() : "无"}`,
    );

    const nextToken = text.match(/"token":"([^"]+)"/);
    if (nextToken) token = nextToken[1];
    const nextExpiry = text.match(/"tokenExpiryTime":"?(\d+)"?/);
    if (nextExpiry) tokenExpiryTime = Number(nextExpiry[1]);

    if (added === 0) emptyStreak += 1;
    else emptyStreak = 0;

    if (args.sinceTime != null && Number.isFinite(oldestPublishMs) && oldestPublishMs < args.sinceTime) {
      console.log(`已到窗口起点（最早帖子早于 ${new Date(args.sinceTime).toISOString()}），停止。`);
      break;
    }
    if (emptyStreak >= 2) {
      console.log("连续两页没有新内容，停止。");
      break;
    }
    startIndex += PAGINATION_PAGE_SIZE;
  }

  return posts;
}

// 账号级抓取也可能因为慢/限流失败，重试几次再记为失败；不因为单个账号把整条任务带崩。
async function scrapeAccountWithRetry(page, source, organizationId, template, connection, args) {
  let lastError = null;
  let checkedEmpty = false;
  for (let attempt = 1; attempt <= ACCOUNT_SCRAPE_ATTEMPTS; attempt++) {
    try {
      const accountRow = await collectProfileFromHtml(page, source);
      await sleep(1000);
      const posts = await scrapeAccountViaHttp(page, source, organizationId, template, connection, args);
      return { accountRow, posts };
    } catch (error) {
      lastError = error;
      if (isInvalidCompanyLinkError(error) || isFatalAccountError(error)) throw error;
      // 分页接口失败也可能只是“这家公司没有动态”（不是所有空账号都会返回空状态文案）。
      // 只确认一次：打开公司页看 feed，确认是空就按 0 条，不当失败。
      if (!checkedEmpty) {
        checkedEmpty = true;
        const emptyAccountRow = await confirmEmptyCompanyFeed(page, source);
        if (emptyAccountRow) return { accountRow: emptyAccountRow, posts: [] };
      }
      console.error(`账号 ${source.account} 抓取失败（第 ${attempt}/${ACCOUNT_SCRAPE_ATTEMPTS} 次）：${error.message}`);
      if (attempt < ACCOUNT_SCRAPE_ATTEMPTS) await sleep(RETRY_DELAY_MS);
    }
  }
  throw lastError;
}

// 把公司动态排序切到「最新/最近」。默认是“热门”（相关性抽样，只给一小撮），
// 不切的话拿不到全量时间线。下拉里切“最新”的入口文案是“最近搜索”。
// 注意：sdui 下拉要真实鼠标点击（DOM .click() 不会触发），这里用 Playwright 的 locator.click()。
async function ensureSortRecent(page, waitTimeoutMs = 15000, onResetRequests = null) {
  let trigger = page.locator('[role="button"]').filter({ hasText: /^排序条件/ }).first();
  for (let look = 1; look <= 2; look++) {
    if (await trigger.count().catch(() => 0)) break;

    // 没有排序控件不等于抓取失败：公司一条动态都没有时页面不渲染 feed，也就没有排序入口，
    // 这时只会显示“还没有动态”。先等页面把结果渲染出来，再决定是不是空账号。
    const { state, snapshot } = await waitForCompanyFeed(page, waitTimeoutMs);
    if (state === "control") {
      trigger = page.locator('[role="button"]').filter({ hasText: /^排序条件/ }).first();
      break;
    }
    if (state === "empty") throw new EmptyCompanyFeedError();
    if (state === "posts") {
      throw new Error("未找到 LinkedIn 动态排序控件，无法确认排序状态。");
    }
    if (state === "blank" && snapshot.hasHeader) {
      // 公司头已经渲染、整页没有任何 feed 迹象：大概率是没有动态，也可能只是 feed 还没渲染出来。
      // 刷新一次再等一轮，仍然没有 feed 才按“没有动态”处理，避免把慢页面误记成 0 条。
      if (look === 2) {
        console.log("刷新后公司页仍然只有公司头、没有 feed，按“没有动态”处理。");
        throw new EmptyCompanyFeedError();
      }
      console.log("公司页只渲染出公司头、没有 feed，刷新一次再确认。");
      // 刷新前后的分页请求不能混：模板只认刷新之后发出的那一条。
      onResetRequests?.();
      await page.reload({ waitUntil: "domcontentloaded" }).catch(() => null);
      await page.waitForTimeout(3000);
      continue;
    }
    throw new Error("LinkedIn 公司页没有渲染出来（没有动态也没有排序控件），无法确认排序状态。");
  }
  const label = (await trigger.innerText().catch(() => "")).replace(/\s+/g, " ").trim();
  if (/最新|最近/.test(label)) {
    console.log("LinkedIn 动态排序已是“最新”。");
    return;
  }

  const recent = page.locator('[role="option"], [role="menuitem"]').filter({ hasText: /最近搜索|最新/ }).first();

  // 重试 3 次。是否切换成功只看排序按钮的文字有没有真的变成“最新/最近”，
  // 不用等待时长来判定成功；等待只用来避免抢跑，失败就抛错，不静默停在“热门”。
  for (let attempt = 1; attempt <= 3; attempt++) {
    await trigger.click();

    await recent.waitFor({ state: "visible", timeout: waitTimeoutMs }).catch(() => null);
    if (!(await recent.count().catch(() => 0))) {
      console.log(`第 ${attempt} 次切换排序：点开后没有出现“最近搜索”选项`);
      await page.keyboard.press("Escape").catch(() => {});
      continue;
    }

    onResetRequests?.();
    await recent.click();

    await page.waitForFunction(() => {
      const el = [...document.querySelectorAll('[role="button"]')]
        .find((node) => /^排序条件/.test((node.innerText || "").replace(/\s+/g, " ").trim()));
      return !!el && /最新|最近/.test(el.innerText || "");
    }, null, { timeout: waitTimeoutMs }).catch(() => null);

    const current = (await trigger.innerText().catch(() => "")).replace(/\s+/g, " ").trim();
    if (/最新|最近/.test(current)) {
      console.log(`LinkedIn 动态排序已切换为“最新”（${current}）`);
      await page.waitForTimeout(3000);
      return;
    }
    console.log(`第 ${attempt} 次切换排序：点击后排序按钮仍是“${current}”`);
    await page.keyboard.press("Escape").catch(() => {});
  }

  throw new Error("LinkedIn 动态排序切换失败：点击“最近搜索”后排序按钮没有变成“最新”。");
}

// ── 个人主页 RSC feed 抓取（ActivityDetail） ──

const PERSONAL_PAGINATION_URL = "https://www.linkedin.com/flagship-web/rsc-action/actions/pagination?sduiid=com.linkedin.sdui.pagers.profile.ActivityDetail";

export function buildPersonalPaginationBody({
  vanityName,
  startIndex,
  count,
  token = null,
}: {
  vanityName: string;
  startIndex: number;
  count: number;
  token?: string | null;
}): string {
  const payload: Record<string, any> = {
    vanityName,
    contentType: "ProfileActivityContentType_ALL_POSTS",
    feedType: "FeedType_CREATOR_PROFILE_ALL_CONTENT_VIEW",
    boostableOnly: false,
    collectionReferenceId: `ProfileRecentActivityAll-${vanityName}`,
    startIndex,
    count,
  };
  if (token) payload.token = token;

  return JSON.stringify({
    pagerId: "com.linkedin.sdui.pagers.profile.ActivityDetail",
    clientArguments: {
      $type: "proto.sdui.actions.requests.RequestedArguments",
      requestedStateKeys: [],
      payload,
      requestMetadata: { $type: "proto.sdui.common.RequestMetadata" },
      states: [],
      screenId: "com.linkedin.sdui.flagshipnav.profile.ProfileRecentActivityAll",
      knownTemplateIds: [],
    },
    paginationRequest: {
      $type: "proto.sdui.actions.requests.PaginationRequest",
      pagerId: "com.linkedin.sdui.pagers.profile.ActivityDetail",
      requestedArguments: {
        $type: "proto.sdui.actions.requests.RequestedArguments",
        requestedStateKeys: [],
        payload,
        requestMetadata: { $type: "proto.sdui.common.RequestMetadata" },
      },
    },
  });
}

async function ensureLinkedInOrigin(page, fallbackUrl = "https://www.linkedin.com/feed/"): Promise<void> {
  const currentUrl = page.url?.() || "";
  if (/^https:\/\/www\.linkedin\.com\//i.test(currentUrl) && !isLinkedInLoginUrl(currentUrl)) {
    return;
  }
  await page.goto(fallbackUrl, { waitUntil: "domcontentloaded", timeout: 90000 }).catch(() => null);
  await page.waitForTimeout(2000).catch(() => {});
  assertCompanyPageAvailable(page);
}

async function readCsrfToken(page, template: any): Promise<string> {
  const fromCookie = await page.evaluate(() => {
    const match = document.cookie.match(/(?:^|;\s*)JSESSIONID="?([^";]+)"?/);
    return match ? match[1] : "";
  }).catch(() => "");
  if (fromCookie) return fromCookie;

  const fromTemplate = template?.connection?.headers?.["csrf-token"] || template?.connection?.headers?.["Csrf-Token"];
  if (fromTemplate) return String(fromTemplate);

  throw new Error("未登录 LinkedIn（缺少 JSESSIONID cookie）");
}

function randomDelayMs(minMs: number, maxMs: number): number {
  if (maxMs <= minMs) return Math.max(0, minMs);
  return minMs + Math.floor(Math.random() * (maxMs - minMs));
}

async function scrapePersonalAccountViaHttp(
  page,
  source,
  vanityName: string,
  csrfToken: string,
  args: LinkedInArgs,
  timing: { minDelayMs: number; maxDelayMs: number },
) {
  console.log(`正在抓取个人账号：${source.account} ${source.link}（vanityName=${vanityName}）`);
  const connection = {
    url: PERSONAL_PAGINATION_URL,
    headers: {
      "content-type": "application/json",
      "csrf-token": csrfToken,
      "x-li-rsc-stream": "true",
    },
  };

  const posts = [];
  const seen = new Set();
  let startIndex = 0;
  let token: string | null = null;
  let emptyStreak = 0;

  for (let pageNo = 1; pageNo <= PAGINATION_MAX_PAGES; pageNo++) {
    const delay = randomDelayMs(timing.minDelayMs, timing.maxDelayMs);
    if (delay > 0) await sleep(delay);

    const body = buildPersonalPaginationBody({
      vanityName,
      startIndex,
      count: PAGINATION_PAGE_SIZE,
      token,
    });
    const text = await fetchPagination(page, connection, body);

    const activityIds = activityIdsFromRsc(text);
    const pagePosts = parseRscFeed(text, activityIds);
    let added = 0;
    let oldestPublishMs = Infinity;
    for (const post of pagePosts) {
      const publishMs = Date.parse(post.publishIso);
      if (Number.isFinite(publishMs)) oldestPublishMs = Math.min(oldestPublishMs, publishMs);
      if (seen.has(post.activityId)) continue;
      seen.add(post.activityId);
      posts.push(post);
      added += 1;
    }

    const nextTokenMatch = text.match(/"token":"([^"]+)"/);
    const nextToken = nextTokenMatch ? nextTokenMatch[1] : null;

    if (pageNo === 1 && posts.length === 0 && !nextToken) {
      if (containsEmptyFeedCopy(text)) {
        console.log(`账号 ${source.account} 个人主页没有动态，按 0 条记录。`);
        return [];
      }
      throw new Error(`账号 ${source.account} 个人动态初始分页响应里没有 token。`);
    }

    console.log(
      `个人动态第 ${pageNo} 页：startIndex=${startIndex} 返回 ${pagePosts.length} 条，新增 ${added} 条，累计 ${posts.length} 条，`
      + `最早 ${Number.isFinite(oldestPublishMs) ? new Date(oldestPublishMs).toISOString() : "无"}`,
    );

    if (args.sinceTime != null && Number.isFinite(oldestPublishMs) && oldestPublishMs < args.sinceTime) {
      console.log(`已到窗口起点（最早帖子早于 ${new Date(args.sinceTime).toISOString()}），停止。`);
      break;
    }
    if (!nextToken || nextToken === token) {
      console.log("没有更多个人动态分页 token，停止。");
      break;
    }

    if (added === 0) emptyStreak += 1;
    else emptyStreak = 0;
    if (emptyStreak >= 2) {
      console.log("连续两页没有新内容，停止。");
      break;
    }

    token = nextToken;
    startIndex += PAGINATION_PAGE_SIZE;
  }

  return posts;
}

async function scrapePersonalAccountWithRetry(
  page,
  source,
  target: Extract<LinkedInTarget, { kind: "personal" }>,
  template: any,
  args: LinkedInArgs,
  timing: { minDelayMs: number; maxDelayMs: number; retryDelayMs: number },
) {
  let lastError = null;
  for (let attempt = 1; attempt <= ACCOUNT_SCRAPE_ATTEMPTS; attempt++) {
    try {
      await ensureLinkedInOrigin(page);
      const accountRow = await collectPersonalProfileFromHtml(page, source, target.activityUrl);
      const csrfToken = await readCsrfToken(page, template);
      if (timing.minDelayMs > 0) await sleep(Math.min(1000, timing.minDelayMs));
      const posts = await scrapePersonalAccountViaHttp(page, source, target.vanityName, csrfToken, args, timing);
      return { accountRow, posts };
    } catch (error: any) {
      lastError = error;
      if (isInvalidCompanyLinkError(error) || isFatalAccountError(error)) throw error;
      console.error(`个人账号 ${source.account} 抓取失败（第 ${attempt}/${ACCOUNT_SCRAPE_ATTEMPTS} 次）：${error?.message || error}`);
      if (attempt < ACCOUNT_SCRAPE_ATTEMPTS && timing.retryDelayMs > 0) await sleep(timing.retryDelayMs);
    }
  }
  throw lastError;
}

// ── TikHub API 抓取（公司主页 / 个人主页） ──

function countInsideWindow(posts: RscPost[], args: LinkedInArgs): number {
  let count = 0;
  for (const post of posts) {
    if (post.publishIso && dateRangePosition(post.publishIso, args) === "inside") {
      count += 1;
    }
  }
  return count;
}

async function scrapeCompanyViaApi(
  client: LinkedInApiClient,
  source: { account: string; link: string; [key: string]: any },
  target: Extract<LinkedInTarget, { kind: "company" }>,
  args: LinkedInArgs,
  maxPages: number,
): Promise<AccountScrapeResult> {
  const companyUrl = canonicalLinkedInCompanyUrl(target.slug);
  console.log(`正在通过 TikHub API 抓取 LinkedIn 公司账号：${source.account} ${companyUrl}`);

  const profileRes = await fetchLinkedInCompanyProfile(client, companyUrl);
  const profileName = String(profileRes.raw.name || source.account).trim();
  const profileFollowers = profileRes.raw.followers ?? "-";
  console.log(
    `LinkedIn 公司资料已获取：${profileName}（company_id=${profileRes.raw.company_id || "-"}，关注者=${profileFollowers}，request_id=${profileRes.requestId || "-"}）`,
  );

  const posts: RscPost[] = [];
  const seen = new Set<string>();
  let start = 0;
  let pages = 0;
  let emptyStreak = 0;
  let consecutiveBeforeSince = 0;

  for (let pageNo = 1; pageNo <= maxPages; pageNo++) {
    const page = await fetchLinkedInCompanyPostsPage(client, {
      url: companyUrl,
      start,
      sortBy: "recent",
    });
    pages += 1;

    if (!page.items.length) {
      console.log(`第 ${pageNo} 页：start=${start} 返回 0 条（has_more=${page.paging.hasMore}），停止翻页。`);
      break;
    }

    let added = 0;
    let pageOldestMs = Infinity;
    let pageNewestMs = -Infinity;

    for (const rawItem of page.items) {
      const post = normalizeLinkedInApiPost(rawItem);
      if (!post) continue;

      const publishMs = Date.parse(post.publishIso);
      if (Number.isFinite(publishMs)) {
        pageOldestMs = Math.min(pageOldestMs, publishMs);
        pageNewestMs = Math.max(pageNewestMs, publishMs);
        if (args.sinceTime != null) {
          if (publishMs < args.sinceTime) consecutiveBeforeSince += 1;
          else consecutiveBeforeSince = 0;
        }
      }

      if (seen.has(post.activityId)) continue;
      seen.add(post.activityId);
      posts.push(post);
      added += 1;
    }

    console.log(
      `第 ${pageNo} 页：start=${start} 返回 ${page.items.length} 条，新增 ${added} 条，累计 ${posts.length} 条，`
      + `最早 ${Number.isFinite(pageOldestMs) ? new Date(pageOldestMs).toISOString() : "无"}，`
      + `has_more=${page.paging.hasMore}`,
    );

    if (
      args.sinceTime != null
      && (consecutiveBeforeSince >= 2 || (pageNewestMs !== -Infinity && pageNewestMs < args.sinceTime))
    ) {
      console.log(`已到窗口起点（早于 ${new Date(args.sinceTime).toISOString()}），停止翻页。`);
      break;
    }
    if (args.limit > 0 && countInsideWindow(posts, args) >= args.limit) {
      console.log(`窗口内帖子已达到 --limit ${args.limit}，停止翻页。`);
      break;
    }
    if (page.paging.hasMore === false) {
      console.log("接口返回 has_more=false，停止翻页。");
      break;
    }

    if (added === 0) emptyStreak += 1;
    else emptyStreak = 0;
    if (emptyStreak >= 2) {
      console.log("连续两页没有新内容，停止翻页。");
      break;
    }

    const step = page.paging.count > 0 ? page.paging.count : LINKEDIN_API_PAGE_SIZE;
    start += step;
  }

  const contentRows = toContentRows(posts, source, args);
  const accountRow = normalizeLinkedInProfile(profileRes.raw, source, companyUrl, {
    requestId: profileRes.requestId,
    pages,
    fetched: posts.length,
    accountKind: "company",
  });
  console.log(`账号 ${source.account} TikHub API 完成：翻页 ${pages} 页，发现 ${posts.length} 条帖子，周期内保留 ${contentRows.length} 条。`);
  return { accountRow, contentRows };
}

async function scrapePersonalViaApi(
  client: LinkedInApiClient,
  source: { account: string; link: string; [key: string]: any },
  target: Extract<LinkedInTarget, { kind: "personal" }>,
  args: LinkedInArgs,
): Promise<AccountScrapeResult> {
  const personalUrl = canonicalLinkedInPersonalUrl(target.slug);
  console.log(`正在通过 TikHub API 抓取 LinkedIn 个人账号：${source.account} ${personalUrl}`);

  const profileRes = await fetchLinkedInUserProfile(client, personalUrl);
  const profileName = String(profileRes.raw.name || source.account).trim();
  const profileFollowers = profileRes.raw.followers ?? "-";
  console.log(
    `LinkedIn 个人资料已获取：${profileName}（关注者=${profileFollowers}，request_id=${profileRes.requestId || "-"}）`,
  );

  // TikHub get_user_posts 不支持翻页，固定返回最近 20 条，只请求 1 次。
  const page = await fetchLinkedInUserPosts(client, { url: personalUrl, type: "posts" });
  const posts: RscPost[] = [];
  const seen = new Set<string>();
  for (const rawItem of page.items) {
    const post = normalizeLinkedInApiPost(rawItem);
    if (!post || seen.has(post.activityId)) continue;
    seen.add(post.activityId);
    posts.push(post);
  }

  const contentRows = toContentRows(posts, source, args);
  const accountRow = normalizeLinkedInProfile(profileRes.raw, source, personalUrl, {
    requestId: profileRes.requestId,
    pages: 1,
    fetched: posts.length,
    accountKind: "personal",
  });
  console.log(
    `个人账号 ${source.account} TikHub API 完成：发现 ${posts.length} 条帖子（接口固定最多返回最近 20 条），周期内保留 ${contentRows.length} 条。`,
  );
  return { accountRow, contentRows };
}

// ── main ──


export type LinkedInScraperOptions = {
  source?: "api" | "browser";
  apiClient?: LinkedInApiClient;
  paginationMinDelayMs?: number;
  paginationMaxDelayMs?: number;
  retryDelayMs?: number;
  maxPages?: number;
};

export function createLinkedInScraper(options: LinkedInScraperOptions = {}): PlatformScraper {
  // 默认：有 TIKHUB_API_KEY 就走 TikHub Web V2 API；LINKEDIN_SOURCE=browser 可强制回浏览器抓取。
  const apiPreferred = options.source === "api"
    || Boolean(options.apiClient)
    || (options.source !== "browser" && (
      process.env.LINKEDIN_SOURCE === "api"
      || (process.env.LINKEDIN_SOURCE !== "browser" && Boolean(process.env.TIKHUB_API_KEY))
    ));

  const timing = {
    minDelayMs: options.paginationMinDelayMs ?? PAGINATION_MIN_DELAY_MS,
    maxDelayMs: options.paginationMaxDelayMs ?? PAGINATION_MAX_DELAY_MS,
    retryDelayMs: options.retryDelayMs ?? RETRY_DELAY_MS,
  };
  const maxPages = options.maxPages ?? PAGINATION_MAX_PAGES;
  let apiClient: LinkedInApiClient | null = options.apiClient ?? null;
  let template: any = null;
  let templateAccount: string | null = null;
  // prepare 阶段已经确认“没有动态”的公司：抓取时直接记 0 条，不打开公司页、不走分页接口。
  const emptyAccounts = new Set<string>();

  return {
    code: "linkedin",
    name: "LinkedIn",
    requiresBrowser: !apiPreferred,

    async prepare(ctx) {
      if (apiPreferred) {
        if (!apiClient) {
          apiClient = await createLinkedInApiClient({ workspace: process.cwd() });
        }
        if (!apiClient.enabled) {
          throw new FatalPlatformError("LinkedIn API 未启用：缺少 TIKHUB_API_KEY");
        }
        console.log("已启用 LinkedIn 数据源：TikHub Web V2（不需要浏览器）");
        return;
      }

      if (!ctx.accounts?.length) throw new Error("LinkedIn 缺少账号");
      const parsedAccounts = ctx.accounts.map((account) => ({
        account,
        target: parseLinkedInTarget(account.link),
      }));
      const companies = parsedAccounts
        .filter((item): item is { account: any; target: Extract<LinkedInTarget, { kind: "company" }> } => item.target.kind === "company")
        .map((item) => ({ ...item.account, link: item.target.url }));
      const personals = parsedAccounts
        .filter((item): item is { account: any; target: Extract<LinkedInTarget, { kind: "personal" }> } => item.target.kind === "personal");

      if (!companies.length && !personals.length) {
        throw new Error("LinkedIn 账号列表里没有公司主页（/company/）或个人主页（/in/）");
      }

      if (!companies.length) {
        // 纯个人号任务不需要抓公司模板，但要先把页面切到 www.linkedin.com，保证同源 fetch 和 JSESSIONID cookie 可用。
        await ensureLinkedInOrigin(ctx.page);
        console.log(`LinkedIn 本次均为个人主页（${personals.length} 个），跳过公司分页模板抓取。`);
        return;
      }

      // 模板页必须是“有动态”的公司：排序控件和首屏分页请求只在有 feed 的页面上才有。
      // 没有动态的公司页不是错误，先跳过，让它的账号流程按 0 条记录。
      for (const company of companies) {
        const captured = await captureTemplate(ctx.page, company);
        if (captured.kind === "empty") {
          emptyAccounts.add(company.account);
          console.log(`模板页 ${company.account} 没有动态，换下一家公司页做模板。`);
          continue;
        }
        template = captured;
        templateAccount = company.account;
        console.log(`LinkedIn 模板已就绪：organizationId=${template.organizationId}`);
        return;
      }

      console.log(`LinkedIn 候选公司页都没有动态（${emptyAccounts.size} 个），本次不需要分页模板。`);
    },

    async scrapeAccount(ctx: AccountContext): Promise<AccountScrapeResult> {
      const target = parseLinkedInTarget(ctx.account.link);
      const args: LinkedInArgs = {
        sinceTime: ctx.sinceTsMs,
        untilTime: ctx.untilTsMs,
        rangeTimeZone: process.env.SCRAPE_TIMEZONE || "Asia/Shanghai",
        limit: ctx.limit,
        waitTimeoutMs: 45000,
      };

      if (apiPreferred) {
        if (!apiClient) throw new Error("LinkedIn API client 未初始化");
        try {
          if (target.kind === "company") {
            return await scrapeCompanyViaApi(apiClient, ctx.account, target, args, maxPages);
          }
          if (target.kind === "personal") {
            return await scrapePersonalViaApi(apiClient, ctx.account, target, args);
          }
          throw new Error(`非公司或个人主页（/company/ 或 /in/），LinkedIn API 抓取不支持：${target.url}`);
        } catch (error: any) {
          if (error instanceof LinkedInApiError && error.fatal) {
            throw new FatalPlatformError(`LinkedIn API 抓取已停止：${error.message}`);
          }
          throw error;
        }
      }

      if (target.kind === "personal") {
        const source = { ...ctx.account, link: target.activityUrl };
        try {
          const { accountRow, posts } = await scrapePersonalAccountWithRetry(
            ctx.page,
            source,
            target,
            template,
            args,
            timing,
          );
          const contentRows = toContentRows(posts, source, args);
          console.log(`个人账号 ${source.account} 检测完成：发现 ${posts.length} 条帖子，周期内保留 ${contentRows.length} 条。`);
          return { accountRow, contentRows };
        } catch (error: any) {
          if (isFatalAccountError(error)) {
            throw new FatalPlatformError(`LinkedIn 抓取已停止：${error.message}`);
          }
          throw error;
        }
      }

      if (target.kind !== "company") {
        // 既不是公司主页也不是个人主页；但如果它本身是无效链接，
        // 也要按统一的链接错误提示，而不是报成“不支持的页面类型”。
        await ctx.page.goto(target.url, { waitUntil: "domcontentloaded", timeout: 90000 }).catch(() => null);
        assertCompanyPageAvailable(ctx.page);
        throw new Error(`非公司或个人主页（/company/ 或 /in/），LinkedIn RSC 动态抓取不支持：${target.url}`);
      }

      const source = { ...ctx.account, link: target.url };

      // 公司在模板阶段已经确认没有动态：这是 0 条，不是失败，也不该因为没有分页模板报错。
      if (emptyAccounts.has(source.account)) {
        console.log(`账号 ${source.account} 没有企业动态，按 0 条记录。`);
        return { accountRow: await collectEmptyAccountProfile(ctx.page, source), contentRows: [] };
      }

      if (!template) throw new Error("LinkedIn 模板未初始化");

      try {
        let organizationId = source.account === templateAccount ? template.organizationId : "";
        if (!organizationId) {
          const discovered = await discoverOrganizationId(ctx.page, source);
          organizationId = discovered.organizationId;
        }

        const { accountRow, posts } = await scrapeAccountWithRetry(
          ctx.page,
          source,
          organizationId,
          template,
          template.connection,
          args,
        );
        const contentRows = toContentRows(posts, source, args);
        console.log(`账号 ${source.account} 检测完成：发现 ${posts.length} 条帖子，周期内保留 ${contentRows.length} 条。`);
        return { accountRow, contentRows };
      } catch (error: any) {
        if (isFatalAccountError(error)) {
          throw new FatalPlatformError(`LinkedIn 抓取已停止：${error.message}`);
        }
        throw error;
      }
    },
  };
}
