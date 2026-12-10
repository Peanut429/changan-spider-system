import { FatalPlatformError } from "../errors.ts";
import type { AccountContext, AccountScrapeResult, PlatformScraper } from "../types.ts";
import {
  extractForwardedHeaders,
  hasRequiredAuthHeaders,
  toContentRow,
  type TimelineSession,
  type TimelineTemplate,
  type XArgs,
} from "./shared.ts";
import {
  createLegacySession,
  extractLegacyInstructions,
  isLegacyGraphqlUrl,
} from "./legacy.ts";
import {
  buildRelayTimelineUrl,
  captureRelayTemplateByScroll,
  createRelaySession,
  extractRelayInstructions,
  extractRelaySsrTimeline,
  isRelayGraphqlUrl,
  type RelaySsrTimeline,
} from "./relay.ts";

function isFatalAccountError(error: any) {
  const message = String(error?.message || error || "");
  return /未登录|登录 X|无法连接到 Chrome/i.test(message);
}

async function assertLoggedIn(page: any) {
  const state = await page.evaluate(() => {
    const body = document.body?.innerText || "";
    const loginForm = !!document.querySelector('input[name="text"], input[name="password"], a[href="/login"], a[href*="/i/flow/login"]');
    const loginGate = /Sign in to X|Log in to X|登录 X|注册 X|Sign up for X/i.test(body);
    const loggedInNav = !!document.querySelector('a[href="/home"], a[href="/notifications"], a[href="/messages"], [data-testid="SideNav_AccountSwitcher_Button"]');
    return { loginForm, loginGate, loggedInNav, sample: body.split("\n").slice(0, 14).join(" / ") };
  });
  if ((state.loginForm || state.loginGate) && !state.loggedInNav) {
    throw new Error([
      "当前 X 浏览器未登录，已停止抓取。",
      "请先运行 pnpm run x:open-browser，在打开的窗口里登录 X。",
      `页面状态：${state.sample}`,
    ].join("\n"));
  }
}

// 账号资料兼容旧版（JSON-LD + UserName）与新版 Relay（main h1 + 关注/粉丝链接 + 页面文本）。
async function collectProfile(page: any, source: { account: string }) {
  return page.evaluate((fallbackAccount: string) => {
    function text(el: Element | null) {
      return ((el as HTMLElement)?.innerText || el?.textContent || "").replace(/\s+/g, " ").trim();
    }
    function asArray(value: any) {
      if (Array.isArray(value)) return value;
      return value == null ? [] : [value];
    }
    function parseProfileSchema() {
      const scripts = [...document.querySelectorAll('script[type="application/ld+json"]')];
      for (const script of scripts) {
        try {
          const json = JSON.parse(script.textContent || "{}");
          const entity = json.mainEntity || json;
          const stats = asArray(entity.interactionStatistic);
          const pickCount = (typePattern: RegExp, namePattern: RegExp) => {
            const stat = stats.find((item: any) => {
              const type = String(item?.interactionType || "");
              const name = String(item?.name || "");
              return typePattern.test(type) || namePattern.test(name);
            });
            const count = Number(stat?.userInteractionCount);
            return Number.isFinite(count) ? String(count) : "";
          };
          const followersText = pickCount(/FollowAction/i, /^Follows?$/i);
          const followingText = pickCount(/SubscribeAction/i, /^(Friends?|Following)$/i);
          if (followersText || followingText) {
            return {
              displayName: entity.name || "",
              profileUrl: entity.url || "",
              followersText,
              followingText,
            };
          }
        } catch {
          // 忽略异常 JSON-LD，回退到页面文本
        }
      }
      return null;
    }
    function pickNumberWithLabel(rootText: string, labelPattern: RegExp) {
      const label = labelPattern.source;
      const before = new RegExp(`([\\d.,]+\\s*[KMBkmb万千亿]?)\\s*(?:${label})`, "i").exec(rootText);
      if (before) return before[1].trim();
      const after = new RegExp(`(?:${label})\\s*([\\d.,]+\\s*[KMBkmb万千亿]?)`, "i").exec(rootText);
      if (after) return after[1].trim();
      return "";
    }
    const header = document.querySelector('[data-testid="UserName"]')?.closest("div")
      || document.querySelector("main h1")?.closest("div")
      || document.querySelector("main");
    const mainText = text(document.querySelector("main"));
    const title = text(document.querySelector('[data-testid="UserName"]'))
      || text(document.querySelector("main h1"))
      || text(document.querySelector("main h2"))
      || fallbackAccount;
    const followersLinkText = text(
      document.querySelector('main a[href$="/verified_followers"], main a[href$="/followers"]'),
    );
    const followingLinkText = text(document.querySelector('main a[href$="/following"]'));
    const schema = parseProfileSchema();
    return {
      account: fallbackAccount,
      displayName: schema?.displayName || title.split("@")[0].trim() || fallbackAccount,
      profileUrl: schema?.profileUrl || location.href,
      followersText: schema?.followersText
        || pickNumberWithLabel(followersLinkText, /Followers|粉丝|关注者/)
        || pickNumberWithLabel(mainText, /Followers|粉丝|关注者/),
      followingText: schema?.followingText
        || pickNumberWithLabel(followingLinkText, /Following|正在关注|关注/)
        || pickNumberWithLabel(mainText, /Following|正在关注|关注/),
      pageTitle: document.title,
      rawHeaderText: text(header).slice(0, 1200).replace(/[\uD800-\uDBFF]$/, "") || mainText.slice(0, 1200).replace(/[\uD800-\uDBFF]$/, ""),
    };
  }, source.account);
}

