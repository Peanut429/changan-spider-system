import { assertPublishTime } from "../publish-time.ts";
import { truncateText } from "../../core/strings.ts";
import { pageFetch } from "../../core/page-http.ts";
import {
  extractUserProfileStats,
  operationNameFromUrl,
  type ParsedTweet,
  type TimelinePageResult,
  type TimelineSession,
  type TimelineTemplate,
  type XProfileStats,
} from "./shared.ts";

/**
 * 旧版 X SPA 模式：
 *   - 接口路径：https://x.com/i/api/graphql/<hash>/UserTweets
 *   - 响应路径：data.user.result.timeline.timeline.instructions
 *   - 帖子字段主要集中在 legacy 对象中
 */

export function isLegacyGraphqlUrl(url: string): boolean {
  return url.includes("/i/api/graphql/");
}

export function extractLegacyInstructions(body: any): any[] | null {
  const instructions = body?.data?.user?.result?.timeline?.timeline?.instructions;
  return Array.isArray(instructions) ? instructions : null;
}

export function extractLegacyProfile(body: any, expectedScreenName?: string): XProfileStats | null {
  const userResult = body?.data?.user?.result || body?.data?.user_result_by_screen_name?.result;
  return extractUserProfileStats(userResult, expectedScreenName);
}

function unwrapTweetResult(raw: any): any {
  if (!raw || typeof raw !== "object") return null;
  if (raw.__typename === "TweetWithVisibilityResults" && raw.tweet) return raw.tweet;
  return raw;
}

export function parseLegacyTweet(itemContent: any): Omit<ParsedTweet, "isPinned"> | null {
  const result = unwrapTweetResult(itemContent?.tweet_results?.result);
  if (!result || result.__typename !== "Tweet") return null;
  const retweeted = unwrapTweetResult(result.retweeted_status_result?.result);
  const source = retweeted || result;
  const legacy = source.legacy || {};
  if (!legacy.id_str) return null;
  const screenName = source.core?.user_results?.result?.core?.screen_name
    || source.core?.user_results?.result?.legacy?.screen_name
    || "";
  const ts = legacy.created_at ? Date.parse(legacy.created_at) : NaN;
  // created_at 缺失时 Date.parse 是 NaN，后面 toISOString() 会抛看不懂的 RangeError，
  // 这里提前判掉，把原始 legacy 打进日志。
  assertPublishTime({
    platform: "x",
    account: screenName,
    kind: "帖子",
    url: `https://x.com/${screenName}/status/${legacy.id_str}`,
    publishTime: ts,
    source: legacy,
  });
  return {
    id: legacy.id_str,
    createdAt: legacy.created_at,
    ts,
    screenName,
    isRetweet: !!retweeted,
    isQuote: !!legacy.is_quote_status,
    mediaType: legacy.extended_entities?.media?.[0]?.type || legacy.entities?.media?.[0]?.type || "",
    text: String(source.note_tweet?.note_tweet_results?.result?.text || legacy.full_text || "").replace(/\s+/g, " ").trim(),
    likeText: String(legacy.favorite_count ?? ""),
    commentText: String(legacy.reply_count ?? ""),
    shareText: String(legacy.retweet_count ?? ""),
    collectText: String(legacy.bookmark_count ?? ""),
    readText: source.views?.count ? String(source.views.count) : "",
  };
}

export function parseLegacyTimelineInstructions(instructions: any[]): TimelinePageResult {
  const tweets: ParsedTweet[] = [];
  let bottomCursor: string | null = null;
  const cursors: string[] = [];

  const pushContent = (content: any, isPinned: boolean) => {
    if (content?.cursorType) cursors.push(content.cursorType);
    if (content?.cursorType === "Bottom") bottomCursor = content.value;
    const top = parseLegacyTweet(content?.itemContent);
    if (top) tweets.push({ ...top, isPinned: !!isPinned });
    for (const item of content?.items || []) {
      const tweet = parseLegacyTweet(item?.item?.itemContent);
      if (tweet) tweets.push({ ...tweet, isPinned: false });
    }
  };

  for (const instruction of instructions || []) {
    if (instruction.type === "TimelineAddToModule") {
      for (const item of instruction.moduleItems || []) {
        const tweet = parseLegacyTweet(item?.item?.itemContent);
        if (tweet) tweets.push({ ...tweet, isPinned: false });
      }
    }
    // TimelinePinEntry 用单数 entry 承载置顶帖，其余时间线用 entries 数组。
    if (instruction.entry) pushContent(instruction.entry.content, true);
    for (const entry of instruction.entries || []) pushContent(entry.content, false);
  }

  return { tweets, bottomCursor, cursors };
}

export async function fetchLegacyTimelinePage(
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
    throw new Error(`X 旧版时间线接口返回 HTTP ${response.status}：${truncateText(response.text, 300)}`);
  }
  let body: any;
  try {
    body = JSON.parse(response.text);
  } catch {
    throw new Error(`X 旧版时间线接口响应不是 JSON：${truncateText(response.text, 300)}`);
  }
  const instructions = extractLegacyInstructions(body);
  if (!instructions) {
    throw new Error(`X 旧版时间线接口响应结构不含 timeline instructions：${truncateText(JSON.stringify(body), 300)}`);
  }
  return parseLegacyTimelineInstructions(instructions);
}

export function createLegacySession(page: any, template: TimelineTemplate): TimelineSession {
  return {
    mode: "legacy",
    operationName: operationNameFromUrl(template.url),
    initialPage: null,
    fetchPage: (cursor) => fetchLegacyTimelinePage(page, template, cursor),
  };
}
