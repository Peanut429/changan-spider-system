import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { parseEnv } from "node:util";
import { assertPublishTime } from "../publish-time.ts";
import { nowInDisplayTimeZone } from "../../core/time.ts";
import { truncateText } from "../../core/strings.ts";

/**
 * Facebook 走 DataXAPI 接口（https://dataxapi.com/zh/docs/）：
 *   - 主页资料：GET /v1/facebook/pages/get?id=... | username=... | url=...&view=full
 *   - 主页帖子：GET /v1/facebook/pages/posts/list?id=... | username=... | url=...[&cursor=...]
 *   - 帖子详情：GET /v1/facebook/posts/get?url=<post_url>
 *
 * 接口特性（OpenAPI 规范 + 实测）：
 *   1) 鉴权使用 `Authorization: Bearer <DATAXAPI_API_KEY>`；
 *   2) 每次调用携带 `Idempotency-Key`（重试同一次未决请求如 timeout / call_in_progress /
 *      settlement_unknown 时复用同一个键，避免重复计费）和可选 `X-Max-Price` 单次价格上限；
 *   3) 主页帖子列表每页最多返回 3 条，不含分享数（shares）和播放数（views），
 *      必须对落在时间窗内的帖子再调用 `facebook.posts.get` 补全分享数与播放数；
 *   4) 帖子详情单次耗时可能达 10~20s，默认单次超时 90s；
 *   5) 错误响应统一带 `code` / `retry`（no|yes|once|after_fix|same_key）/ `retry_after_seconds` /
 *      `charged` / `top_up_url`，401/402/403 及日配额耗尽标记为 fatal 终止整个平台任务。
 */

const DEFAULT_BASE_URL = "https://api.dataxapi.com";
export const FACEBOOK_PAGE_PROFILE_PATH = "/v1/facebook/pages/get";
export const FACEBOOK_PAGE_POSTS_PATH = "/v1/facebook/pages/posts/list";
export const FACEBOOK_POST_DETAIL_PATH = "/v1/facebook/posts/get";

const DEFAULT_TIMEOUT_MS = 90_000;
const DEFAULT_MIN_INTERVAL_MS = 250;
const DEFAULT_MAX_ATTEMPTS = 4;
const DEFAULT_RETRY_DELAYS_MS = [1500, 3000, 6000];
const DEFAULT_MAX_PRICE = "0.005";
const ERROR_BODY_LIMIT = 500;

let lastRequestAt = 0;

export type FacebookDataSource = "api" | "browser";

export type FacebookPageQuery =
  | { param: "id"; value: string }
  | { param: "username"; value: string }
  | { param: "url"; value: string };

export type FacebookApiClientOptions = {
  apiKey?: string;
  baseUrl?: string;
  workspace?: string;
  timeoutMs?: number;
  minIntervalMs?: number;
  maxAttempts?: number;
  maxPrice?: string;
  retryDelaysMs?: number[];
  fetchImpl?: typeof fetch;
};

export type FacebookApiClient = {
  apiKey: string;
  baseUrl: string;
  timeoutMs: number;
  minIntervalMs: number;
  maxAttempts: number;
  maxPrice: string;
  retryDelaysMs: number[];
  fetchImpl: typeof fetch;
  enabled: boolean;
};

export type FacebookApiErrorKind =
  | "request_failed"
  | "http_error"
  | "business_error"
  | "not_found"
  | "invalid_payload";

export class FacebookApiError extends Error {
  readonly kind: FacebookApiErrorKind;
  readonly label: string;
  readonly requestUrl: string;
  readonly httpStatus: number | null;
  readonly errorCode: string;
  readonly requestId: string;
  readonly retryable: boolean;
  readonly retryLimit: number | null;
  readonly reuseIdempotencyKey: boolean;
  readonly fatal: boolean;
  readonly retryAfterMs: number | null;
  readonly topUpUrl: string;
  readonly bodyExcerpt: string;

