import { assertPublishTime } from "../publish-time.ts";
import { truncateText } from "../../core/strings.ts";
import { pageFetch } from "../../core/page-http.ts";
import {
  extractForwardedHeaders,
  extractUserProfileStats,
  hasRequiredAuthHeaders,
  operationNameFromUrl,
  type ParsedTweet,
  type TimelinePageResult,
  type TimelineSession,
  type TimelineTemplate,
  type XProfileStats,
} from "./shared.ts";

/**
 * 新版 X React Streaming SSR + Relay 模式：
 *   - 首屏第 1 页直接随主页 HTML 的流式 <script> 下发（ProfileOriginalsProduct-Timeline）
 *   - 翻页接口：https://api.x.com/graphql/<hash>/UserOriginalsTimeline
 *   - 响应路径：data.user_result_by_screen_name.result.profile_user_originals_timeline.timeline.instructions
 *   - 帖子字段改为 rest_id / details / counts / media_entities2 / quoted_tweet_results，
 *     游标与指令类型改为 cursor_type / __typename
 */

const DEFAULT_RELAY_OPERATION = "UserOriginalsTimeline";

export type RelaySsrTimeline = {
  instructions: any[];
  queryHash: string | null;
  variables: Record<string, any> | null;
  operationName: string;
};

export function isRelayGraphqlUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.hostname === "api.x.com" && parsed.pathname.startsWith("/graphql/");
  } catch {
    return url.includes("api.x.com/graphql/");
  }
}

export function extractRelayInstructions(body: any): any[] | null {
  const userResult = body?.data?.user_result_by_screen_name?.result;
  if (!userResult || typeof userResult !== "object") return null;

  const direct = userResult?.profile_user_originals_timeline?.timeline?.instructions;
  if (Array.isArray(direct)) return direct;

  // 兜底匹配同层其它 profile_user_*_timeline 字段，避免 X 微调字段名时直接漏判。
  for (const [key, value] of Object.entries(userResult)) {
    if (!key.startsWith("profile_user_") || !key.endsWith("_timeline")) continue;
    const candidate = (value as any)?.timeline?.instructions;
    if (Array.isArray(candidate)) return candidate;
  }
  return null;
}

export function extractRelayProfile(body: any, expectedScreenName?: string): XProfileStats | null {
  const userResult = body?.data?.user_result_by_screen_name?.result;
  return extractUserProfileStats(userResult, expectedScreenName);
}

/**
 * 解析新版 X 主页 HTML 流式 SSR 中的账号资料块：
 * 同一个 <script> 内可能包含多个 `value:"..."` 的 Relay payload，
 * 其中资料查询结果包含 `data.user_result_by_screen_name.result.relationship_counts.{followers, following}`。
 */
export function extractRelaySsrProfile(html: string, expectedScreenName?: string): XProfileStats | null {
  if (!html || !html.includes("user_result_by_screen_name")) return null;
  const scriptRe = /<script\b[^>]*>([\s\S]*?)<\/script>/gi;
  const valueRe = /(?:^|[,{]\s*)value:"((?:\\.|[^"\\])*)"/g;
  let scriptMatch: RegExpExecArray | null;
  while ((scriptMatch = scriptRe.exec(html)) !== null) {
    const scriptText = scriptMatch[1];
    if (!scriptText.includes("user_result_by_screen_name")) continue;
    valueRe.lastIndex = 0;
    let valueMatch: RegExpExecArray | null;
    while ((valueMatch = valueRe.exec(scriptText)) !== null) {
      let rawValue: string;
      try {
        rawValue = JSON.parse(`"${valueMatch[1]}"`);
      } catch {
        continue;
      }
      if (!rawValue.includes("user_result_by_screen_name")) continue;
      let payload: any;
      try {
        payload = JSON.parse(rawValue);
      } catch {
        continue;
      }
      const profile = extractRelayProfile(payload, expectedScreenName);
      if (profile) return profile;
    }
  }
  return null;
}

/**
 * 从 JS 对象字面量片段里提取类似 `propName:"..."` 的字符串属性值并反转义。
 */
function extractJsStringProp(source: string, propName: string): string | null {
  const pattern = new RegExp(`(?:^|[,{]\\s*)${propName}:"((?:\\\\.|[^"\\\\])*)"`);
  const match = pattern.exec(source);
  if (!match) return null;
  try {
    return JSON.parse(`"${match[1]}"`);
  } catch {
    return null;
  }
}

/**
 * 解析新版 X 主页 HTML 流式 SSR 中的时间线脚本块：
 *   <script ...>($R=>$R[34].next($R[42]={kind:1,requestId:4,key:"<hash>{...}",value:"{\"data\":...}"}))...
 */