/**
 * 先挂监听再导航，自动识别当前账号页面处于哪种 X 前端模式：
 *   1) legacy：旧版 SPA，页面加载时直接发出 /i/api/graphql/.../UserTweets
 *   2) relay：新版 React Streaming SSR + Relay，首屏内嵌在 HTML 中，接口走 api.x.com/graphql/...
 */
async function detectAndInitTimelineSession(
  page: any,
  timeoutMs: number,
  navigate: () => Promise<void>,
): Promise<TimelineSession> {
  let legacyTemplate: TimelineTemplate | null = null;
  let relaySsr: RelaySsrTimeline | null = null;
  let relayAuthHeaders: Record<string, string> | null = null;
  let relayLiveTemplate: TimelineTemplate | null = null;
  let relayLiveInstructions: any[] | null = null;
  let failure: Error | null = null;

  const handler = async (response: any) => {
    if (legacyTemplate || relayLiveTemplate || failure) return;
    const url = response.url();

    // 1. 旧版 SPA：/i/api/graphql/
    if (isLegacyGraphqlUrl(url)) {
      let body: any;
      try {
        body = await response.json();
      } catch {
        return;
      }
      if (!extractLegacyInstructions(body)) return;
      const headers = extractForwardedHeaders(await response.request().allHeaders());
      if (!hasRequiredAuthHeaders(headers)) {
        failure = new Error(`旧版时间线接口请求头不完整（缺少 authorization 或 x-csrf-token）：${Object.keys(headers).join(", ")}`);
        return;
      }
      legacyTemplate = { url, headers };
      return;
    }

    // 2. 新版 Relay：主文档 HTML 流式 SSR 内嵌了第 1 页时间线与 queryHash/variables
    const req = response.request();
    if (!relaySsr && req.resourceType() === "document" && response.status() === 200) {
      const contentType = String(response.headers()?.["content-type"] || "").toLowerCase();
      if (contentType.includes("text/html")) {
        try {
          const html = await response.text();
          const parsed = extractRelaySsrTimeline(html);
          if (parsed) relaySsr = parsed;
        } catch {
          // 忽略主文档读取异常，后续仍有 live/scroll 兜底
        }
      }
      return;
    }

    // 3. 新版 Relay：api.x.com/graphql/（任意请求都携带可用于翻页的授权头；若是时间线请求则直接捕获）
    if (isRelayGraphqlUrl(url)) {
      if (req.method() === "OPTIONS") return;
      const headers = extractForwardedHeaders(await req.allHeaders());
      if (
        hasRequiredAuthHeaders(headers)
        && (!relayAuthHeaders || (!relayAuthHeaders["x-client-transaction-id"] && headers["x-client-transaction-id"]))
      ) {
        relayAuthHeaders = headers;
      }
      let body: any;
      try {
        body = await response.json();
      } catch {
        return;
      }
      const instructions = extractRelayInstructions(body);
      if (!instructions) return;
      if (!hasRequiredAuthHeaders(headers)) {
        failure = new Error(`新版时间线接口请求头不完整（缺少 authorization 或 x-csrf-token）：${Object.keys(headers).join(", ")}`);
        return;
      }
      relayLiveTemplate = { url, headers };
      relayLiveInstructions = instructions;
    }
  };

  let navigatedAt = 0;
  let relayDomDetected = false;
  const ssrHeaderGraceMs = Math.min(5000, timeoutMs);
  const domFallbackAfterMs = Math.min(6000, Math.floor(timeoutMs / 2));

  page.on("response", handler);
  try {
    await navigate();
    navigatedAt = Date.now();
    const deadline = navigatedAt + timeoutMs;

    while (!failure && Date.now() < deadline) {
      if (legacyTemplate) {
        return createLegacySession(page, legacyTemplate);
      }
      if (relayLiveTemplate && relayLiveInstructions) {
        return createRelaySession({
          page,
          initialInstructions: relayLiveInstructions,
          template: relayLiveTemplate,
          waitTimeoutMs: timeoutMs,
        });
      }
      if (relaySsr && relayAuthHeaders) {
        const template: TimelineTemplate | null = relaySsr.queryHash && relaySsr.variables
          ? {
              url: buildRelayTimelineUrl(relaySsr.queryHash, relaySsr.variables, relaySsr.operationName),
              headers: relayAuthHeaders,
            }
          : null;
        return createRelaySession({
          page,
          initialInstructions: relaySsr.instructions,
          template,
          operationName: relaySsr.operationName,
          waitTimeoutMs: timeoutMs,
        });
      }

      // 若已从 SSR 拿到首屏，但等了一会儿仍没出现其它 api.x.com/graphql 请求头，
      // 也直接进入 relay 模式（第 1 页已有数据，仅在真需要翻第 2 页时才滚动捕获模板）。
      if (relaySsr && Date.now() - navigatedAt >= ssrHeaderGraceMs) {
        return createRelaySession({
          page,
          initialInstructions: relaySsr.instructions,
          template: null,
          operationName: relaySsr.operationName,
          waitTimeoutMs: timeoutMs,
        });
      }

      // 没拿到 SSR 也还没等到 legacy 请求时，检测 DOM 是否已命中新版 Relay（window.__INITIAL_DATA__）
      if (!relayDomDetected && Date.now() - navigatedAt >= domFallbackAfterMs) {
        relayDomDetected = await page.evaluate(() => Boolean((window as any).__INITIAL_DATA__)).catch(() => false);
        if (relayDomDetected) {
          break;
        }
      }

      await page.waitForTimeout(300);
    }
  } finally {
    page.off("response", handler);
  }

  if (failure) throw failure;

  // DOM 明确是新版 Relay 但主文档未捕获到 SSR（例如缓存响应或客户端跳转）：
  // 先尝试拉取一次当前主页 HTML 提 SSR 首屏，拿不到再滚动捕获实时翻页接口。
  if (relayDomDetected) {
    const html = await page.evaluate(async () => {
      try {
        const res = await fetch(location.href, { credentials: "include" });
        return res.ok ? await res.text() : "";
      } catch {
        return "";
      }
    }).catch(() => "");
    const fetchedSsr = html ? extractRelaySsrTimeline(html) : null;
    if (fetchedSsr) {
      const template: TimelineTemplate | null = fetchedSsr.queryHash && fetchedSsr.variables && relayAuthHeaders
        ? {
            url: buildRelayTimelineUrl(fetchedSsr.queryHash, fetchedSsr.variables, fetchedSsr.operationName),
            headers: relayAuthHeaders,
          }
        : null;
      return createRelaySession({
        page,
        initialInstructions: fetchedSsr.instructions,
        template,
        operationName: fetchedSsr.operationName,
        waitTimeoutMs: timeoutMs,
      });
    }

    const remaining = Math.max(10000, timeoutMs - (Date.now() - navigatedAt));
    const captured = await captureRelayTemplateByScroll(page, remaining);
    return createRelaySession({
      page,
      initialInstructions: null,
      template: captured.template,
      waitTimeoutMs: timeoutMs,
    });
  }

  throw new Error(`等待 X 个人主页时间线接口响应超时（${timeoutMs}ms）：${page.url()}`);
}

