import fs from "node:fs/promises";
import path from "node:path";
import { parseEnv } from "node:util";
import { isPlausibleActivityId, publishIsoFromActivityId } from "./rsc-parser.ts";
import type { RscPost } from "./rsc-parser.ts";
import { truncateText } from "../../core/strings.ts";

/**
 * LinkedIn 走 TikHub Web V2 API：
 *   - 公司资料：GET /api/v1/linkedin/web_v2/get_company_profile?url=<company_url>
 *   - 公司帖子：GET /api/v1/linkedin/web_v2/get_company_posts?url=<company_url>&start=<offset>&sort_by=recent
 *   - 个人资料：GET /api/v1/linkedin/web_v2/get_user_profile?url=<profile_url>
 *   - 个人帖子：GET /api/v1/linkedin/web_v2/get_user_posts?url=<profile_url>&type=posts（固定最多 20 条，不支持翻页）
 *
 * 接口特性（实测 + 官方 OpenAPI 文档）：
 *   1) LinkedIn 接口响应较慢（公司/个人资料常需 10~35s），默认单次超时 120s；
 *   2) get_company_posts / get_user_posts 来自有限资源池，高负载时可能间歇性返回 HTTP 400
 *      （detail.message="Request failed. Please retry..."），重试即可成功；
 *   3) 资料接口在 HTTP 200 下也可能在 data 里返回 error_code：
 *      - dead_page（HTTP 404 - dead page）：链接无效，不重试；
 *      - request_timeout：上游抓取超时，可重试；
 *   4) get_company_posts 返回的 created_at 是由相对时间（3d/1w/1mo）反推的近似值，可能偏差数天；
 *      优先从帖子链接里的 urn:li:activity:<id> 提取 activityId 并用 Snowflake 位运算还原精确 UTC 时间，
 *      同时保证 ugc/视频帖和转发帖的 external_content_id 与历史入库口径一致。
 */

const DEFAULT_BASE_URL = "https://api.tikhub.io";
export const COMPANY_PROFILE_PATH = "/api/v1/linkedin/web_v2/get_company_profile";
export const COMPANY_POSTS_PATH = "/api/v1/linkedin/web_v2/get_company_posts";
export const USER_PROFILE_PATH = "/api/v1/linkedin/web_v2/get_user_profile";
export const USER_POSTS_PATH = "/api/v1/linkedin/web_v2/get_user_posts";

const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_MIN_INTERVAL_MS = 500;
const DEFAULT_MAX_ATTEMPTS = 5;
const DEFAULT_RETRY_DELAYS_MS = [2000, 4000, 8000, 12000];
const ERROR_BODY_LIMIT = 500;
export const LINKEDIN_API_PAGE_SIZE = 10;

let lastRequestAt = 0;

export type LinkedInApiClientOptions = {
  apiKey?: string;
  baseUrl?: string;
  workspace?: string;
  timeoutMs?: number;
  minIntervalMs?: number;
  maxAttempts?: number;
  retryDelaysMs?: number[];
  fetchImpl?: typeof fetch;
};

export type LinkedInApiClient = {
  apiKey: string;
  baseUrl: string;
  timeoutMs: number;
  minIntervalMs: number;
  maxAttempts: number;
  retryDelaysMs: number[];
  fetchImpl: typeof fetch;
  enabled: boolean;
};

export type LinkedInApiErrorKind =
  | "request_failed"
  | "http_error"
  | "business_error"
  | "dead_page"
  | "invalid_payload";

export class LinkedInApiError extends Error {
  readonly kind: LinkedInApiErrorKind;
  readonly label: string;
  readonly requestUrl: string;
  readonly httpStatus: number | null;
  readonly responseCode: number | null;
  readonly errorCode: string;
  readonly retryable: boolean;
  readonly fatal: boolean;
  readonly retryAfterMs: number | null;
  readonly bodyExcerpt: string;