export function extractRelaySsrTimeline(html: string): RelaySsrTimeline | null {
  if (!html || !html.includes("user_result_by_screen_name")) return null;
  const scriptRe = /<script\b[^>]*>([\s\S]*?)<\/script>/gi;
  let match: RegExpExecArray | null;
  while ((match = scriptRe.exec(html)) !== null) {
    const scriptText = match[1];
    if (!scriptText.includes("profile_user_") && !scriptText.includes("ProfileOriginalsProduct-Timeline")) {
      continue;
    }
    const rawValue = extractJsStringProp(scriptText, "value");
    if (!rawValue) continue;
    let payload: any;
    try {
      payload = JSON.parse(rawValue);
    } catch {
      continue;
    }
    const instructions = extractRelayInstructions(payload);
    if (!instructions) continue;

    let queryHash: string | null = null;
    let variables: Record<string, any> | null = null;
    const rawKey = extractJsStringProp(scriptText, "key");
    if (rawKey) {
      const braceIdx = rawKey.indexOf("{");
      if (braceIdx > 0) {
        queryHash = rawKey.slice(0, braceIdx).trim() || null;
        try {
          const parsedVars = JSON.parse(rawKey.slice(braceIdx));
          if (parsedVars && typeof parsedVars === "object" && !Array.isArray(parsedVars)) {
            variables = parsedVars;
          }
        } catch {
          variables = null;
        }
      }
    }

    return {
      instructions,
      queryHash,
      variables,
      operationName: DEFAULT_RELAY_OPERATION,
    };
  }
  return null;
}

export function buildRelayTimelineUrl(
  queryHash: string,
  variables: Record<string, any>,
  operationName = DEFAULT_RELAY_OPERATION,
): string {
  const url = new URL(`https://api.x.com/graphql/${queryHash}/${operationName}`);
  url.searchParams.set("variables", JSON.stringify(variables));
  return url.toString();
}

function unwrapTweetResult(raw: any): any {
  if (!raw || typeof raw !== "object") return null;
  if (raw.__typename === "TweetWithVisibilityResults" && raw.tweet) return raw.tweet;
  return raw;
}

export function parseRelayTweet(itemContent: any): Omit<ParsedTweet, "isPinned"> | null {
  const result = unwrapTweetResult(itemContent?.tweet_results?.result);
  if (!result || result.__typename !== "Tweet") return null;

  const retweeted = unwrapTweetResult(
    result.retweeted_status_result?.result || result.retweeted_tweet_results?.result,
  );
  const source = retweeted || result;
  const legacy = source.legacy || {};
  const details = source.details || {};
  const counts = source.counts || legacy;

  const id = String(source.rest_id || legacy.id_str || "").trim();
  if (!id) return null;

  const screenName = String(
    source.core?.user_results?.result?.core?.screen_name
      || source.core?.user_results?.result?.legacy?.screen_name
      || "",
  );

  const createdAtMs = Number(details.created_at_ms);
  const ts = Number.isFinite(createdAtMs) && createdAtMs > 0
    ? createdAtMs
    : (legacy.created_at ? Date.parse(legacy.created_at) : NaN);

  assertPublishTime({
    platform: "x",
    account: screenName,
    kind: "帖子",
    url: `https://x.com/${screenName}/status/${id}`,
    publishTime: ts,
    source: Object.keys(details).length ? details : source,
  });

  const mediaType = String(
    source.media_entities2?.[0]?.type
      || legacy.extended_entities?.media?.[0]?.type
      || legacy.entities?.media?.[0]?.type
      || "",
  );

  const text = String(
    source.note_tweet?.note_tweet_results?.result?.text
      || details.full_text
      || legacy.full_text
      || "",
  ).replace(/\s+/g, " ").trim();

  const isQuote = Boolean(
    source.quoted_tweet_results?.result
      || source.quoted_status_result?.result
      || source.quoted_status_permalink
      || legacy.is_quote_status,
  );

  return {
    id,
    createdAt: legacy.created_at || new Date(ts).toISOString(),
    ts,
    screenName,
    isRetweet: !!retweeted,
    isQuote,
    mediaType,
    text,
    likeText: String(counts.favorite_count ?? ""),
    commentText: String(counts.reply_count ?? ""),
    shareText: String(counts.retweet_count ?? ""),
    collectText: String(counts.bookmark_count ?? ""),
    readText: source.views?.count != null ? String(source.views.count) : "",
  };
}