  constructor(input: {
    kind: FacebookApiErrorKind;
    label: string;
    requestUrl: string;
    message: string;
    httpStatus?: number | null;
    errorCode?: string;
    requestId?: string;
    retryable: boolean;
    retryLimit?: number | null;
    reuseIdempotencyKey?: boolean;
    fatal?: boolean;
    retryAfterMs?: number | null;
    topUpUrl?: string;
    bodyExcerpt?: string;
  }) {
    super(input.message);
    this.name = "FacebookApiError";
    this.kind = input.kind;
    this.label = input.label;
    this.requestUrl = input.requestUrl;
    this.httpStatus = input.httpStatus ?? null;
    this.errorCode = input.errorCode ?? "";
    this.requestId = input.requestId ?? "";
    this.retryable = input.retryable;
    this.retryLimit = input.retryLimit ?? null;
    this.reuseIdempotencyKey = Boolean(input.reuseIdempotencyKey);
    this.fatal = Boolean(input.fatal);
    this.retryAfterMs = input.retryAfterMs ?? null;
    this.topUpUrl = input.topUpUrl ?? "";
    this.bodyExcerpt = input.bodyExcerpt ?? "";
  }
}

export type DataXBilling = {
  amount: string;
  currency: string;
  balanceAfter: string | null;
};

export type FacebookPageProfileResult = {
  item: Record<string, any>;
  requestId: string;
  fetchedAt: string;
  billing: DataXBilling | null;
};

export type FacebookPagePostsPageInfo = {
  nextCursor: string | null;
  cursorExpiresAt: string | null;
  hasMore: boolean;
  returned: number;
};

export type FacebookPagePostsResult = {
  items: Record<string, any>[];
  page: FacebookPagePostsPageInfo;
  requestId: string;
  fetchedAt: string;
  billing: DataXBilling | null;
};

export type FacebookPostDetailResult = {
  item: Record<string, any>;
  requestId: string;
  fetchedAt: string;
  billing: DataXBilling | null;
};

const FACEBOOK_PAGE_TABS = new Set(["posts", "videos", "reels", "about", "photos", "mentions", "reviews"]);

const FATAL_ERROR_CODES = new Set([
  "unauthorized",
  "insufficient_balance",
  "key_budget_exceeded",
  "run_budget_exceeded",
  "account_suspended",
  "forbidden",
  "key_scope_denied",
  "cost_cap_exceeded",
  "uncharged_cost_limit",
]);

/**
 * 解析 Facebook 数据源配置：
 *   - 显式传入 options.source 或 apiClient 时优先；
 *   - 环境变量 FACEBOOK_SOURCE=api / browser 显式控制；
 *   - 未配置 FACEBOOK_SOURCE 时，有 DATAXAPI_API_KEY 默认走 api，否则走 browser。
 */
export function resolveFacebookDataSource(options: {
  source?: FacebookDataSource;
  hasApiClient?: boolean;
  envSource?: string;
  envApiKey?: string;
} = {}): FacebookDataSource {
  if (options.source === "api" || options.source === "browser") return options.source;
  if (options.hasApiClient) return "api";

  const rawEnvSource = String(options.envSource ?? process.env.FACEBOOK_SOURCE ?? "").trim().toLowerCase();
  if (rawEnvSource === "api" || rawEnvSource === "browser") return rawEnvSource;
  if (rawEnvSource) {
    throw new Error(`无效的 FACEBOOK_SOURCE=${rawEnvSource}，仅支持 api 或 browser`);
  }

  const rawKey = String(options.envApiKey ?? process.env.DATAXAPI_API_KEY ?? "").trim();
  return rawKey ? "api" : "browser";
}

