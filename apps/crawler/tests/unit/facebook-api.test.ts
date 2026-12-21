import assert from "node:assert/strict";
import { test } from "node:test";
import { FatalPlatformError } from "../../src/platforms/errors.ts";
import {
  createFacebookApiClient,
  normalizeFacebookApiPost,
  normalizeFacebookApiProfile,
  resolveFacebookDataSource,
  resolveFacebookPageQuery,
} from "../../src/platforms/facebook/api.ts";
import { createFacebookScraper } from "../../src/platforms/facebook/scraper.ts";

function makeMockFetch(
  handler: (url: URL, init?: RequestInit) => { status: number; body: unknown; headers?: Record<string, string> },
): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof URL ? input : new URL(typeof input === "string" ? input : input.url);
    const result = handler(url, init);
    return new Response(JSON.stringify(result.body), {
      status: result.status,
      headers: { "content-type": "application/json", ...(result.headers || {}) },
    });
  }) as typeof fetch;
}

test("resolveFacebookDataSource：按 FACEBOOK_SOURCE 与 DATAXAPI_API_KEY 切换数据源", () => {
  assert.equal(resolveFacebookDataSource({ envSource: "", envApiKey: "" }), "browser");
  assert.equal(resolveFacebookDataSource({ envSource: "", envApiKey: "dx_test" }), "api");
  assert.equal(resolveFacebookDataSource({ envSource: "browser", envApiKey: "dx_test" }), "browser");
  assert.equal(resolveFacebookDataSource({ envSource: "api", envApiKey: "" }), "api");
  assert.equal(resolveFacebookDataSource({ envSource: "API", envApiKey: "" }), "api");
  assert.equal(resolveFacebookDataSource({ source: "browser", envSource: "api", envApiKey: "dx_test" }), "browser");
  assert.throws(
    () => resolveFacebookDataSource({ envSource: "invalid", envApiKey: "" }),
    /无效的 FACEBOOK_SOURCE/,
  );
});

test("resolveFacebookPageQuery：支持 username、profile.php?id、/people/<name>/<id> 与 /p/<slug>", () => {
  assert.deepEqual(
    resolveFacebookPageQuery({ account: "CHANGAN", link: "https://www.facebook.com/changanautomobile" }),
    { param: "username", value: "changanautomobile" },
  );
  assert.deepEqual(
    resolveFacebookPageQuery({ account: "CHANGAN", link: "https://m.facebook.com/changanautomobile/posts?ref=1" }),
    { param: "username", value: "changanautomobile" },
  );
  assert.deepEqual(
    resolveFacebookPageQuery({ account: "100072507753162", link: "https://www.facebook.com/profile.php?id=100072507753162&mibextid=abc" }),
    { param: "id", value: "100072507753162" },
  );
  assert.deepEqual(
    resolveFacebookPageQuery({ account: "Changan UZ", link: "https://www.facebook.com/people/Changan-Uzbekistan/61561976270288" }),
    { param: "id", value: "61561976270288" },
  );
  assert.deepEqual(
    resolveFacebookPageQuery({ account: "Dealer", link: "https://www.facebook.com/p/Changan-Dealer-100064312345678/" }),
    { param: "id", value: "100064312345678" },
  );
  assert.deepEqual(
    resolveFacebookPageQuery({ account: "Dealer", link: "https://www.facebook.com/p/Changan-Dealer" }),
    { param: "url", value: "https://www.facebook.com/p/Changan-Dealer" },
  );
});

test("normalizeFacebookApiProfile 保留 0 粉丝数与 ext 扩展字段", () => {
  const row = normalizeFacebookApiProfile(
    {
      id: "100093602495705",
      username: "changanautomobile",
      name: "CHANGAN",
      url: "https://www.facebook.com/changanautomobile",
      metrics: { followers: 0 },
      ext: { likes: 0, talking_about: 12, category: "Automotive Manufacturer", ad_library_id: "117514984697913" },
    },
    { account: "changanautomobile", link: "https://www.facebook.com/changanautomobile" },
    { requestId: "req-1", fetchedAt: "2026-12-21T17:25:58.148Z", pages: 1, fetched: 3, detailFetched: 2, detailFailed: 0 },
  );

  assert.equal(row.displayName, "CHANGAN");
  assert.equal(row.followersText, "0");
  assert.equal(row.followingText, "");
  assert.equal(row.externalAccountId, "100093602495705");
  assert.equal(row.dataxLikes, 0);
  assert.equal(row.dataxAdLibraryId, "117514984697913");
  assert.equal(row.profileDataSource, "dataxapi-facebook");
});