export function parseRelayTimelineInstructions(instructions: any[]): TimelinePageResult {
  const tweets: ParsedTweet[] = [];
  let bottomCursor: string | null = null;
  const cursors: string[] = [];

  const pushContent = (content: any, isPinned: boolean) => {
    if (!content || typeof content !== "object") return;
    const cursorType = content.cursor_type || content.cursorType;
    if (cursorType) cursors.push(cursorType);
    if (cursorType === "Bottom" && content.value) bottomCursor = String(content.value);

    const itemContent = content.content || content.itemContent;
    const top = parseRelayTweet(itemContent);
    if (top) tweets.push({ ...top, isPinned: !!isPinned });

    for (const item of content.items || []) {
      const subContent = item?.item?.content || item?.item?.itemContent;
      const tweet = parseRelayTweet(subContent);
      if (tweet) tweets.push({ ...tweet, isPinned: false });
    }
  };

  for (const instruction of instructions || []) {
    const insType = instruction?.__typename || instruction?.type;
    if (insType === "TimelineAddToModule") {
      for (const item of instruction.moduleItems || []) {
        const subContent = item?.item?.content || item?.item?.itemContent;
        const tweet = parseRelayTweet(subContent);
        if (tweet) tweets.push({ ...tweet, isPinned: false });
      }
    }
    if (instruction?.entry) pushContent(instruction.entry.content, true);
    for (const entry of instruction?.entries || []) pushContent(entry.content, false);
  }

  return { tweets, bottomCursor, cursors };
}

export async function fetchRelayTimelinePage(
  page: any,
  template: TimelineTemplate,
  cursor: string | null,
): Promise<TimelinePageResult> {
  const base = new URL(template.url);
  const variables = JSON.parse(base.searchParams.get("variables") || "{}");
  if (cursor) variables.cursor = cursor;
  else delete variables.cursor;
  base.searchParams.set("variables", JSON.stringify(variables));

  const response = await pageFetch(page, base.toString(), { headers: template.headers });

  if (response.status !== 200) {
    throw new Error(`X 新版时间线接口返回 HTTP ${response.status}：${truncateText(response.text, 300)}`);
  }
  let body: any;
  try {
    body = JSON.parse(response.text);
  } catch {
    throw new Error(`X 新版时间线接口响应不是 JSON：${truncateText(response.text, 300)}`);
  }
  const instructions = extractRelayInstructions(body);
  if (!instructions) {
    throw new Error(`X 新版时间线接口响应结构不含 timeline instructions：${truncateText(JSON.stringify(body), 300)}`);
  }
  return parseRelayTimelineInstructions(instructions);
}

/**
 * 兜底：若 SSR 未带出完整 queryHash/variables 或初始加载未捕到授权请求头，
 * 滚动页面触发一次真实的 UserOriginalsTimeline 请求来拿到翻页模板。
 */
export async function captureRelayTemplateByScroll(
  page: any,
  timeoutMs: number,
): Promise<{ template: TimelineTemplate; instructions: any[] }> {
  let captured: { template: TimelineTemplate; instructions: any[] } | null = null;
  let failure: Error | null = null;

  const handler = async (response: any) => {
    if (captured || failure) return;
    const url = response.url();
    if (!isRelayGraphqlUrl(url)) return;
    let body: any;
    try {
      body = await response.json();
    } catch {
      return;
    }
    const instructions = extractRelayInstructions(body);
    if (!instructions) return;
    const allHeaders = await response.request().allHeaders();
    const headers = extractForwardedHeaders(allHeaders);
    if (!hasRequiredAuthHeaders(headers)) {
      failure = new Error(`新版时间线接口请求头不完整（缺少 authorization 或 x-csrf-token）：${Object.keys(headers).join(", ")}`);
      return;
    }
    captured = { template: { url, headers }, instructions };
  };

  page.on("response", handler);
  try {
    const deadline = Date.now() + timeoutMs;
    while (!captured && !failure && Date.now() < deadline) {
      await page.evaluate(() => window.scrollBy(0, 2600)).catch(() => {});
      const stepEnd = Math.min(deadline, Date.now() + 1200);
      while (!captured && !failure && Date.now() < stepEnd) {
        await page.waitForTimeout(250);
      }
    }
  } finally {
    page.off("response", handler);
  }

  if (failure) throw failure;
  if (!captured) {
    throw new Error(`等待 X 新版时间线翻页接口响应超时（${timeoutMs}ms）：${page.url()}`);
  }
  return captured;
}

export function createRelaySession({
  page,
  initialInstructions,
  template,
  operationName,
  waitTimeoutMs,
}: {
  page: any;
  initialInstructions: any[] | null;
  template: TimelineTemplate | null;
  operationName?: string;
  waitTimeoutMs: number;
}): TimelineSession {
  let activeTemplate = template;
  const resolvedOperation = operationName
    || (template ? operationNameFromUrl(template.url) : DEFAULT_RELAY_OPERATION);

  return {
    mode: "relay",
    operationName: resolvedOperation,
    initialPage: initialInstructions ? parseRelayTimelineInstructions(initialInstructions) : null,
    fetchPage: async (cursor) => {
      if (!activeTemplate) {
        const captured = await captureRelayTemplateByScroll(page, waitTimeoutMs);
        activeTemplate = captured.template;
      }
      return fetchRelayTimelinePage(page, activeTemplate, cursor);
    },
  };
}