  constructor(input: {
    kind: LinkedInApiErrorKind;
    label: string;
    requestUrl: string;
    message: string;
    httpStatus?: number | null;
    responseCode?: number | null;
    errorCode?: string;
    retryable: boolean;
    fatal?: boolean;
    retryAfterMs?: number | null;
    bodyExcerpt?: string;
  }) {
    super(input.message);
    this.name = "LinkedInApiError";
    this.kind = input.kind;
    this.label = input.label;
    this.requestUrl = input.requestUrl;
    this.httpStatus = input.httpStatus ?? null;
    this.responseCode = input.responseCode ?? null;
    this.errorCode = input.errorCode ?? "";
    this.retryable = input.retryable;
    this.fatal = Boolean(input.fatal);
    this.retryAfterMs = input.retryAfterMs ?? null;
    this.bodyExcerpt = input.bodyExcerpt ?? "";
  }
}

export type LinkedInProfileResult = {
  raw: Record<string, any>;
  requestId: string;
};

export type LinkedInPostsPaging = {
  count: number;
  start: number;
  hasMore: boolean | null;
};

export type LinkedInPostsPageResult = {
  items: any[];
  paging: LinkedInPostsPaging;
  requestId: string;
};

export function canonicalLinkedInCompanyUrl(slug: string): string {
  return `https://www.linkedin.com/company/${slug}/`;
}

export function canonicalLinkedInPersonalUrl(slug: string): string {
  return `https://www.linkedin.com/in/${slug}/`;
}

export async function createLinkedInApiClient(
  options: LinkedInApiClientOptions = {},
): Promise<LinkedInApiClient> {
  const workspace = options.workspace ?? process.cwd();
  const apiKey = String(
    options.apiKey
      ?? process.env.TIKHUB_API_KEY
      ?? await readEnvFileValue(workspace, "TIKHUB_API_KEY"),
  ).trim();

  const baseUrl = String(
    options.baseUrl ?? process.env.TIKHUB_BASE_URL ?? DEFAULT_BASE_URL,
  ).replace(/\/+$/, "");

  const rawTimeout = Number(options.timeoutMs ?? process.env.LINKEDIN_API_TIMEOUT_MS ?? DEFAULT_TIMEOUT_MS);
  const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout >= 1000 ? rawTimeout : DEFAULT_TIMEOUT_MS;

  const rawInterval = Number(
    options.minIntervalMs
      ?? process.env.LINKEDIN_API_MIN_INTERVAL_MS
      ?? process.env.TIKHUB_MIN_INTERVAL_MS
      ?? DEFAULT_MIN_INTERVAL_MS,
  );
  const minIntervalMs = Number.isFinite(rawInterval) && rawInterval >= 0 ? rawInterval : DEFAULT_MIN_INTERVAL_MS;

  const rawAttempts = Number(options.maxAttempts ?? process.env.LINKEDIN_API_MAX_ATTEMPTS ?? DEFAULT_MAX_ATTEMPTS);
  const maxAttempts = Number.isInteger(rawAttempts) && rawAttempts >= 1 ? rawAttempts : DEFAULT_MAX_ATTEMPTS;

  const retryDelaysMs = options.retryDelaysMs?.length ? options.retryDelaysMs : DEFAULT_RETRY_DELAYS_MS;

  return {
    apiKey,
    baseUrl,
    timeoutMs,
    minIntervalMs,
    maxAttempts,
    retryDelaysMs,
    fetchImpl: options.fetchImpl ?? fetch,
    enabled: Boolean(apiKey),
  };
}

export async function fetchLinkedInCompanyProfile(
  client: LinkedInApiClient,
  companyUrl: string,
): Promise<LinkedInProfileResult> {
  const url = new URL(`${client.baseUrl}${COMPANY_PROFILE_PATH}`);
  url.searchParams.set("url", companyUrl);

  const json = await requestTikHubJson(client, url, {
    label: "公司主页资料",
    retryOn400: false,
    validate: validateProfilePayload,
  });

  return {
    raw: unwrapProfileData(json),
    requestId: text(json?.request_id),
  };
}