test("normalizeFacebookApiPost 合并详情的分享/播放数，并保留列表识别的视频类型", () => {
  const row = normalizeFacebookApiPost(
    {
      id: "1071374942659246",
      url: "https://www.facebook.com/changanautomobile/posts/pfbid02MYHEv",
      type: "video",
      text: "Short caption",
      published_at: "2026-12-21T10:56:08.000Z",
      author: { id: "100093602495705", name: "CHANGAN" },
      metrics: { likes: 6, comments: 0 },
    },
    "changanautomobile",
    {
      detailItem: {
        id: "1071374942659246",
        url: "https://www.facebook.com/changanautomobile/posts/pfbid02MYHEv",
        type: "image",
        text: "Short caption with full detail text",
        published_at: "2026-12-21T10:56:08.000Z",
        author: { id: "100093602495705", name: "CHANGAN", username: "changanautomobile" },
        metrics: { likes: 7, comments: 1, shares: 5, views: 0 },
      },
      detailRequestId: "req-detail-1",
    },
  );

  assert.ok(row);
  assert.equal(row.postId, "1071374942659246");
  assert.equal(row.type, "视频");
  assert.equal(row.likeText, "7");
  assert.equal(row.commentText, "1");
  assert.equal(row.shareText, "5");
  assert.equal(row.playText, "0");
  assert.equal(row.excerpt, "Short caption with full detail text");
  assert.equal(row.ownerHandle, "changanautomobile");
});