export async function createFacebookApiClient(
  options: FacebookApiClientOptions = {},
): Promise<FacebookApiClient> {
  const workspace = options.workspace ?? process.cwd();
  const apiKey = String(
    options.apiKey
      ?? process.env.DATAXAPI_API_KEY
      ?? await readEnvFileValue(workspace, "DATAXAPI_API_KEY"),
  ).trim();

  const baseUrl = String(
    options.baseUrl ?? process.env.DATAXAPI_BASE_URL ?? DEFAULT_BASE_URL,
  ).replace(/\/+$/, "");

  const rawTimeout = Number(
    options.timeoutMs
      ?? process.env.FACEBOOK_API_TIMEOUT_MS
      ?? process.env.DATAXAPI_TIMEOUT_MS
      ?? DEFAULT_TIMEOUT_MS,
  );
  const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout >= 1000 ? rawTimeout : DEFAULT_TIMEOUT_MS;

  const rawInterval = Number(
    options.minIntervalMs
      ?? process.env.FACEBOOK_API_MIN_INTERVAL_MS
      ?? process.env.DATAXAPI_MIN_INTERVAL_MS
      ?? DEFAULT_MIN_INTERVAL_MS,
  );
  const minIntervalMs = Number.isFinite(rawInterval) && rawInterval >= 0 ? rawInterval : DEFAULT_MIN_INTERVAL_MS;

  const rawAttempts = Number(
    options.maxAttempts ?? process.env.FACEBOOK_API_MAX_ATTEMPTS ?? DEFAULT_MAX_ATTEMPTS,
  );
  const maxAttempts = Number.isInteger(rawAttempts) && rawAttempts >= 1 ? rawAttempts : DEFAULT_MAX_ATTEMPTS;

  const rawMaxPrice = String(
    options.maxPrice ?? process.env.FACEBOOK_API_MAX_PRICE ?? DEFAULT_MAX_PRICE,
  ).trim();
  const maxPrice = /^\d{1,7}(?:\.\d{1,6})?$/.test(rawMaxPrice) ? rawMaxPrice : "";

  const retryDelaysMs = options.retryDelaysMs?.length ? options.retryDelaysMs : DEFAULT_RETRY_DELAYS_MS;

  return {
    apiKey,
    baseUrl,
    timeoutMs,
    minIntervalMs,
    maxAttempts,
    maxPrice,
    retryDelaysMs,
    fetchImpl: options.fetchImpl ?? fetch,
    enabled: Boolean(apiKey),
  };
}

/**
 * 把账号表中的 Facebook 主页链接或标识解析为 DataXAPI 要求的单个参数（id / username / url 三选一）。
 *
 * 支持：
 *   - https://www.facebook.com/profile.php?id=100072507753162       -> id
 *   - https://www.facebook.com/people/Changan-Uzbekistan/615619...  -> id
 *   - https://www.facebook.com/p/Some-Page-100064312345678/         -> id（尾部数字 ID）或 url
 *   - https://www.facebook.com/changanautomobile(/posts)            -> username（纯数字则 id）
 */