export async function fetchLinkedInCompanyPostsPage(
  client: LinkedInApiClient,
  {
    url: companyUrl,
    start = 0,
    sortBy = "recent",
  }: {
    url: string;
    start?: number;
    sortBy?: "recent" | "top";
  },
): Promise<LinkedInPostsPageResult> {
  const url = new URL(`${client.baseUrl}${COMPANY_POSTS_PATH}`);
  url.searchParams.set("url", companyUrl);
  url.searchParams.set("start", String(Math.max(0, Math.trunc(start))));
  url.searchParams.set("sort_by", sortBy);

  const json = await requestTikHubJson(client, url, {
    label: `公司帖子列表(start=${start})`,
    retryOn400: true,
    validate: validatePostsPayload,
  });

  return parsePostsPage(json, start);
}

export async function fetchLinkedInUserProfile(
  client: LinkedInApiClient,
  profileUrl: string,
): Promise<LinkedInProfileResult> {
  const url = new URL(`${client.baseUrl}${USER_PROFILE_PATH}`);
  url.searchParams.set("url", profileUrl);

  const json = await requestTikHubJson(client, url, {
    label: "个人主页资料",
    retryOn400: false,
    validate: validateProfilePayload,
  });

  return {
    raw: unwrapProfileData(json),
    requestId: text(json?.request_id),
  };
}

export async function fetchLinkedInUserPosts(
  client: LinkedInApiClient,
  {
    url: profileUrl,
    type = "posts",
  }: {
    url: string;
    type?: "posts" | "comments" | "reactions";
  },
): Promise<LinkedInPostsPageResult> {
  const url = new URL(`${client.baseUrl}${USER_POSTS_PATH}`);
  url.searchParams.set("url", profileUrl);
  url.searchParams.set("type", type);

  const json = await requestTikHubJson(client, url, {
    label: "个人帖子列表",
    retryOn400: true,
    validate: validatePostsPayload,
  });

  return parsePostsPage(json, 0);
}

/**
 * 把 TikHub 的公司/个人资料归一成 persistScrapeAccountResult 需要的 accountRow 形状。
 */
export function normalizeLinkedInProfile(
  profile: Record<string, any>,
  source: { account: string; link: string; [key: string]: any },
  canonicalUrl: string,
  extra: {
    requestId?: string;
    pages?: number;
    fetched?: number;
    accountKind: "company" | "personal";
  },
): Record<string, any> {
  const followers = parseFiniteCount(profile.followers ?? profile.follower_count ?? profile.followers_count);
  const displayName = text(profile.name || profile.full_name || profile.company_name) || source.account;
  const externalAccountId = text(
    profile.company_id
      ?? profile.linkedin_num_id
      ?? profile.linkedin_id
      ?? source.externalAccountId,
  );
  const resolvedProfileUrl = text(profile.url) || canonicalUrl || source.link;

  return {
    ...source,
    account: source.account,
    link: source.link,
    profileUrl: resolvedProfileUrl,
    displayName,
    followersText: followers != null ? String(followers) : "",
    followingText: "",
    postsText: "",
    externalAccountId,
    tikhubFollowerCount: followers,
    tikhubCompanyId: text(profile.company_id),
    tikhubProfileId: text(profile.id),
    tikhubRequestId: extra.requestId || "",
    tikhubPages: extra.pages ?? 0,
    tikhubFetched: extra.fetched ?? 0,
    accountKind: extra.accountKind,
    profileDataSource: "tikhub-linkedin-web-v2",
    error: "",
  };
}

/**
 * 从单条 TikHub 帖子对象中提取 activityId：
 *   - 优先从 item.url（如 .../urn:li:activity:7534768287855886336 或 ...-activity-7534768287855886336-xxxx）提取，
 *     因为 ugc/视频帖和转发帖的 item.id 是 ugcPost ID，而 url 里才是平台主键 activityId；
 *   - 提取不到时回退到 item.id。
 */