test("DataXAPI 全链路：主页资料 -> 数字ID分页列表 -> 仅对窗口内帖子查详情 -> 重试与幂等键", async () => {
  const detailCalledUrls: string[] = [];
  const postsListQueries: string[] = [];
  const page2IdempotencyKeys: string[] = [];
  const detail2IdempotencyKeys: string[] = [];
  let page2Attempts = 0;
  let detail2Attempts = 0;

  const fetchImpl = makeMockFetch((reqUrl, init) => {
    const headers = (init?.headers || {}) as Record<string, string>;
    assert.equal(headers.Authorization, "Bearer dx_test_key");
    assert.equal(headers["X-Max-Price"], "0.005");
    assert.ok(headers["Idempotency-Key"]);

    if (reqUrl.pathname === "/v1/facebook/pages/get") {
      assert.equal(reqUrl.searchParams.get("username"), "changanautomobile");
      assert.equal(reqUrl.searchParams.get("view"), "full");
      return {
        status: 200,
        body: {
          code: "ok",
          request_id: "req-profile",
          data: {
            item: {
              id: "100093602495705",
              username: "changanautomobile",
              name: "CHANGAN",
              url: "https://www.facebook.com/changanautomobile",
              metrics: { followers: 473081 },
              ext: { likes: 473081 },
            },
          },
          meta: { fetched_at: "2026-12-21T17:25:58.000Z", billing: { amount: "0.002", currency: "USD", balance_after: "0.058" } },
        },
      };
    }

    if (reqUrl.pathname === "/v1/facebook/pages/posts/list") {
      // 主页资料返回数字 ID 后，列表应优先按 id 参数请求
      assert.equal(reqUrl.searchParams.get("id"), "100093602495705");
      assert.equal(reqUrl.searchParams.get("username"), null);
      const cursor = reqUrl.searchParams.get("cursor") || "";
      postsListQueries.push(cursor);

      if (!cursor) {
        return {
          status: 200,
          body: {
            code: "ok",
            request_id: "req-list-1",
            data: {
              items: [
                {
                  id: "post-after",
                  url: "https://www.facebook.com/changanautomobile/posts/pfbidAfter",
                  type: "image",
                  text: "Too new",
                  published_at: "2026-12-25T10:00:00.000Z",
                  metrics: { likes: 1, comments: 0 },
                },
                {
                  id: "post-in-1",
                  url: "https://www.facebook.com/changanautomobile/posts/pfbidIn1",
                  type: "video",
                  text: "Inside 1",
                  published_at: "2026-12-21T10:00:00.000Z",
                  metrics: { likes: 10, comments: 2 },
                },
                {
                  id: "post-in-2",
                  url: "https://www.facebook.com/changanautomobile/posts/pfbidIn2",
                  type: "image",
                  text: "Inside 2",
                  published_at: "2026-12-19T08:00:00.000Z",
                  metrics: { likes: 20, comments: 3 },
                },
              ],
            },
            page: { next_cursor: "cur-2", cursor_expires_at: "2026-12-21T19:00:00.000Z", has_more: true, returned: 3 },
            meta: { fetched_at: "2026-12-21T17:26:00.000Z" },
          },
        };
      }

      if (cursor === "cur-2") {
        page2Attempts += 1;
        page2IdempotencyKeys.push(headers["Idempotency-Key"]);
        if (page2Attempts === 1) {
          // 502 upstream_failed (retry=yes): 失败不扣费，重试应更换新 Idempotency-Key
          return {
            status: 502,
            body: { code: "upstream_failed", message_zh: "上游失败", retry: "yes", retry_after_seconds: 0, charged: false },
          };
        }
        return {
          status: 200,
          body: {
            code: "ok",
            request_id: "req-list-2",
            data: {
              items: [
                {
                  id: "post-old-1",
                  url: "https://www.facebook.com/changanautomobile/posts/pfbidOld1",
                  type: "text",
                  text: "Old 1",
                  published_at: "2026-12-10T10:00:00.000Z",
                  metrics: { likes: 1, comments: 0 },
                },
                {
                  id: "post-old-2",
                  url: "https://www.facebook.com/changanautomobile/posts/pfbidOld2",
                  type: "text",
                  text: "Old 2",
                  published_at: "2026-12-09T10:00:00.000Z",
                  metrics: { likes: 1, comments: 0 },
                },
                {
                  id: "post-old-3",
                  url: "https://www.facebook.com/changanautomobile/posts/pfbidOld3",
                  type: "text",
                  text: "Old 3",
                  published_at: "2026-12-08T10:00:00.000Z",
                  metrics: { likes: 1, comments: 0 },
                },
              ],
            },
            page: { next_cursor: "cur-3", cursor_expires_at: "2026-12-21T19:00:00.000Z", has_more: true, returned: 3 },
            meta: { fetched_at: "2026-12-21T17:26:05.000Z" },
          },
        };
      }

      assert.fail(`不应继续翻到第 3 页：cursor=${cursor}`);
    }

    if (reqUrl.pathname === "/v1/facebook/posts/get") {
      const targetUrl = reqUrl.searchParams.get("url") || "";
      detailCalledUrls.push(targetUrl);

      if (targetUrl.endsWith("pfbidIn1")) {
        return {
          status: 200,
          body: {
            code: "ok",
            request_id: "req-detail-1",
            data: {
              item: {
                id: "post-in-1",
                url: targetUrl,
                type: "video",
                text: "Inside 1 full",
                published_at: "2026-12-21T10:00:00.000Z",
                metrics: { likes: 11, comments: 2, shares: 8, views: 1200 },
              },
            },
            meta: { fetched_at: "2026-12-21T17:26:10.000Z" },
          },
        };
      }

      if (targetUrl.endsWith("pfbidIn2")) {
        detail2Attempts += 1;
        detail2IdempotencyKeys.push(headers["Idempotency-Key"]);
        if (detail2Attempts === 1) {
          // 409 call_in_progress (retry=same_key): 重试必须复用同一个 Idempotency-Key
          return {
            status: 409,
            body: { code: "call_in_progress", message_zh: "调用执行中", retry: "same_key", retry_after_seconds: 0, charged: false },
          };
        }
        return {
          status: 200,
          body: {
            code: "ok",
            request_id: "req-detail-2",
            data: {
              item: {
                id: "post-in-2",
                url: targetUrl,
                type: "image",
                text: "Inside 2",
                published_at: "2026-12-19T08:00:00.000Z",
                metrics: { likes: 20, comments: 3, shares: 4, views: null },
              },
            },
            meta: { fetched_at: "2026-12-21T17:26:12.000Z" },
          },
        };
      }

      assert.fail(`不应查询窗口外帖子详情：${targetUrl}`);
    }

    return { status: 404, body: { code: "unknown_endpoint", message: "unexpected" } };
  });

  const apiClient = await createFacebookApiClient({
    apiKey: "dx_test_key",
    minIntervalMs: 0,
    maxAttempts: 4,
    retryDelaysMs: [0, 0, 0],
    fetchImpl,
  });
  const scraper = createFacebookScraper({ source: "api", apiClient });
  assert.equal(scraper.requiresBrowser, false);

  await scraper.prepare!({} as any);
  const result = await scraper.scrapeAccount({
    account: { account: "changanautomobile", link: "https://www.facebook.com/changanautomobile" },
    sinceTsMs: Date.parse("2026-12-18T00:00:00.000Z"),
    untilTsMs: Date.parse("2026-12-22T23:59:59.999Z"),
    limit: 0,
  } as any);

  assert.deepEqual(postsListQueries, ["", "cur-2", "cur-2"]);
  assert.equal(page2IdempotencyKeys.length, 2);
  assert.notEqual(page2IdempotencyKeys[0], page2IdempotencyKeys[1]);

  assert.equal(detail2IdempotencyKeys.length, 2);
  assert.equal(detail2IdempotencyKeys[0], detail2IdempotencyKeys[1]);

  assert.deepEqual(detailCalledUrls, [
    "https://www.facebook.com/changanautomobile/posts/pfbidIn1",
    "https://www.facebook.com/changanautomobile/posts/pfbidIn2",
    "https://www.facebook.com/changanautomobile/posts/pfbidIn2",
  ]);

  assert.equal(result.accountRow.displayName, "CHANGAN");
  assert.equal(result.accountRow.followersText, "473081");
  assert.equal(result.accountRow.externalAccountId, "100093602495705");
  assert.equal(result.accountRow.dataxPages, 2);
  assert.equal(result.accountRow.dataxDetailFetched, 2);
  assert.equal(result.accountRow.dataxDetailFailed, 0);

  assert.equal(result.contentRows.length, 2);
  assert.equal(result.contentRows[0].postId, "post-in-1");
  assert.equal(result.contentRows[0].likeText, "11");
  assert.equal(result.contentRows[0].shareText, "8");
  assert.equal(result.contentRows[0].playText, "1200");
  assert.equal(result.contentRows[1].postId, "post-in-2");
  assert.equal(result.contentRows[1].shareText, "4");
  assert.equal(result.contentRows[1].playText, "");
});

