export type AccountUrlStatus = "ok" | "warning" | "invalid";

export type NormalizeAccountUrlResult = {
  ok: boolean;
  status: AccountUrlStatus;
  platform: string;
  profileUrl: string;
  canonicalUrl: string;
  handle: string;
  message: string;
};

export const PLATFORM_LABELS: Record<string, string> = {
  youtube: "YouTube",
  instagram: "Instagram",
  x: "X",
  facebook: "Facebook",
  tiktok: "TikTok",
  linkedin: "LinkedIn",
};

const RESERVED_PATHS: Record<string, Set<string>> = {
  instagram: new Set(["p", "reel", "reels", "stories", "explore", "share", "accounts", "direct"]),
  x: new Set(["i", "home", "search", "intent", "share", "hashtag", "login", "explore", "notifications", "messages", "settings"]),
  facebook: new Set(["share", "reel", "reels", "watch", "groups", "events", "login", "marketplace", "photo", "story.php", "permalink.php", "sharer.php"]),
  linkedin: new Set(["feed", "posts", "share", "login", "jobs", "pulse", "learning", "events"]),
  youtube: new Set(["watch", "shorts", "playlist", "feed", "results", "gaming", "music", "live", "clip", "embed", "account", "premium", "redirect", "share", "post", "channel", "c", "user"]),
};

const YOUTUBE_TABS = new Set(["videos", "shorts", "streams", "featured", "playlists", "posts", "about", "community", "releases", "podcasts"]);
const FACEBOOK_TABS = new Set(["posts", "videos", "reels", "about", "photos", "mentions", "reviews"]);
const INSTAGRAM_TABS = new Set(["reels", "tagged", "posts"]);

function safeDecodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