export function extractActivityIdFromApiPost(item: any): string {
  const candidates = [
    text(item?.url),
    text(item?.post_url),
    text(item?.urn),
    text(item?.activity_urn),
  ].filter(Boolean);

  for (const candidate of candidates) {
    const urnMatch = candidate.match(/urn:li:activity:(\d+)/i);
    if (urnMatch) return urnMatch[1];
    const slugMatch = candidate.match(/-activity-(\d+)/i);
    if (slugMatch) return slugMatch[1];
  }

  const rawId = text(item?.id ?? item?.post_id);
  const idMatch = rawId.match(/(\d{18,19})/);
  return idMatch ? idMatch[1] : rawId;
}

/**
 * 推导帖子发布时间（UTC ISO）：
 *   1) activityId（18-19 位 Snowflake）直接位运算推精确毫秒时间；
 *   2) 若 activityId 非 Snowflake，再尝试 item.id 的 Snowflake；
 *   3) 最后才回退到 item.created_at / item.date（TikHub 帖子列表的 created_at 由相对时间反推，误差可能数天）。
 */
export function resolveApiPostPublishIso(item: any, activityId: string): string {
  if (isPlausibleActivityId(activityId)) {
    const iso = publishIsoFromActivityId(activityId);
    if (iso) return iso;
  }

  const rawId = text(item?.id ?? item?.post_id);
  if (rawId && rawId !== activityId && isPlausibleActivityId(rawId)) {
    const iso = publishIsoFromActivityId(rawId);
    if (iso) return iso;
  }

  const rawDate = text(item?.date || item?.created_at || item?.posted_at);
  if (rawDate) {
    const ts = Date.parse(rawDate);
    if (Number.isFinite(ts)) return new Date(ts).toISOString();
  }

  return "";
}

/**
 * 把 TikHub get_company_posts / get_user_posts 单条数据归一成 RscPost 结构，
 * 以便复用同一套 toContentRows + assertPublishTime + 入库链路。
 */
export function normalizeLinkedInApiPost(item: any): RscPost | null {
  if (!item || typeof item !== "object") return null;

  const activityId = extractActivityIdFromApiPost(item);
  const fallbackUrl = text(item.url || item.post_url);
  if (!activityId && !fallbackUrl) return null;

  const url = activityId
    ? `https://www.linkedin.com/feed/update/urn:li:activity:${activityId}/`
    : fallbackUrl;

  const activity = item.activity && typeof item.activity === "object" ? item.activity : {};
  const likeCount = resolveLikeCount(activity, item);
  const commentCount = parseFiniteCount(activity.num_comments ?? item.comments_count ?? item.num_comments);
  const repostCount = parseFiniteCount(activity.num_shares ?? item.shares_count ?? item.num_shares ?? item.reposts_count);

  const excerpt = text(
    item.text
      || item.commentary
      || item.content?.article?.title
      || item.content?.document?.title
      || item.content?.event?.title,
  ) || null;

  return {
    activityId: activityId || fallbackUrl,
    url,
    publishIso: resolveApiPostPublishIso(item, activityId),
    likeCount,
    commentCount,
    repostCount,
    excerpt,
  };
}

// ── 内部：传输与校验 ──

type InternalRequestOptions = {
  label: string;
  retryOn400: boolean;
  validate?: (json: any) => string | null;
};

function resolveLikeCount(activity: Record<string, any>, item: Record<string, any>): number | null {
  const direct = parseFiniteCount(activity.num_likes ?? item.likes_count ?? item.num_likes);
  if (direct != null) return direct;

  if (Array.isArray(activity.reaction_counts) && activity.reaction_counts.length > 0) {
    let sum = 0;
    let found = false;
    for (const entry of activity.reaction_counts) {
      const count = parseFiniteCount(entry?.count);
      if (count != null) {
        sum += count;
        found = true;
      }
    }
    if (found) return sum;
  }
  return null;
}

function parseFiniteCount(value: unknown): number | null {
  if (value == null || value === "") return null;
  const num = Number(value);
  return Number.isFinite(num) && num >= 0 ? Math.trunc(num) : null;
}

function unwrapProfileData(json: any): Record<string, any> {
  const data = json?.data;
  if (Array.isArray(data)) return (data[0] && typeof data[0] === "object") ? data[0] : {};
  return (data && typeof data === "object") ? data : {};
}