test("单条帖子详情 not_found 时不重试、不让整账号失败，保留列表指标并记录 dataxDetailError", async () => {
  let detailCalls = 0;

  const fetchImpl = makeMockFetch((reqUrl) => {
    if (reqUrl.pathname === "/v1/facebook/pages/get") {
      return {
        status: 200,
        body: {
          code: "ok",
          data: { item: { id: "1001", name: "Page", metrics: { followers: 500 } } },
        },
      };
    }
    if (reqUrl.pathname === "/v1/facebook/pages/posts/list") {
      return {
        status: 200,
        body: {
          code: "ok",
          data: {
            items: [
              {
                id: "p-1",
                url: "https://www.facebook.com/page/posts/pfbidMissing",
                type: "image",
                text: "Hello",
                published_at: "2026-12-20T10:00:00.000Z",
                metrics: { likes: 42, comments: 5 },
              },
            ],
          },
          page: { next_cursor: null, cursor_expires_at: null, has_more: false, returned: 1 },
        },
      };
    }
    detailCalls += 1;
    return {
      status: 404,
      body: { code: "not_found", message_zh: "对象不存在、私密或已删除", retry: "no", charged: true },
    };
  });

  const apiClient = await createFacebookApiClient({
    apiKey: "dx_test_key",
    minIntervalMs: 0,
    maxAttempts: 3,
    retryDelaysMs: [0],
    fetchImpl,
  });
  const scraper = createFacebookScraper({ source: "api", apiClient });
  await scraper.prepare!({} as any);

  const result = await scraper.scrapeAccount({
    account: { account: "page", link: "https://www.facebook.com/page" },
    sinceTsMs: Date.parse("2026-12-18T00:00:00.000Z"),
    untilTsMs: Date.parse("2026-12-22T23:59:59.999Z"),
    limit: 0,
  } as any);

  assert.equal(detailCalls, 1);
  assert.equal(result.accountRow.dataxDetailFailed, 1);
  assert.equal(result.contentRows.length, 1);
  assert.equal(result.contentRows[0].likeText, "42");
  assert.equal(result.contentRows[0].commentText, "5");
  assert.equal(result.contentRows[0].shareText, "");
  assert.match(result.contentRows[0].dataxDetailError, /不存在|not_found/);
});