function encodePathSegmentPreserveAmp(decoded: string): string {
  return encodeURI(decoded).replace(/\?/g, "%3F").replace(/#/g, "%23");
}

function stripMobilePrefix(host: string): string {
  return host.toLowerCase().replace(/^(www|m|mobile|web|business)\./, "");
}

export function detectPlatformFromUrl(raw: string): string {
  const value = String(raw || "").trim();
  if (!value) return "";
  try {
    const parsed = new URL(/^https?:\/\//i.test(value) ? value : `https://${value}`);
    const host = parsed.hostname.toLowerCase();
    if (host === "youtube.com" || host.endsWith(".youtube.com") || host === "youtu.be") return "youtube";
    if (host === "x.com" || host.endsWith(".x.com") || host === "twitter.com" || host.endsWith(".twitter.com")) return "x";
    if (host === "instagram.com" || host.endsWith(".instagram.com")) return "instagram";
    if (host === "facebook.com" || host.endsWith(".facebook.com") || host === "fb.com" || host.endsWith(".fb.com")) return "facebook";
    if (host === "tiktok.com" || host.endsWith(".tiktok.com")) return "tiktok";
    if (host === "linkedin.com" || host.endsWith(".linkedin.com")) return "linkedin";
  } catch {
    return "";
  }
  return "";
}

function isAllowedHost(platform: string, host: string): boolean {
  const lower = host.toLowerCase();
  if (platform === "linkedin") {
    return lower === "linkedin.com" || lower === "www.linkedin.com" || lower === "m.linkedin.com" || /^[a-z]{2}\.linkedin\.com$/.test(lower);
  }
  const bare = stripMobilePrefix(lower);
  if (platform === "youtube") return bare === "youtube.com";
  if (platform === "instagram") return bare === "instagram.com";
  if (platform === "x") return bare === "x.com" || bare === "twitter.com";
  if (platform === "facebook") return bare === "facebook.com" || bare === "fb.com";
  if (platform === "tiktok") return bare === "tiktok.com";
  return false;
}

function invalid(platform: string, profileUrl: string, message: string): NormalizeAccountUrlResult {
  return {
    ok: false,
    status: "invalid",
    platform,
    profileUrl,
    canonicalUrl: "",
    handle: "",
    message,
  };
}

/**
 * 统一账号主页链接规范化与 handle 推导：
 * - 除 Facebook `/profile.php?id=...` 保留 `id` 外，其余平台全部剥离 query，仅靠纯路径唯一标识账号；
 * - `profileUrl` 为规范可访问/可抓取链接，`canonicalUrl` 为全局唯一比较键（除 YouTube `/channel/UC...` 区分大小写外一律小写）；
 * - `handle` 直接由规范化后的路径推导，确保同一链接在所有分组下永远对应唯一账号与唯一 handle。
 */
export function normalizeAccountUrl(rawUrl: string, expectedPlatform?: string): NormalizeAccountUrlResult {
  const value = String(rawUrl || "").trim();
  const normalizedExpected = String(expectedPlatform || "").trim().toLowerCase();

  if (!value) {
    return invalid(normalizedExpected, "", "缺少账号链接");
  }

  const withProtocol = /^https?:\/\//i.test(value) ? value : `https://${value}`;
  let parsed: URL;
  try {
    parsed = new URL(withProtocol);
  } catch {
    return invalid(normalizedExpected, value, "链接格式无效");
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return invalid(normalizedExpected, value, "链接必须是 http/https");
  }

  const detectedPlatform = detectPlatformFromUrl(parsed.toString());
  const platform = normalizedExpected || detectedPlatform;

  if (!platform) {
    return invalid("", parsed.toString(), "无法从链接识别平台");
  }
  if (platform === "fake") {
    const clean = `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`;
    const seg = parsed.pathname.split("/").filter(Boolean)[0] || "fake";
    return {
      ok: true,
      status: "ok",
      platform: "fake",
      profileUrl: clean,
      canonicalUrl: `fake/${seg.toLowerCase()}`,
      handle: seg,
      message: "",
    };
  }
  if (normalizedExpected && detectedPlatform && normalizedExpected !== detectedPlatform) {
    return invalid(
      normalizedExpected,
      parsed.toString(),
      `链接域名属于 ${PLATFORM_LABELS[detectedPlatform] || detectedPlatform}，与平台不一致`,
    );
  }
  if (!isAllowedHost(platform, parsed.hostname)) {
    return invalid(
      platform,
      parsed.toString(),
      `不是 ${PLATFORM_LABELS[platform] || platform} 的标准域名`,
    );
  }

  let cleaned = Boolean(parsed.hash);
  const rawSegments = parsed.pathname.split("/").filter(Boolean);
  if (!rawSegments.length) {
    return invalid(platform, parsed.toString(), "不是标准账号主页链接（缺少账号路径）");
  }

  const firstLower = rawSegments[0].toLowerCase();

  if (platform === "facebook") {
    if (firstLower === "profile.php") {
      const id = (parsed.searchParams.get("id") || "").trim();
      if (!id) {
        return invalid(platform, parsed.toString(), "Facebook 主页缺少 id");
      }
      if ([...parsed.searchParams.keys()].some((key) => key !== "id")) {
        cleaned = true;
      }
      const profileUrl = `https://www.facebook.com/profile.php?id=${encodeURIComponent(id)}`;
      const canonicalUrl = `facebook.com/profile.php?id=${id.toLowerCase()}`;
      return {
        ok: true,
        status: cleaned || profileUrl !== value ? "warning" : "ok",
        platform,
        profileUrl,
        canonicalUrl,
        handle: id,
        message: cleaned ? "已清理链接中的多余参数" : "",
      };
    }

    if ([...parsed.searchParams.keys()].length > 0) cleaned = true;

    if (firstLower === "people" && rawSegments.length >= 3 && /^\d+$/.test(rawSegments[2])) {
      const id = rawSegments[2];
      const profileUrl = `https://www.facebook.com/profile.php?id=${id}`;
      return {
        ok: true,
        status: "warning",
        platform,
        profileUrl,
        canonicalUrl: `facebook.com/profile.php?id=${id}`,
        handle: id,
        message: "已规范化为 Facebook 标准数字主页链接",
      };
    }

    if (firstLower === "p" && rawSegments.length === 2) {
      const slug = safeDecodeSegment(rawSegments[1]);
      const profileUrl = `https://www.facebook.com/p/${encodePathSegmentPreserveAmp(slug)}`;
      return {
        ok: true,
        status: cleaned ? "warning" : "ok",
        platform,
        profileUrl,
        canonicalUrl: `facebook.com/p/${slug.toLowerCase()}`,
        handle: slug,
        message: cleaned ? "已清理链接中的跟踪参数" : "",
      };
    }

    if (RESERVED_PATHS.facebook.has(firstLower)) {
      return invalid(platform, parsed.toString(), "不是标准账号主页链接（可能是分享链接、帖子链接或短链）");
    }

    if (rawSegments.length === 1 || (rawSegments.length === 2 && FACEBOOK_TABS.has(rawSegments[1].toLowerCase()))) {
      if (rawSegments.length === 2) cleaned = true;
      const slug = safeDecodeSegment(rawSegments[0]);
      const profileUrl = `https://www.facebook.com/${encodePathSegmentPreserveAmp(slug)}`;
      return {
        ok: true,
        status: cleaned ? "warning" : "ok",
        platform,
        profileUrl,
        canonicalUrl: `facebook.com/${slug.toLowerCase()}`,
        handle: slug,
        message: cleaned ? "已清理链接中的跟踪参数或子标签路径" : "",
      };
    }

    return invalid(platform, parsed.toString(), "不是标准账号主页链接（可能是分享链接、帖子链接或短链）");
  }

  // 非 Facebook 平台一律剥离全部 query 参数
  if ([...parsed.searchParams.keys()].length > 0) cleaned = true;

  if (platform === "instagram") {
    if (RESERVED_PATHS.instagram.has(firstLower)) {
      return invalid(platform, parsed.toString(), "不是标准账号主页链接（可能是帖子、Reels 或分享链接）");
    }
    if (rawSegments.length === 1 || (rawSegments.length === 2 && INSTAGRAM_TABS.has(rawSegments[1].toLowerCase()))) {
      if (rawSegments.length === 2) cleaned = true;
      const slug = safeDecodeSegment(rawSegments[0]);
      const profileUrl = `https://www.instagram.com/${encodePathSegmentPreserveAmp(slug)}`;
      return {
        ok: true,
        status: cleaned ? "warning" : "ok",
        platform,
        profileUrl,
        canonicalUrl: `instagram.com/${slug.toLowerCase()}`,
        handle: slug,
        message: cleaned ? "已清理链接中的跟踪参数" : "",
      };
    }
    return invalid(platform, parsed.toString(), "不是标准账号主页链接（可能是帖子、Reels 或分享链接）");
  }

  if (platform === "x") {
    if (rawSegments.length !== 1 || RESERVED_PATHS.x.has(firstLower) || !/^[A-Za-z0-9_]{1,15}$/.test(rawSegments[0])) {
      return invalid(platform, parsed.toString(), "不是标准 X 账号主页链接");
    }
    const slug = rawSegments[0];
    const profileUrl = `https://x.com/${slug}`;
    return {
      ok: true,
      status: cleaned ? "warning" : "ok",
      platform,
      profileUrl,
      canonicalUrl: `x.com/${slug.toLowerCase()}`,
      handle: slug,
      message: cleaned ? "已清理链接中的跟踪参数" : "",
    };
  }

  if (platform === "tiktok") {
    if (rawSegments.length !== 1 || !rawSegments[0].startsWith("@") || rawSegments[0].length <= 1) {
      return invalid(platform, parsed.toString(), "不是标准 TikTok 账号主页链接（需包含 /@账号名）");
    }
    const handle = safeDecodeSegment(rawSegments[0]);
    const profileUrl = `https://www.tiktok.com/${encodePathSegmentPreserveAmp(handle)}`;
    return {
      ok: true,
      status: cleaned ? "warning" : "ok",
      platform,
      profileUrl,
      canonicalUrl: `tiktok.com/${handle.toLowerCase()}`,
      handle,
      message: cleaned ? "已清理链接中的跟踪参数" : "",
    };
  }

  if (platform === "linkedin") {
    if ((firstLower === "company" || firstLower === "in") && rawSegments.length >= 2) {
      if (rawSegments.length > 2) cleaned = true;
      const slug = safeDecodeSegment(rawSegments[1]);
      if (!slug) {
        return invalid(platform, parsed.toString(), "不是标准 LinkedIn 主页链接");
      }
      const encodedSlug = encodePathSegmentPreserveAmp(slug);
      const profileUrl = `https://www.linkedin.com/${firstLower}/${encodedSlug}`;
      return {
        ok: true,
        status: cleaned ? "warning" : "ok",
        platform,
        profileUrl,
        canonicalUrl: `linkedin.com/${firstLower}/${slug.toLowerCase()}`,
        handle: slug,
        message: cleaned ? "已清理链接中的子标签路径或跟踪参数" : "",
      };
    }
    return invalid(platform, parsed.toString(), "不是标准 LinkedIn 公司或个人主页链接");
  }

  if (platform === "youtube") {
    if (rawSegments[0].startsWith("@") && rawSegments[0].length > 1) {
      if (rawSegments.length === 1 || (rawSegments.length === 2 && YOUTUBE_TABS.has(rawSegments[1].toLowerCase()))) {
        if (rawSegments.length === 2) cleaned = true;
        const handle = safeDecodeSegment(rawSegments[0]);
        const profileUrl = `https://www.youtube.com/${encodePathSegmentPreserveAmp(handle)}`;
        return {
          ok: true,
          status: cleaned ? "warning" : "ok",
          platform,
          profileUrl,
          canonicalUrl: `youtube.com/${handle.toLowerCase()}`,
          handle,
          message: cleaned ? "已清理链接中的子标签路径或跟踪参数" : "",
        };
      }
      return invalid(platform, parsed.toString(), "不是标准 YouTube 频道主页链接");
    }

    if (firstLower === "channel" && rawSegments.length >= 2) {
      if (rawSegments.length === 2 || (rawSegments.length === 3 && YOUTUBE_TABS.has(rawSegments[2].toLowerCase()))) {
        if (rawSegments.length === 3) cleaned = true;
        const channelId = rawSegments[1];
        const profileUrl = `https://www.youtube.com/channel/${channelId}`;
        // YouTube Channel ID（UC...）区分大小写，canonicalUrl 保留原始大小写
        return {
          ok: true,
          status: cleaned ? "warning" : "ok",
          platform,
          profileUrl,
          canonicalUrl: `youtube.com/channel/${channelId}`,
          handle: channelId,
          message: cleaned ? "已清理链接中的子标签路径或跟踪参数" : "",
        };
      }
      return invalid(platform, parsed.toString(), "不是标准 YouTube 频道主页链接");
    }

    if ((firstLower === "c" || firstLower === "user") && rawSegments.length >= 2) {
      if (rawSegments.length === 2 || (rawSegments.length === 3 && YOUTUBE_TABS.has(rawSegments[2].toLowerCase()))) {
        if (rawSegments.length === 3) cleaned = true;
        const name = safeDecodeSegment(rawSegments[1]);
        const profileUrl = `https://www.youtube.com/${firstLower}/${encodePathSegmentPreserveAmp(name)}`;
        return {
          ok: true,
          status: cleaned ? "warning" : "ok",
          platform,
          profileUrl,
          canonicalUrl: `youtube.com/${firstLower}/${name.toLowerCase()}`,
          handle: name,
          message: cleaned ? "已清理链接中的子标签路径或跟踪参数" : "",
        };
      }
      return invalid(platform, parsed.toString(), "不是标准 YouTube 频道主页链接");
    }

    if (rawSegments.length === 1 && !RESERVED_PATHS.youtube.has(firstLower)) {
      const custom = safeDecodeSegment(rawSegments[0]);
      const profileUrl = `https://www.youtube.com/${encodePathSegmentPreserveAmp(custom)}`;
      return {
        ok: true,
        status: cleaned ? "warning" : "ok",
        platform,
        profileUrl,
        canonicalUrl: `youtube.com/${custom.toLowerCase()}`,
        handle: custom,
        message: cleaned ? "已清理链接中的跟踪参数" : "",
      };
    }

    return invalid(platform, parsed.toString(), "不是标准 YouTube 频道主页链接");
  }

  return invalid(platform, parsed.toString(), `不支持的平台：${platform}`);
}