export function resolveFacebookPageQuery(source: {
  account?: string;
  link?: string;
  externalAccountId?: string | null;
}): FacebookPageQuery {
  const rawLink = text(source.link);
  if (rawLink) {
    try {
      const parsed = new URL(/^https?:\/\//i.test(rawLink) ? rawLink : `https://${rawLink}`);
      const segments = parsed.pathname.split("/").filter(Boolean);
      const firstLower = (segments[0] || "").toLowerCase();

      if (firstLower === "profile.php") {
        const id = text(parsed.searchParams.get("id"));
        if (/^\d+$/.test(id)) return { param: "id", value: id };
      }

      if (firstLower === "people" && segments.length >= 3 && /^\d+$/.test(segments[2])) {
        return { param: "id", value: segments[2] };
      }

      if (firstLower === "p" && segments.length >= 2) {
        const slug = safeDecodeURIComponent(segments[1]);
        const idTail = slug.match(/-(\d{9,})$/);
        if (idTail) return { param: "id", value: idTail[1] };
        return { param: "url", value: `https://www.facebook.com/p/${segments[1]}` };
      }

      if (
        segments.length === 1
        || (segments.length === 2 && FACEBOOK_PAGE_TABS.has(segments[1].toLowerCase()))
      ) {
        const handle = safeDecodeURIComponent(segments[0]);
        if (/^\d+$/.test(handle)) return { param: "id", value: handle };
        if (handle) return { param: "username", value: handle };
      }
    } catch {
      // 链接解析失败时继续走兜底逻辑
    }
  }

  const externalId = text(source.externalAccountId);
  if (/^\d+$/.test(externalId)) return { param: "id", value: externalId };

  const fallbackAccount = text(source.account);
  if (/^\d+$/.test(fallbackAccount)) return { param: "id", value: fallbackAccount };
  if (fallbackAccount && !/\s/.test(fallbackAccount)) {
    return { param: "username", value: fallbackAccount };
  }

  if (rawLink) return { param: "url", value: rawLink };
  throw new Error(`Facebook 账号缺少可用的主页链接或标识：${source.account || "(空)"}`);
}

export async function fetchFacebookPageProfile(
  client: FacebookApiClient,
  query: FacebookPageQuery,
): Promise<FacebookPageProfileResult> {
  const url = new URL(`${client.baseUrl}${FACEBOOK_PAGE_PROFILE_PATH}`);
  url.searchParams.set(query.param, query.value);
  url.searchParams.set("view", "full");

  const json = await requestDataXJson(client, url, {
    label: "主页资料",
    validate: validateItemPayload,
  });

  return {
    item: json.data.item,
    requestId: text(json?.request_id),
    fetchedAt: text(json?.meta?.fetched_at),
    billing: parseBilling(json?.meta?.billing),
  };
}

export async function fetchFacebookPagePostsPage(
  client: FacebookApiClient,
  {
    query,
    cursor = null,
  }: {
    query: FacebookPageQuery;
    cursor?: string | null;
  },
): Promise<FacebookPagePostsResult> {
  const url = new URL(`${client.baseUrl}${FACEBOOK_PAGE_POSTS_PATH}`);
  url.searchParams.set(query.param, query.value);
  if (cursor) url.searchParams.set("cursor", cursor);

  const json = await requestDataXJson(client, url, {
    label: cursor ? "主页帖子列表(翻页)" : "主页帖子列表",
    validate: validateItemsPayload,
  });

  const items = Array.isArray(json?.data?.items) ? json.data.items : [];
  const rawPage = json?.page && typeof json.page === "object" ? json.page : {};

  return {
    items,
    page: {
      nextCursor: text(rawPage.next_cursor) || null,
      cursorExpiresAt: text(rawPage.cursor_expires_at) || null,
      hasMore: Boolean(rawPage.has_more),
      returned: parseFiniteCount(rawPage.returned) ?? items.length,
    },
    requestId: text(json?.request_id),
    fetchedAt: text(json?.meta?.fetched_at),
    billing: parseBilling(json?.meta?.billing),
  };
}

export async function fetchFacebookPostDetail(
  client: FacebookApiClient,
  postUrl: string,
): Promise<FacebookPostDetailResult> {
  const targetUrl = text(postUrl);
  if (!targetUrl) {
    throw new FacebookApiError({
      kind: "business_error",
      label: "帖子详情",
      requestUrl: `${client.baseUrl}${FACEBOOK_POST_DETAIL_PATH}`,
      message: "DataXAPI Facebook 帖子详情缺少帖子链接 url",
      retryable: false,
    });
  }

  const url = new URL(`${client.baseUrl}${FACEBOOK_POST_DETAIL_PATH}`);
  url.searchParams.set("url", targetUrl);

  const json = await requestDataXJson(client, url, {
    label: "帖子详情",
    validate: validateItemPayload,
  });

  return {
    item: json.data.item,
    requestId: text(json?.request_id),
    fetchedAt: text(json?.meta?.fetched_at),
    billing: parseBilling(json?.meta?.billing),
  };
}

export function normalizeFacebookContentUrl(href: string): string {
  try {
    const url = new URL(href, "https://www.facebook.com");
    if (!/(^|\.)facebook\.com$/i.test(url.hostname)) return "";
    if (/\/photo(\.php)?\/?$/i.test(url.pathname) && url.searchParams.get("fbid")) {
      return `${url.origin}${url.pathname}?fbid=${url.searchParams.get("fbid")}`;
    }
    return `${url.origin}${url.pathname}`;
  } catch {
    return "";
  }
}

function classifyFacebookApiPostType(listType: unknown, detailType: unknown, url: string): string {
  const candidates = [text(listType).toLowerCase(), text(detailType).toLowerCase()];
  if (candidates.includes("video") || /\/(?:reel|videos)\//i.test(url)) return "视频";
  if (candidates.includes("image") || candidates.includes("photo")) return "图片帖";
  return "帖子";
}

function handleFromUrl(href: string): string {
  try {
    const url = new URL(href);
    const segments = url.pathname.split("/").filter(Boolean);
    if (!segments.length) return "";
    if (segments[0].toLowerCase() === "profile.php") return text(url.searchParams.get("id"));
    if (["reel", "videos", "photo", "photo.php", "watch", "story.php", "permalink.php"].includes(segments[0].toLowerCase())) {
      return "";
    }
    return safeDecodeURIComponent(segments[0]);
  } catch {
    return "";
  }
}

/**
 * 把 DataXAPI 主页资料归一成 persistScrapeAccountResult 需要的 accountRow 形状。
 */
export function normalizeFacebookApiProfile(
  item: Record<string, any>,
  source: { account: string; link: string; externalAccountId?: string | null; [key: string]: any },
  extra: {
    requestId?: string;
    fetchedAt?: string;
    pages?: number;
    fetched?: number;
    detailFetched?: number;
    detailFailed?: number;
  } = {},
): Record<string, any> {
  const followers = parseFiniteCount(item?.metrics?.followers);
  const ext = item?.ext && typeof item.ext === "object" ? item.ext : {};
  const likes = parseFiniteCount(ext.likes);
  const talkingAbout = parseFiniteCount(ext.talking_about);
  const displayName = text(item?.name) || source.account;
  const externalAccountId = text(item?.id || source.externalAccountId);
  const resolvedProfileUrl = text(item?.url) || source.link;

  return {
    ...source,
    account: source.account,
    link: source.link,
    profileUrl: resolvedProfileUrl,
    displayName,
    pageTitle: displayName,
    followersText: followers != null ? String(followers) : "",
    followingText: "",
    postsText: "",
    externalAccountId,
    scrapedAt: nowInDisplayTimeZone(),
    dataxPageId: text(item?.id),
    dataxUsername: text(item?.username),
    dataxFollowers: followers,
    dataxLikes: likes,
    dataxTalkingAbout: talkingAbout,
    dataxCategory: text(ext.category),
    dataxWebsite: text(ext.website),
    dataxAdLibraryId: text(ext.ad_library_id),
    dataxRequestId: extra.requestId || "",
    dataxFetchedAt: extra.fetchedAt || "",
    dataxPages: extra.pages ?? 0,
    dataxFetched: extra.fetched ?? 0,
    dataxDetailFetched: extra.detailFetched ?? 0,
    dataxDetailFailed: extra.detailFailed ?? 0,
    profileDataSource: "dataxapi-facebook",
    error: "",
  };
}

/**
 * 把 DataXAPI 帖子列表单条数据（及可选的帖子详情数据）归一成标准 contentRow。
 *
 * 合并规则：
 *   - 详情的点赞/评论/分享/播放优先，缺失时回退列表数据；
 *   - 列表若已识别为 video 而详情误判为 image（常见于多图封面视频帖），保留「视频」；
 *   - 正文取两者中更长的非空文本；
 *   - 保留 `rawPostUrl` 供调用 `facebook.posts.get` 时原样传回。
 */
export function normalizeFacebookApiPost(
  listItem: Record<string, any>,
  account: string,
  options: {
    detailItem?: Record<string, any> | null;
    detailRequestId?: string;
    detailFetchedAt?: string;
    detailError?: string;
    listRequestId?: string;
  } = {},
): Record<string, any> | null {
  if (!listItem || typeof listItem !== "object") return null;

  const detail = options.detailItem && typeof options.detailItem === "object" ? options.detailItem : null;
  const rawPostUrl = text(listItem.url || detail?.url);
  const normalizedUrl = normalizeFacebookContentUrl(detail?.url || listItem.url || "") || rawPostUrl;
  if (!normalizedUrl) return null;

  const postId = text(listItem.id || detail?.id);
  const rawPublishedAt = text(listItem.published_at || detail?.published_at);
  const publishTsMs = rawPublishedAt ? Date.parse(rawPublishedAt) : Number.NaN;
  const type = classifyFacebookApiPostType(listItem.type, detail?.type, normalizedUrl);

  assertPublishTime({
    platform: "facebook",
    account,
    kind: type,
    url: normalizedUrl,
    publishTime: Number.isFinite(publishTsMs) ? publishTsMs : rawPublishedAt,
    source: detail || listItem,
  });

  const publishIso = new Date(publishTsMs).toISOString();
  const listMetrics = listItem.metrics && typeof listItem.metrics === "object" ? listItem.metrics : {};
  const detailMetrics = detail?.metrics && typeof detail.metrics === "object" ? detail.metrics : {};

  const likeCount = parseFiniteCount(detailMetrics.likes) ?? parseFiniteCount(listMetrics.likes);
  const commentCount = parseFiniteCount(detailMetrics.comments) ?? parseFiniteCount(listMetrics.comments);
  const shareCount = parseFiniteCount(detailMetrics.shares) ?? parseFiniteCount(listMetrics.shares);
  const playCount = parseFiniteCount(detailMetrics.views) ?? parseFiniteCount(listMetrics.views);

  const listText = text(listItem.text);
  const detailText = text(detail?.text);
  const excerpt = detailText.length > listText.length ? detailText : listText;

  const author = detail?.author || listItem.author || {};
  const ownerName = text(author.name || listItem.author?.name);
  const ownerHandle = text(author.username) || handleFromUrl(normalizedUrl);
  const ownerUrl = ownerHandle ? `https://www.facebook.com/${ownerHandle}` : "";

  return {
    account,
    index: 0,
    type,
    url: normalizedUrl,
    rawPostUrl,
    postId,
    relativeTimeText: "",
    isPinned: false,
    exposureText: "",
    readText: "",
    playText: playCount != null ? String(playCount) : "",
    likeText: likeCount != null ? String(likeCount) : "",
    commentText: commentCount != null ? String(commentCount) : "",
    shareText: shareCount != null ? String(shareCount) : "",
    excerpt,
    visibleText: excerpt,
    publishTime: publishIso,
    publishTsMs,
    publishTimePrecision: "second",
    publishTimeRaw: rawPublishedAt,
    scrapedAt: nowInDisplayTimeZone(),
    networkSource: "dataxapi",
    networkPublishTime: publishIso,
    networkPublishTsMs: publishTsMs,
    networkPublishTimeRaw: rawPublishedAt,
    networkPublishTimePrecision: "second",
    networkUrl: normalizedUrl,
    networkPostId: postId,
    ownerHandle,
    ownerUrl,
    ownerUrls: ownerUrl ? [ownerUrl] : [],
    ownerName,
    dataxListRequestId: options.listRequestId || "",
    dataxDetailRequestId: options.detailRequestId || "",
    dataxDetailFetchedAt: options.detailFetchedAt || "",
    dataxDetailError: options.detailError || "",
    error: "",
  };
}

// ── 内部：传输、幂等、限流与错误分类 ──

type InternalRequestOptions = {
  label: string;
  validate?: (json: any) => string | null;
};

function validateItemPayload(json: any): string | null {
  const item = json?.data?.item;
  if (!item || typeof item !== "object" || Array.isArray(item)) {
    return "缺少 data.item 对象";
  }
  return null;
}

function validateItemsPayload(json: any): string | null {
  const items = json?.data?.items;
  if (!Array.isArray(items)) {
    return "缺少 data.items 数组";
  }
  return null;
}

function parseBilling(raw: any): DataXBilling | null {
  if (!raw || typeof raw !== "object") return null;
  return {
    amount: text(raw.amount),
    currency: text(raw.currency) || "USD",
    balanceAfter: raw.balance_after == null ? null : text(raw.balance_after),
  };
}

function retryAfterMsFrom(response: Response, json: any): number | null {
  const fromJson = Number(json?.retry_after_seconds);
  if (Number.isFinite(fromJson) && fromJson > 0) {
    return Math.min(fromJson * 1000, 60_000);
  }
  const header = response.headers.get("retry-after");
  if (!header) return null;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds > 0) return Math.min(seconds * 1000, 60_000);
  const ts = Date.parse(header);
  if (Number.isFinite(ts)) return Math.max(0, Math.min(ts - Date.now(), 60_000));
  return null;
}

function bodyExcerpt(raw: string): string {
  return raw.length > ERROR_BODY_LIMIT ? `${truncateText(raw, ERROR_BODY_LIMIT)}...<truncated>` : raw;
}

async function requestOnce(
  client: FacebookApiClient,
  url: URL,
  idempotencyKey: string,
  options: InternalRequestOptions,
): Promise<any> {
  await waitForRateLimit(client.minIntervalMs);

  const headers: Record<string, string> = {
    Authorization: `Bearer ${client.apiKey}`,
    Accept: "application/json",
    "Idempotency-Key": idempotencyKey,
  };
  if (client.maxPrice) {
    headers["X-Max-Price"] = client.maxPrice;
  }

  let response: Response;
  try {
    response = await client.fetchImpl(url, {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(client.timeoutMs),
    });
  } catch (cause: any) {
    const detail = cause?.cause?.message || cause?.message || String(cause);
    throw new FacebookApiError({
      kind: "request_failed",
      label: options.label,
      requestUrl: url.toString(),
      message: `DataXAPI Facebook ${options.label}请求失败：${detail}`,
      retryable: true,
      reuseIdempotencyKey: true,
      bodyExcerpt: bodyExcerpt(detail),
    });
  }

  const rawText = await response.text();
  let json: any = null;
  try {
    json = rawText ? JSON.parse(rawText) : null;
  } catch {
    const retryable = response.status === 429 || response.status >= 500;
    throw new FacebookApiError({
      kind: "invalid_payload",
      label: options.label,
      requestUrl: url.toString(),
      message: `DataXAPI Facebook ${options.label}返回非 JSON 响应：HTTP ${response.status}`,
      httpStatus: response.status,
      retryable,
      reuseIdempotencyKey: response.status === 504,
      retryAfterMs: retryAfterMsFrom(response, null),
      bodyExcerpt: bodyExcerpt(rawText),
    });
  }

  const code = text(json?.code);
  const requestId = text(json?.request_id);

  if (!response.ok || (code && code !== "ok")) {
    const errMsg = text(json?.message_zh || json?.message);
    const topUpUrl = text(json?.top_up_url);
    const retryMode = text(json?.retry).toLowerCase();
    const retryAfterMs = retryAfterMsFrom(response, json);

    const isFatal =
      response.status === 401
      || response.status === 402
      || response.status === 403
      || FATAL_ERROR_CODES.has(code);

    if (isFatal) {
      const topUpHint = topUpUrl ? `（充值链接：${topUpUrl}）` : "";
      throw new FacebookApiError({
        kind: "http_error",
        label: options.label,
        requestUrl: url.toString(),
        message: `DataXAPI Facebook ${options.label}账户/鉴权异常（HTTP ${response.status} ${code || ""}）：${errMsg || "请检查 DATAXAPI_API_KEY 或账户余额"}${topUpHint}`.trim(),
        httpStatus: response.status,
        errorCode: code,
        requestId,
        retryable: false,
        fatal: true,
        topUpUrl,
        bodyExcerpt: bodyExcerpt(rawText),
      });
    }

    if (code === "not_found" || response.status === 404) {
      throw new FacebookApiError({
        kind: "not_found",
        label: options.label,
        requestUrl: url.toString(),
        message: `Facebook 对象不存在、私密或已删除（${code || "not_found"}）：${errMsg}`.trim(),
        httpStatus: response.status,
        errorCode: code || "not_found",
        requestId,
        retryable: false,
        bodyExcerpt: bodyExcerpt(rawText),
      });
    }

    const reuseIdempotencyKey =
      retryMode === "same_key"
      || code === "timeout"
      || code === "call_in_progress"
      || code === "settlement_unknown"
      || response.status === 504;

    const retryable =
      retryMode === "yes"
      || retryMode === "once"
      || retryMode === "same_key"
      || (!retryMode && (response.status === 429 || response.status >= 500));

    throw new FacebookApiError({
      kind: "business_error",
      label: options.label,
      requestUrl: url.toString(),
      message: `DataXAPI Facebook ${options.label}失败（HTTP ${response.status} ${code || ""}）：${errMsg}`.trim(),
      httpStatus: response.status,
      errorCode: code,
      requestId,
      retryable,
      retryLimit: retryMode === "once" ? 1 : null,
      reuseIdempotencyKey,
      retryAfterMs,
      bodyExcerpt: bodyExcerpt(rawText),
    });
  }

  if (options.validate) {
    const problem = options.validate(json);
    if (problem) {
      throw new FacebookApiError({
        kind: "invalid_payload",
        label: options.label,
        requestUrl: url.toString(),
        message: `DataXAPI Facebook ${options.label}响应结构异常：${problem}`,
        httpStatus: response.status,
        errorCode: code,
        requestId,
        retryable: false,
        bodyExcerpt: bodyExcerpt(rawText),
      });
    }
  }

  return json;
}

async function requestDataXJson(
  client: FacebookApiClient,
  url: URL,
  options: InternalRequestOptions,
): Promise<any> {
  if (!client.enabled) {
    throw new FacebookApiError({
      kind: "request_failed",
      label: options.label,
      requestUrl: url.toString(),
      message: "Facebook API 未启用：缺少 DATAXAPI_API_KEY",
      retryable: false,
      fatal: true,
    });
  }

  const maxAttempts = Math.max(1, client.maxAttempts);
  let idempotencyKey = crypto.randomUUID();
  let onceRetriesUsed = 0;

  for (let attempt = 0; ; attempt++) {
    try {
      return await requestOnce(client, url, idempotencyKey, options);
    } catch (error) {
      if (!(error instanceof FacebookApiError) || !error.retryable || attempt + 1 >= maxAttempts) {
        throw error;
      }
      if (error.retryLimit != null) {
        if (onceRetriesUsed >= error.retryLimit) throw error;
        onceRetriesUsed += 1;
      }

      if (!error.reuseIdempotencyKey) {
        idempotencyKey = crypto.randomUUID();
      }

      const baseDelay = client.retryDelaysMs[Math.min(attempt, client.retryDelaysMs.length - 1)] ?? 1500;
      const delayMs = Math.max(baseDelay, error.retryAfterMs ?? 0);
      console.warn(
        `[facebook-api] ${options.label} 第 ${attempt + 1}/${maxAttempts} 次失败，${delayMs}ms 后重试：${error.message}`,
      );
      await sleep(delayMs);
    }
  }
}

function parseFiniteCount(value: unknown): number | null {
  if (value == null || value === "") return null;
  const num = Number(value);
  return Number.isFinite(num) && num >= 0 ? Math.trunc(num) : null;
}

function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function text(value: unknown): string {
  if (value == null) return "";
  return String(value).trim();
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForRateLimit(minIntervalMs: number): Promise<void> {
  if (minIntervalMs <= 0) return;
  const waitMs = lastRequestAt + minIntervalMs - Date.now();
  if (waitMs > 0) await sleep(waitMs);
  lastRequestAt = Date.now();
}

async function readEnvFileValue(workspace: string, name: string): Promise<string> {
  const envPath = path.join(workspace, ".env");
  try {
    const env = parseEnv(await fs.readFile(envPath, "utf8"));
    return env[name] || "";
  } catch (error: any) {
    if (error?.code === "ENOENT") return "";
    throw error;
  }
}