async function scrapeAccountTimeline({
  page,
  account,
  args,
  session,
}: {
  page: any;
  account: string;
  args: XArgs;
  session: TimelineSession;
}) {
  const rows = [];
  const seen = new Set<string>();
  let cursor: string | null = null;
  let pages = 0;

  while (true) {
    pages += 1;
    const { tweets, bottomCursor, cursors } = pages === 1 && session.initialPage
      ? session.initialPage
      : await session.fetchPage(cursor);
    if (!tweets.length && !bottomCursor) {
      console.log(`账号 ${account} 第 ${pages} 页没有帖子且没有下一页 cursor，停止。`);
      break;
    }

    let pageNewest = -Infinity;
    let addedThisPage = 0;
    for (const tweet of tweets) {
      if (!Number.isFinite(tweet.ts)) continue;
      // 置顶帖会被 X 在每一页重复下发，且发布时间可能很早，不能参与「是否已翻到周期起点」的判断。
      if (!tweet.isPinned && tweet.ts > pageNewest) pageNewest = tweet.ts;
      if (seen.has(tweet.id)) continue;
      seen.add(tweet.id);
      addedThisPage += 1;

      if (args.sinceTime != null && tweet.ts < args.sinceTime) {
        console.log(`跳过 早于周期 ${tweet.createdAt} https://x.com/${tweet.screenName}/status/${tweet.id}`);
        continue;
      }
      if (args.untilTime != null && tweet.ts >= args.untilTime) {
        console.log(`跳过 晚于周期 ${tweet.createdAt} https://x.com/${tweet.screenName}/status/${tweet.id}`);
        continue;
      }
      const row = toContentRow(tweet, account, rows.length);
      rows.push(row);
      console.log(`保留 ${row.type} ${row.url} 发布时间=${row.publishTime} 点赞=${row.likeText} 阅读=${row.readText} 评论=${row.commentText} 收藏=${row.collectText} 转帖=${row.shareText}`);
      if (args.limit && rows.length >= args.limit) {
        console.log(`已达到 --limit ${args.limit}，停止翻页。`);
        return { rows, pages };
      }
    }

    console.log(`账号 ${account} 第 ${pages} 页：本页 ${tweets.length} 条，新增 ${addedThisPage} 条，累计保留 ${rows.length} 条，cursor=${cursors.join("/") || "无"}`);
    if (args.sinceTime != null && pageNewest !== -Infinity && pageNewest < args.sinceTime) {
      break;
    }
    if (!bottomCursor || bottomCursor === cursor) {
      break;
    }
    cursor = bottomCursor;
    await page.waitForTimeout(700);
  }

  return { rows, pages };
}