test("402 insufficient_balance 与 401 unauthorized 抛出 FatalPlatformError 且不重试", async () => {
  let calls = 0;
  const fetchImpl = makeMockFetch(() => {
    calls += 1;
    return {
      status: 402,
      body: {
        code: "insufficient_balance",
        message_zh: "余额不足",
        retry: "after_fix",
        top_up_url: "https://dataxapi.com/zh/topup",
      },
    };
  });

  const apiClient = await createFacebookApiClient({
    apiKey: "dx_test_key",
    minIntervalMs: 0,
    maxAttempts: 3,
    retryDelaysMs: [0],
    fetchImpl,
  });
  const scraper = createFacebookScraper({ source: "api", apiClient });
  await scraper.prepare!({} as any);

  await assert.rejects(
    () => scraper.scrapeAccount({
      account: { account: "changanautomobile", link: "https://www.facebook.com/changanautomobile" },
      sinceTsMs: Date.parse("2026-12-18T00:00:00.000Z"),
      untilTsMs: Date.parse("2026-12-22T23:59:59.999Z"),
      limit: 0,
    } as any),
    (err: unknown) => err instanceof FatalPlatformError && /余额不足/.test(err.message) && /https:\/\/dataxapi\.com\/zh\/topup/.test(err.message),
  );
  assert.equal(calls, 1);
});

test("FACEBOOK_SOURCE=browser 时 requiresBrowser=true；FACEBOOK_SOURCE=api 缺 Key 时 prepare 抛 FatalPlatformError", async () => {
  const prevSource = process.env.FACEBOOK_SOURCE;
  const prevKey = process.env.DATAXAPI_API_KEY;
  try {
    process.env.FACEBOOK_SOURCE = "browser";
    process.env.DATAXAPI_API_KEY = "dx_ignored_in_browser_mode";
    const browserScraper = createFacebookScraper();
    assert.equal(browserScraper.requiresBrowser, true);

    process.env.FACEBOOK_SOURCE = "api";
    process.env.DATAXAPI_API_KEY = "";
    const apiScraper = createFacebookScraper();
    assert.equal(apiScraper.requiresBrowser, false);
    await assert.rejects(
      () => apiScraper.prepare!({} as any),
      (err: unknown) => err instanceof FatalPlatformError && /DATAXAPI_API_KEY/.test(err.message),
    );
  } finally {
    if (prevSource === undefined) delete process.env.FACEBOOK_SOURCE;
    else process.env.FACEBOOK_SOURCE = prevSource;
    if (prevKey === undefined) delete process.env.DATAXAPI_API_KEY;
    else process.env.DATAXAPI_API_KEY = prevKey;
  }
});
