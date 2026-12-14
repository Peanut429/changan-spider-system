import { nowInDisplayTimeZone } from "../../core/time.ts";

export const FORWARDED_HEADERS = [
  "authorization",
  "x-csrf-token",
  "x-twitter-active-user",
  "x-twitter-auth-type",
  "x-twitter-client-language",
  "x-client-transaction-id",
  "content-type",
  "accept",
];

export type XArgs = {
  sinceTime: number | null;
  untilTime: number | null;
  limit: number;
  waitTimeoutMs: number;
  requireLogin: boolean;
};

export type XTimelineMode = "legacy" | "relay";

export type TimelineTemplate = {
  url: string;
  headers: Record<string, string>;
};

export type XProfileStats = {
  displayName: string;
  screenName: string;
  followersText: string;
  followingText: string;
};

export type ParsedTweet = {
  id: string;
  createdAt: string;
  ts: number;
  screenName: string;
  isRetweet: boolean;
  isQuote: boolean;
  isPinned: boolean;
  mediaType: string;
  text: string;
  likeText: string;
  commentText: string;
  shareText: string;
  collectText: string;
  readText: string;
};

export type TimelinePageResult = {
  tweets: ParsedTweet[];
  bottomCursor: string | null;
  cursors: string[];
};

export type TimelineSession = {
  mode: XTimelineMode;
  operationName: string;
  /**
   * Relay 模式首屏由 HTML SSR 直接带出时，第 1 页直接复用这里的数据，
   * 避免重复请求，也兼容帖子数太少滚不出第 2 页的账号。
   * Legacy 模式为 null（第 1 页由 fetchPage(null) 拉取）。
   */
  initialPage: TimelinePageResult | null;
  fetchPage: (cursor: string | null) => Promise<TimelinePageResult>;
};

export function extractForwardedHeaders(allHeaders: Record<string, string>): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(allHeaders || {})) {
    const lower = key.toLowerCase();
    if (FORWARDED_HEADERS.includes(lower)) {
      headers[lower] = String(value);
    }
  }
  return headers;
}

export function hasRequiredAuthHeaders(headers: Record<string, string>): boolean {
  return Boolean(headers.authorization && headers["x-csrf-token"]);
}

export function operationNameFromUrl(url: string): string {
  try {
    return new URL(url).pathname.split("/").filter(Boolean).pop() || "unknown";
  } catch {
    return "unknown";
  }
}

const NON_PROFILE_PATHS = new Set([
  "i",
  "home",
  "explore",
  "notifications",
  "messages",
  "search",
  "settings",
  "login",
]);

export function screenNameFromProfileUrl(url?: string): string {
  if (!url) return "";
  try {
    const first = new URL(url).pathname.split("/").filter(Boolean)[0] || "";
    const cleaned = first.replace(/^@/, "");
    if (!cleaned || NON_PROFILE_PATHS.has(cleaned.toLowerCase())) return "";
    return cleaned;
  } catch {
    return "";
  }
}

function pickExactCount(...values: unknown[]): string {
  for (const value of values) {
    if (value == null) continue;
    if (typeof value === "string" && !value.trim()) continue;
    const num = Number(value);
    if (Number.isFinite(num) && num >= 0) {
      return String(Math.trunc(num));
    }
  }
  return "";
}

export function extractUserProfileStats(
  userResult: any,
  expectedScreenName?: string,
): XProfileStats | null {
  if (!userResult || typeof userResult !== "object") return null;

  const screenName = String(
    userResult?.core?.screen_name
      || userResult?.legacy?.screen_name
      || "",
  ).trim();
  const normalizedExpected = (expectedScreenName || "").replace(/^@/, "").trim().toLowerCase();
  if (normalizedExpected && screenName && screenName.toLowerCase() !== normalizedExpected) {
    return null;
  }

  const followersText = pickExactCount(
    userResult?.relationship_counts?.followers,
    userResult?.legacy?.followers_count,
    userResult?.legacy?.normal_followers_count,
  );
  const followingText = pickExactCount(
    userResult?.relationship_counts?.following,
    userResult?.legacy?.friends_count,
  );
  if (!followersText && !followingText) return null;

  const displayName = String(
    userResult?.core?.name
      || userResult?.legacy?.name
      || "",
  ).trim();

  return {
    displayName,
    screenName,
    followersText,
    followingText,
  };
}

export function toContentRow(tweet: ParsedTweet, account: string, index: number) {
  const type = tweet.isRetweet
    ? "转帖"
    : tweet.mediaType === "video" || tweet.mediaType === "animated_gif"
      ? "视频"
      : tweet.mediaType === "photo"
        ? "图片帖"
        : "帖子";
  return {
    account,
    index,
    type,
    url: `https://x.com/${tweet.screenName}/status/${tweet.id}`,
    tweetId: tweet.id,
    authorHandle: tweet.screenName,
    publishTime: new Date(tweet.ts).toISOString(),
    publishTimePrecision: "second",
    isPinned: !!tweet.isPinned,
    isRetweet: tweet.isRetweet,
    isQuote: tweet.isQuote,
    exposureText: "",
    readText: tweet.readText,
    playText: "",
    likeText: tweet.likeText,
    commentText: tweet.commentText,
    collectText: tweet.collectText,
    shareText: tweet.shareText,
    excerpt: tweet.text,
    visibleText: tweet.text,
    scrapedAt: nowInDisplayTimeZone(),
    error: Number.isFinite(tweet.ts) ? "" : "未识别发布时间",
  };
}