function validateProfilePayload(json: any): string | null {
  const data = unwrapProfileData(json);
  if (!data || typeof data !== "object" || Object.keys(data).length === 0) {
    return "缺少 data 对象";
  }
  return null;
}

function validatePostsPayload(json: any): string | null {
  const container = json?.data;
  if (!container || typeof container !== "object") return "缺少 data 对象";
  if (Array.isArray(container)) return null;
  if (Array.isArray(container.data)) return null;
  return "缺少 data.data 帖子数组";
}

function parsePostsPage(json: any, requestedStart: number): LinkedInPostsPageResult {
  const container = json?.data;
  const items = Array.isArray(container)
    ? container
    : Array.isArray(container?.data)
      ? container.data
      : [];
  const rawPaging = (!Array.isArray(container) && container?.paging && typeof container.paging === "object")
    ? container.paging
    : {};
  const count = parseFiniteCount(rawPaging.count) ?? items.length;
  const start = parseFiniteCount(rawPaging.start) ?? requestedStart;
  const hasMore = typeof rawPaging.has_more === "boolean" ? rawPaging.has_more : null;

  return {
    items,
    paging: { count, start, hasMore },
    requestId: text(json?.request_id),
  };
}

function extractErrorMessage(json: any): string {
  return text(
    json?.detail?.message
      || json?.detail?.message_zh
      || (typeof json?.detail === "string" ? json.detail : "")
      || json?.data?.error
      || json?.data?.errorMessage
      || json?.message
      || json?.message_zh,
  );
}

function isRetryHintMessage(message: string): boolean {
  return /please retry|请重试|try again|temporarily|rate limit|timeout|timed out/i.test(message);
}

function isDeadPageError(errorCode: string, errorMessage: string): boolean {
  return /^(dead_page|not_found|page_not_found|profile_not_found)$/i.test(errorCode)
    || /\b404\b|dead page|not found/i.test(errorMessage);
}

function isTransientDataError(errorCode: string, errorMessage: string): boolean {
  return /^(request_timeout|timeout|rate_limit|temporarily_unavailable|upstream_error|internal_error)$/i.test(errorCode)
    || /timed?\s*out|temporarily|try again|retry|rate limit/i.test(errorMessage);
}