export function createXScraper(): PlatformScraper {
  return {
    code: "x",
    name: "X",
    async scrapeAccount(ctx: AccountContext): Promise<AccountScrapeResult> {
      const source = ctx.account;
      const args: XArgs = {
        sinceTime: ctx.sinceTsMs,
        untilTime: ctx.untilTsMs,
        limit: ctx.limit,
        waitTimeoutMs: 45000,
        requireLogin: true,
      };

      console.log(`正在抓取账号：${source.account} ${source.link}`);
      try {
        const session = await detectAndInitTimelineSession(ctx.page, args.waitTimeoutMs, async () => {
          await ctx.page.goto(source.link, { waitUntil: "domcontentloaded", timeout: 90000 });
          if (args.requireLogin) await assertLoggedIn(ctx.page);
        });
        console.log(`已识别 X 模式=${session.mode}，时间线接口=${session.operationName}${session.initialPage ? "（首屏来自 SSR）" : ""}`);

        const profile = await collectProfile(ctx.page, source);
        const accountRow = { ...profile, error: "" };
        const stats = await scrapeAccountTimeline({
          page: ctx.page,
          account: source.account,
          args,
          session,
        });
        console.log(`账号 ${source.account} 检测完成：翻页 ${stats.pages} 页，周期内保留 ${stats.rows.length} 条。`);
        return { accountRow, contentRows: stats.rows };
      } catch (error: any) {
        const message = error?.message || String(error);
        if (isFatalAccountError(error)) {
          throw new FatalPlatformError(`X 抓取已停止：${message}`);
        }
        throw error;
      }
    },
  };
}
