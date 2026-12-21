import assert from "node:assert/strict";
import { test } from "node:test";
import { FatalPlatformError } from "../../src/platforms/errors.ts";
import {
  createLinkedInApiClient,
  extractActivityIdFromApiPost,
  normalizeLinkedInApiPost,
  normalizeLinkedInProfile,
} from "../../src/platforms/linkedin/api.ts";
import { createLinkedInScraper } from "../../src/platforms/linkedin/scraper.ts";

function activityIdForIso(iso: string): string {
  const ms = BigInt(Date.parse(iso));
  return ((ms << 22n) | 12345n).toString();
}

function makeMockFetch(
  handler: (url: URL, init?: RequestInit) => { status: number; body: unknown },
): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof URL ? input : new URL(typeof input === "string" ? input : input.url);
    const result = handler(url, init);
    return new Response(JSON.stringify(result.body), {
      status: result.status,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
}

test("normalizeLinkedInApiPost：ugc/转发帖从 url 提取 activityId，且优先用 Snowflake 精确时间", () => {
  const actId = activityIdForIso("2026-12-04T23:59:08.000Z");
  const ugcId = activityIdForIso("2026-12-04T23:59:07.000Z");

  const post = normalizeLinkedInApiPost({
    id: ugcId,
    post_type: "ugc",
    text: "  BYD launches new EV  ",
    url: `https://www.linkedin.com/feed/update/urn:li:activity:${actId}`,
    // TikHub 的 created_at 来自相对时间反推，故意偏移 3 天验证不会被采用
    created_at: "2026-12-07T11:50:47.421Z",
    activity: {
      num_likes: 461,
      num_comments: 0,
      num_shares: 11,
    },
  });

  assert.ok(post);
  assert.equal(post.activityId, actId);
  assert.equal(post.url, `https://www.linkedin.com/feed/update/urn:li:activity:${actId}/`);
  assert.equal(post.publishIso, "2026-12-04T23:59:08.000Z");
  assert.equal(post.likeCount, 461);
  assert.equal(post.commentCount, 0);
  assert.equal(post.repostCount, 11);
  assert.equal(post.excerpt, "BYD launches new EV");
});

test("extractActivityIdFromApiPost 支持 /posts/...-activity-<id>-xxxx 与 reaction_counts 兜底求和", () => {
  const actId = activityIdForIso("2026-12-10T08:00:00.000Z");
  const post = normalizeLinkedInApiPost({
    id: "non-numeric",
    url: `https://www.linkedin.com/posts/byd_ev-activity-${actId}-lmas`,
    text: "",
    content: { article: { title: "Fallback Article Title" } },
    activity: {
      reaction_counts: [
        { type: "LIKE", count: 10 },
        { type: "PRAISE", count: 5 },
      ],
      num_comments: 2,
      num_shares: 0,
    },
  });

  assert.equal(extractActivityIdFromApiPost({ url: `https://www.linkedin.com/posts/byd_ev-activity-${actId}-lmas` }), actId);
  assert.ok(post);
  assert.equal(post.likeCount, 15);
  assert.equal(post.commentCount, 2);
  assert.equal(post.repostCount, 0);
  assert.equal(post.excerpt, "Fallback Article Title");
});

test("normalizeLinkedInProfile 保留 0 关注者与 company_id", () => {
  const row = normalizeLinkedInProfile(
    {
      id: "new-co",
      name: "New Co",
      company_id: "123456",
      followers: 0,
      url: "https://www.linkedin.com/company/new-co",
    },
    { account: "new-co", link: "https://www.linkedin.com/company/new-co/posts/?feedView=all" },
    "https://www.linkedin.com/company/new-co/",
    { requestId: "req-1", pages: 1, fetched: 0, accountKind: "company" },
  );

  assert.equal(row.displayName, "New Co");
  assert.equal(row.followersText, "0");
  assert.equal(row.tikhubFollowerCount, 0);
  assert.equal(row.externalAccountId, "123456");
  assert.equal(row.profileDataSource, "tikhub-linkedin-web-v2");
});

test("TikHub 公司抓取：多页翻页、置顶旧帖不误停、400/request_timeout 自动重试、窗口边界停止", async () => {
  const pPinnedOld = activityIdForIso("2025-01-15T10:00:00.000Z");
  const p1 = activityIdForIso("2026-12-18T10:00:00.000Z");
  const p2 = activityIdForIso("2026-12-12T10:00:00.000Z");
  const p3 = activityIdForIso("2026-12-03T10:00:00.000Z");
  const p4Old = activityIdForIso("2026-11-28T10:00:00.000Z");
  const p5Old = activityIdForIso("2026-11-20T10:00:00.000Z");

  let profileCalls = 0;
  let page2Calls = 0;
  const requestedStarts: string[] = [];

  const fetchImpl = makeMockFetch((reqUrl, init) => {
    const auth = (init?.headers as Record<string, string>)?.Authorization;
    assert.equal(auth, "Bearer test-key");

    if (reqUrl.pathname === "/api/v1/linkedin/web_v2/get_company_profile") {
      assert.equal(reqUrl.searchParams.get("url"), "https://www.linkedin.com/company/byd/");
      profileCalls += 1;
      if (profileCalls === 1) {
        return {
          status: 200,
          body: { code: 200, data: { error: "Request timed out.", error_code: "request_timeout" } },
        };
      }
      return {
        status: 200,
        body: {
          code: 200,
          request_id: "req-prof",
          data: {
            id: "byd",
            name: "BYD",
            company_id: "98923",
            followers: 844649,
            url: "https://www.linkedin.com/company/byd",
          },
        },
      };
    }

    if (reqUrl.pathname === "/api/v1/linkedin/web_v2/get_company_posts") {
      assert.equal(reqUrl.searchParams.get("url"), "https://www.linkedin.com/company/byd/");
      assert.equal(reqUrl.searchParams.get("sort_by"), "recent");
      const start = reqUrl.searchParams.get("start") || "0";
      requestedStarts.push(start);

      if (start === "0") {
        return {
          status: 200,
          body: {
            code: 200,
            data: {
              data: [
                { id: pPinnedOld, text: "Pinned old post", url: `https://www.linkedin.com/feed/update/urn:li:activity:${pPinnedOld}`, activity: { num_likes: 99, num_comments: 1, num_shares: 1 } },
                { id: p1, text: "Post 1", url: `https://www.linkedin.com/feed/update/urn:li:activity:${p1}`, activity: { num_likes: 245, num_comments: 10, num_shares: 16 } },
                { id: p2, text: "Post 2", url: `https://www.linkedin.com/feed/update/urn:li:activity:${p2}`, activity: { num_likes: 463, num_comments: 19, num_shares: 25 } },
              ],
              paging: { count: 10, start: 0, pagination_token: null, has_more: true },
            },
          },
        };
      }

      if (start === "10") {
        page2Calls += 1;
        if (page2Calls === 1) {
          return {
            status: 400,
            body: { detail: { code: 400, message: "Request failed. Please retry." } },
          };
        }
        return {
          status: 200,
          body: {
            code: 200,
            data: {
              data: [
                { id: p2, text: "Duplicate Post 2", url: `https://www.linkedin.com/feed/update/urn:li:activity:${p2}`, activity: { num_likes: 463, num_comments: 19, num_shares: 25 } },
                { id: p3, text: "Post 3", url: `https://www.linkedin.com/feed/update/urn:li:activity:${p3}`, activity: { num_likes: 100, num_comments: 5, num_shares: 3 } },
                { id: p4Old, text: "Old 4", url: `https://www.linkedin.com/feed/update/urn:li:activity:${p4Old}`, activity: { num_likes: 10, num_comments: 0, num_shares: 0 } },
                { id: p5Old, text: "Old 5", url: `https://www.linkedin.com/feed/update/urn:li:activity:${p5Old}`, activity: { num_likes: 8, num_comments: 0, num_shares: 0 } },
              ],
              paging: { count: 10, start: 10, pagination_token: null, has_more: true },
            },
          },
        };
      }

      assert.fail(`不应请求超出窗口起点的页：start=${start}`);
    }

    return { status: 404, body: { detail: "unexpected route" } };
  });

  const apiClient = await createLinkedInApiClient({
    apiKey: "test-key",
    baseUrl: "https://api.tikhub.io",
    minIntervalMs: 0,
    maxAttempts: 4,
    retryDelaysMs: [0, 0, 0],
    fetchImpl,
  });
  const scraper = createLinkedInScraper({ source: "api", apiClient });
  assert.equal(scraper.requiresBrowser, false);

  await scraper.prepare!({} as any);
  const result = await scraper.scrapeAccount({
    account: {
      account: "byd",
      link: "https://cn.linkedin.com/company/byd/posts/?feedView=all",
    },
    sinceTsMs: Date.parse("2026-12-01T00:00:00.000Z"),
    untilTsMs: Date.parse("2026-12-21T23:59:59.999Z"),
    limit: 0,
  } as any);

  assert.equal(profileCalls, 2);
  assert.equal(page2Calls, 2);
  assert.deepEqual(requestedStarts, ["0", "10", "10"]);
  assert.equal(result.accountRow.displayName, "BYD");
  assert.equal(result.accountRow.followersText, "844649");
  assert.equal(result.accountRow.externalAccountId, "98923");
  assert.equal(result.accountRow.tikhubPages, 2);
  assert.equal(result.contentRows.length, 3);
  assert.deepEqual(
    result.contentRows.map((row) => row.activityId),
    [p1, p2, p3],
  );
  assert.equal(result.contentRows[0].likeText, "245");
  assert.equal(result.contentRows[0].commentText, "10");
  assert.equal(result.contentRows[0].shareText, "16");
});

test("TikHub 空动态公司：返回 0 条内容但保留粉丝数，不报错", async () => {
  const fetchImpl = makeMockFetch((reqUrl) => {
    if (reqUrl.pathname === "/api/v1/linkedin/web_v2/get_company_profile") {
      return {
        status: 200,
        body: { code: 200, data: { id: "chery-europe-gmbh", name: "Chery Europe", company_id: "777", followers: 12345 } },
      };
    }
    return {
      status: 200,
      body: { code: 200, data: { data: [], paging: { count: 0, start: 0, pagination_token: null, has_more: false } } },
    };
  });

  const apiClient = await createLinkedInApiClient({ apiKey: "test-key", minIntervalMs: 0, retryDelaysMs: [0], fetchImpl });
  const scraper = createLinkedInScraper({ source: "api", apiClient });
  await scraper.prepare!({} as any);
  const result = await scraper.scrapeAccount({
    account: { account: "chery-europe-gmbh", link: "https://www.linkedin.com/company/chery-europe-gmbh/" },
    sinceTsMs: Date.parse("2026-12-01T00:00:00.000Z"),
    untilTsMs: Date.parse("2026-12-21T23:59:59.999Z"),
    limit: 0,
  } as any);

  assert.equal(result.contentRows.length, 0);
  assert.equal(result.accountRow.displayName, "Chery Europe");
  assert.equal(result.accountRow.followersText, "12345");
});

test("TikHub dead_page 立即失败不重试，也不调用帖子接口", async () => {
  let profileCalls = 0;
  let postsCalls = 0;

  const fetchImpl = makeMockFetch((reqUrl) => {
    if (reqUrl.pathname === "/api/v1/linkedin/web_v2/get_company_profile") {
      profileCalls += 1;
      return {
        status: 200,
        body: { code: 200, data: { error: "HTTP 404 - dead page", error_code: "dead_page" } },
      };
    }
    postsCalls += 1;
    return { status: 200, body: { code: 200, data: { data: [], paging: { count: 0, start: 0, has_more: false } } } };
  });

  const apiClient = await createLinkedInApiClient({ apiKey: "test-key", minIntervalMs: 0, maxAttempts: 3, retryDelaysMs: [0], fetchImpl });
  const scraper = createLinkedInScraper({ source: "api", apiClient });
  await scraper.prepare!({} as any);

  await assert.rejects(
    () => scraper.scrapeAccount({
      account: { account: "ghost-co", link: "https://www.linkedin.com/company/ghost-co/" },
      sinceTsMs: Date.parse("2026-12-01T00:00:00.000Z"),
      untilTsMs: Date.parse("2026-12-21T23:59:59.999Z"),
      limit: 0,
    } as any),
    /dead_page|不存在/,
  );
  assert.equal(profileCalls, 1);
  assert.equal(postsCalls, 0);
});

test("TikHub 401 鉴权失败抛出 FatalPlatformError 终止平台", async () => {
  const fetchImpl = makeMockFetch(() => ({
    status: 401,
    body: { detail: { code: 401, message: "Invalid API key" } },
  }));

  const apiClient = await createLinkedInApiClient({ apiKey: "bad-key", minIntervalMs: 0, maxAttempts: 3, retryDelaysMs: [0], fetchImpl });
  const scraper = createLinkedInScraper({ source: "api", apiClient });
  await scraper.prepare!({} as any);

  await assert.rejects(
    () => scraper.scrapeAccount({
      account: { account: "byd", link: "https://www.linkedin.com/company/byd/" },
      sinceTsMs: Date.parse("2026-12-01T00:00:00.000Z"),
      untilTsMs: Date.parse("2026-12-21T23:59:59.999Z"),
      limit: 0,
    } as any),
    (err: unknown) => err instanceof FatalPlatformError && /鉴权失败/.test(err.message),
  );
});

test("TikHub 个人主页（/in/）：走 get_user_profile + 单次 get_user_posts 不翻页", async () => {
  const p1 = activityIdForIso("2026-12-15T12:00:00.000Z");
  let userPostsCalls = 0;

  const fetchImpl = makeMockFetch((reqUrl) => {
    if (reqUrl.pathname === "/api/v1/linkedin/web_v2/get_user_profile") {
      assert.equal(reqUrl.searchParams.get("url"), "https://www.linkedin.com/in/williamhgates/");
      return {
        status: 200,
        body: { code: 200, data: { id: "williamhgates", name: "Bill Gates", followers: 40951697, linkedin_num_id: "999" } },
      };
    }
    userPostsCalls += 1;
    assert.equal(reqUrl.searchParams.get("type"), "posts");
    return {
      status: 200,
      body: {
        code: 200,
        data: {
          data: [
            { id: p1, text: "Hello", url: `https://www.linkedin.com/feed/update/urn:li:activity:${p1}`, activity: { num_likes: 500, num_comments: 20, num_shares: 10 } },
          ],
          paging: { count: 1, start: 0, pagination_token: "ignored", has_more: true },
        },
      },
    };
  });

  const apiClient = await createLinkedInApiClient({ apiKey: "test-key", minIntervalMs: 0, retryDelaysMs: [0], fetchImpl });
  const scraper = createLinkedInScraper({ source: "api", apiClient });
  await scraper.prepare!({} as any);

  const result = await scraper.scrapeAccount({
    account: { account: "williamhgates", link: "https://www.linkedin.com/in/williamhgates/recent-activity/all/" },
    sinceTsMs: Date.parse("2026-12-01T00:00:00.000Z"),
    untilTsMs: Date.parse("2026-12-21T23:59:59.999Z"),
    limit: 0,
  } as any);

  assert.equal(userPostsCalls, 1);
  assert.equal(result.accountRow.displayName, "Bill Gates");
  assert.equal(result.accountRow.followersText, "40951697");
  assert.equal(result.contentRows.length, 1);
  assert.equal(result.contentRows[0].activityId, p1);
});