function retryAfterMs(response: Response): number | null {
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
  client: LinkedInApiClient,
  url: URL,
  options: InternalRequestOptions,
): Promise<any> {
  await waitForRateLimit(client.minIntervalMs);

  let response: Response;
  try {
    response = await client.fetchImpl(url, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${client.apiKey}`,
        Accept: "application/json",
      },
      signal: AbortSignal.timeout(client.timeoutMs),
    });
  } catch (cause: any) {
    const detail = cause?.cause?.message || cause?.message || String(cause);
    throw new LinkedInApiError({
      kind: "request_failed",
      label: options.label,
      requestUrl: url.toString(),
      message: `TikHub LinkedIn ${options.label}请求失败：${detail}`,
      retryable: true,
      bodyExcerpt: bodyExcerpt(detail),
    });
  }

  const rawText = await response.text();
  let json: any = null;
  try {
    json = rawText ? JSON.parse(rawText) : null;
  } catch {
    throw new LinkedInApiError({
      kind: "invalid_payload",
      label: options.label,
      requestUrl: url.toString(),
      message: `TikHub LinkedIn ${options.label}返回非 JSON 响应：HTTP ${response.status}`,
      httpStatus: response.status,
      retryable: response.status === 429 || response.status >= 500,
      retryAfterMs: retryAfterMs(response),
      bodyExcerpt: bodyExcerpt(rawText),
    });
  }

  const rawCode = json?.code ?? json?.detail?.code ?? (response.ok ? 200 : response.status);
  const code = Number(rawCode);
  const errMsg = extractErrorMessage(json);

  if (response.status === 401 || response.status === 403 || code === 401 || code === 403) {
    throw new LinkedInApiError({
      kind: "http_error",
      label: options.label,
      requestUrl: url.toString(),
      message: `TikHub LinkedIn ${options.label}鉴权失败（HTTP ${response.status}）：${errMsg || "请检查 TIKHUB_API_KEY 或账户余额"}`,
      httpStatus: response.status,
      responseCode: Number.isFinite(code) ? code : null,
      retryable: false,
      fatal: true,
      bodyExcerpt: bodyExcerpt(rawText),
    });
  }

  if (!response.ok || (Number.isFinite(code) && code !== 200)) {
    const isTransient400 = (response.status === 400 || code === 400)
      && (options.retryOn400 || isRetryHintMessage(errMsg));
    const retryable = response.status === 429 || response.status >= 500 || isTransient400;
    throw new LinkedInApiError({
      kind: "business_error",
      label: options.label,
      requestUrl: url.toString(),
      message: `TikHub LinkedIn ${options.label}失败：HTTP ${response.status} code=${rawCode ?? ""} ${errMsg}`.trim(),
      httpStatus: response.status,
      responseCode: Number.isFinite(code) ? code : null,
      retryable,
      retryAfterMs: retryAfterMs(response),
      bodyExcerpt: bodyExcerpt(rawText),
    });
  }

  // HTTP 200 但 data 内带上游抓取错误（如 dead_page / request_timeout）
  const dataObj = unwrapProfileData(json);
  const dataError = text(dataObj.error);
  const dataErrorCode = text(dataObj.error_code);
  if (dataError || dataErrorCode) {
    if (isDeadPageError(dataErrorCode, dataError)) {
      throw new LinkedInApiError({
        kind: "dead_page",
        label: options.label,
        requestUrl: url.toString(),
        message: `LinkedIn 页面不存在或不可访问（${dataErrorCode || "dead_page"}）：${dataError || url.searchParams.get("url") || ""}`.trim(),
        httpStatus: response.status,
        responseCode: code,
        errorCode: dataErrorCode || "dead_page",
        retryable: false,
        bodyExcerpt: bodyExcerpt(rawText),
      });
    }
    throw new LinkedInApiError({
      kind: "business_error",
      label: options.label,
      requestUrl: url.toString(),
      message: `TikHub LinkedIn ${options.label}上游返回错误（${dataErrorCode || "error"}）：${dataError}`.trim(),
      httpStatus: response.status,
      responseCode: code,
      errorCode: dataErrorCode,
      retryable: isTransientDataError(dataErrorCode, dataError),
      bodyExcerpt: bodyExcerpt(rawText),
    });
  }

  if (options.validate) {
    const problem = options.validate(json);
    if (problem) {
      throw new LinkedInApiError({
        kind: "invalid_payload",
        label: options.label,
        requestUrl: url.toString(),
        message: `TikHub LinkedIn ${options.label}响应结构异常：${problem}`,
        httpStatus: response.status,
        responseCode: code,
        retryable: false,
        bodyExcerpt: bodyExcerpt(rawText),
      });
    }
  }

  return json;
}

async function requestTikHubJson(
  client: LinkedInApiClient,
  url: URL,
  options: InternalRequestOptions,
): Promise<any> {
  if (!client.enabled) {
    throw new LinkedInApiError({
      kind: "request_failed",
      label: options.label,
      requestUrl: url.toString(),
      message: "LinkedIn API 未启用：缺少 TIKHUB_API_KEY",
      retryable: false,
      fatal: true,
    });
  }

  const attempts = Math.max(1, client.maxAttempts);
  for (let attempt = 0; ; attempt++) {
    try {
      return await requestOnce(client, url, options);
    } catch (error) {
      if (!(error instanceof LinkedInApiError) || !error.retryable || attempt + 1 >= attempts) {
        throw error;
      }
      const baseDelay = client.retryDelaysMs[Math.min(attempt, client.retryDelaysMs.length - 1)] ?? 2000;
      const delayMs = Math.max(baseDelay, error.retryAfterMs ?? 0);
      console.warn(
        `[linkedin-api] ${options.label} 第 ${attempt + 1}/${attempts} 次失败，${delayMs}ms 后重试：${error.message}`,
      );
      await sleep(delayMs);
    }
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
