import assert from "node:assert/strict";
import { test } from "node:test";
import { FatalPlatformError } from "../../src/platforms/errors.ts";
import {
  buildPersonalPaginationBody,
  createLinkedInScraper,
  parseLinkedInTarget,
  parsePersonalProfileHtml,
} from "../../src/platforms/linkedin/scraper.ts";

function activityIdForIso(iso: string): string {
  const ms = BigInt(Date.parse(iso));
  return ((ms << 22n) | 12345n).toString();
}

function makeRscPage(posts: Array<{ aid: string; like: number; comment: number; repost: number; excerpt: string }>, token?: string): string {
  const lines: string[] = [];
  for (let i = 0; i < posts.length; i++) {
    const p = posts[i];
    const semId = `sem_${p.aid}`;
    const scopeBuf = Array.from(Buffer.from(JSON.stringify({ updateUrn: `urn:li:activity:${p.aid}` }), "utf8"));
    lines.push(`${(i * 3 + 1).toString(16)}:${JSON.stringify({ semanticId: semId, content: { type: "Buffer", data: scopeBuf } })}`);
    const card = [
      "$",
      "$Lcard",
      null,
      {
        componentkey: `update-card-focus${semId}FeedType_CREATOR_PROFILE_ALL_CONTENT_VIEW`,
        children: {
          viewTrackingSpecs: { viewName: "feed-commentary" },
          children: { textProps: { children: [p.excerpt] } },
        },
      },
    ];
    lines.push(`${(i * 3 + 2).toString(16)}:${JSON.stringify(card)}`);
    const counts = {
      a: `ReactionType_LIKE_urn:li:activity:${p.aid}`,
      av: { $case: "intValue", intValue: p.like },
      b: `commentCount-urn:li:activity:${p.aid}`,
      bv: { $case: "intValue", intValue: p.comment },
      c: `repostCount-urn:li:activity:${p.aid}`,
      cv: { $case: "intValue", intValue: p.repost },
    };
    lines.push(`${(i * 3 + 3).toString(16)}:${JSON.stringify(counts)}`);
  }
  if (token) {
    lines.push(`ff:${JSON.stringify({ token })}`);
  }
  return lines.join("\n");
}

function createMockPersonalPage({
  startUrl = "about:blank",
  cookie = 'JSESSIONID="ajax:1234567890"',
  onFetch,
}: {
  startUrl?: string;
  cookie?: string;
  onFetch: (req: { url: string; method?: string; headers?: Record<string, string>; body?: string | null }) => { status: number; url?: string; text: string };
}) {
  let currentUrl = startUrl;
  const fetchCalls: Array<{ url: string; method?: string; headers?: Record<string, string>; body?: string | null }> = [];
  const gotoCalls: string[] = [];

  const page: any = {
    url: () => currentUrl,
    goto: async (url: string) => {
      gotoCalls.push(url);
      currentUrl = url;
      return null;
    },
    waitForTimeout: async () => {},
    evaluate: async (fn: any, arg: any) => {
      if (arg && typeof arg === "object" && "url" in arg) {
        fetchCalls.push({ url: arg.url, method: arg.method, headers: arg.headers, body: arg.body });
        const res = onFetch(arg);
        return { status: res.status, url: res.url ?? arg.url, text: res.text };
      }
      // readCsrfToken 里的 document.cookie 读取
      const match = cookie.match(/(?:^|;\s*)JSESSIONID="?([^";]+)"?/);
      return match ? match[1] : "";
    },
  };

  return { page, fetchCalls, gotoCalls };
}

test("parseLinkedInTarget 正确区分公司号、个人号（含国家子域与编码 slug）和其他链接", () => {
  const company = parseLinkedInTarget("https://es.linkedin.com/company/changan-spain/about/");
  assert.deepEqual(company, {
    kind: "company",
    slug: "changan-spain",
    url: "https://www.linkedin.com/company/changan-spain/posts/?feedView=all",
  });

  const personal = parseLinkedInTarget("https://www.linkedin.com/in/changan-el-salvador-8826543aa");
  assert.deepEqual(personal, {
    kind: "personal",
    slug: "changan-el-salvador-8826543aa",
    vanityName: "changan-el-salvador-8826543aa",
    profileUrl: "https://www.linkedin.com/in/changan-el-salvador-8826543aa/",
    activityUrl: "https://www.linkedin.com/in/changan-el-salvador-8826543aa/recent-activity/all/",
  });

  const encodedPersonal = parseLinkedInTarget("https://cn.linkedin.com/in/%E8%BE%89-%E7%AC%A6-35a8b4344/recent-activity/all/?foo=1");
  assert.equal(encodedPersonal.kind, "personal");
  if (encodedPersonal.kind === "personal") {
    assert.equal(encodedPersonal.slug, "%E8%BE%89-%E7%AC%A6-35a8b4344");
    assert.equal(encodedPersonal.vanityName, "辉-符-35a8b4344");
    assert.equal(encodedPersonal.activityUrl, "https://www.linkedin.com/in/%E8%BE%89-%E7%AC%A6-35a8b4344/recent-activity/all/");
  }

  const other = parseLinkedInTarget("https://www.linkedin.com/school/mit/");
  assert.equal(other.kind, "other");
});

test("parsePersonalProfileHtml 正确提取中英文个人资料、0 关注者并识别无效链接", () => {
  const emptyZh = parsePersonalProfileHtml(
    "<html><head><title>动态 | Changan El Salvador | LinkedIn</title></head><body>关注者 0 目前没有可查看的内容</body></html>",
  );
  assert.equal(emptyZh.valid, true);
  assert.equal(emptyZh.displayName, "Changan El Salvador");
  assert.equal(emptyZh.followersText, "0");
  assert.equal(emptyZh.hasEmptyFeedCopy, true);

  const activeEn = parsePersonalProfileHtml(
    "<html><head><title>Activity | Bill Gates | LinkedIn</title></head><body>Followers 40,912,452</body></html>",
  );
  assert.equal(activeEn.valid, true);
  assert.equal(activeEn.displayName, "Bill Gates");
  assert.equal(activeEn.followersText, "40,912,452");

  const invalid = parsePersonalProfileHtml(
    "<html><head><title>LinkedIn</title></head><body><script>var i18n = '目前没有可查看的内容';</script></body></html>",
  );
  assert.equal(invalid.valid, false);
  assert.equal(invalid.displayName, "");
  assert.equal(invalid.followersText, "");
  assert.equal(invalid.hasEmptyFeedCopy, false);
});

test("buildPersonalPaginationBody 同步设置 clientArguments 与 paginationRequest payload", () => {
  const body1 = JSON.parse(buildPersonalPaginationBody({ vanityName: "satyanadella", startIndex: 0, count: 10 }));
  assert.equal(body1.pagerId, "com.linkedin.sdui.pagers.profile.ActivityDetail");
  assert.equal(body1.clientArguments.payload.vanityName, "satyanadella");
  assert.equal(body1.clientArguments.payload.collectionReferenceId, "ProfileRecentActivityAll-satyanadella");
  assert.equal(body1.clientArguments.payload.startIndex, 0);
  assert.equal(body1.clientArguments.payload.count, 10);
  assert.equal("token" in body1.clientArguments.payload, false);
  assert.deepEqual(body1.paginationRequest.requestedArguments.payload, body1.clientArguments.payload);

  const body2 = JSON.parse(buildPersonalPaginationBody({ vanityName: "satyanadella", startIndex: 10, count: 10, token: "tok_abc" }));
  assert.equal(body2.clientArguments.payload.token, "tok_abc");
  assert.equal(body2.paginationRequest.requestedArguments.payload.token, "tok_abc");
});

test("纯个人号任务 + 无动态个人号（changan-el-salvador）：prepare 不报错，按 0 条入库且保留粉丝数", async () => {
  const scraper = createLinkedInScraper({ source: "browser", paginationMinDelayMs: 0, paginationMaxDelayMs: 0, retryDelayMs: 0 });
  const { page, gotoCalls } = createMockPersonalPage({
    onFetch: ({ url, method }) => {
      if (method !== "POST") {
        return {
          status: 200,
          text: "<html><head><title>动态 | Changan El Salvador | LinkedIn</title></head><body>关注者 0 目前没有可查看的内容</body></html>",
        };
      }
      assert.match(url, /sduiid=com\.linkedin\.sdui\.pagers\.profile\.ActivityDetail/);
      return {
        status: 200,
        text: '0:[["div",{"children":["目前没有可查看的内容"]}]]',
      };
    },
  });

  const account = {
    account: "changan-el-salvador-8826543aa",
    link: "https://www.linkedin.com/in/changan-el-salvador-8826543aa",
  };

  await scraper.prepare!({ page, accounts: [account] } as any);
  assert.deepEqual(gotoCalls, ["https://www.linkedin.com/feed/"]);

  const result = await scraper.scrapeAccount({
    page,
    account,
    sinceTsMs: Date.parse("2026-12-01T00:00:00Z"),
    untilTsMs: Date.parse("2026-12-09T23:59:59Z"),
    limit: 0,
  } as any);

  assert.equal(result.contentRows.length, 0);
  assert.equal(result.accountRow.displayName, "Changan El Salvador");
  assert.equal(result.accountRow.followersText, "0");
});

test("活跃个人号多页翻页抓取：按时间窗口过滤并解析正文与互动数", async () => {
  const scraper = createLinkedInScraper({ source: "browser", paginationMinDelayMs: 0, paginationMaxDelayMs: 0, retryDelayMs: 0 });
  const p1 = activityIdForIso("2026-12-08T10:00:00.000Z");
  const p2 = activityIdForIso("2026-12-05T10:00:00.000Z");
  const p3Old = activityIdForIso("2026-11-20T10:00:00.000Z");

  const { page, fetchCalls } = createMockPersonalPage({
    startUrl: "https://www.linkedin.com/company/byd-italia/posts/?feedView=all",
    onFetch: ({ method, body }) => {
      if (method !== "POST") {
        return {
          status: 200,
          text: "<html><head><title>动态 | Satya Nadella | LinkedIn</title></head><body>关注者 12,391,782</body></html>",
        };
      }
      const parsed = JSON.parse(body || "{}");
      if (parsed.clientArguments.payload.startIndex === 0) {
        return {
          status: 200,
          text: makeRscPage(
            [{ aid: p1, like: 342, comment: 73, repost: 31, excerpt: "First post text" }],
            "token_page_2",
          ),
        };
      }
      return {
        status: 200,
        text: makeRscPage(
          [
            { aid: p2, like: 11068, comment: 814, repost: 916, excerpt: "Second post text" },
            { aid: p3Old, like: 500, comment: 20, repost: 10, excerpt: "Older post outside window" },
          ],
          "token_page_3",
        ),
      };
    },
  });

  const account = {
    account: "satyanadella",
    link: "https://www.linkedin.com/in/satyanadella/",
  };

  const result = await scraper.scrapeAccount({
    page,
    account,
    sinceTsMs: Date.parse("2026-12-01T00:00:00Z"),
    untilTsMs: Date.parse("2026-12-09T23:59:59Z"),
    limit: 0,
  } as any);

  assert.equal(result.accountRow.displayName, "Satya Nadella");
  assert.equal(result.accountRow.followersText, "12,391,782");
  assert.equal(result.contentRows.length, 2);
  assert.equal(result.contentRows[0].activityId, p1);
  assert.equal(result.contentRows[0].likeText, "342");
  assert.equal(result.contentRows[0].commentText, "73");
  assert.equal(result.contentRows[0].shareText, "31");
  assert.equal(result.contentRows[0].excerpt, "First post text");
  assert.equal(result.contentRows[1].activityId, p2);
  assert.equal(result.contentRows[1].likeText, "11068");

  // 确认第 2 页到达窗口起点后自动停止，没有发第 3 页请求；且请求头带上了 csrf-token 和 x-li-rsc-stream
  const postCalls = fetchCalls.filter((c) => c.method === "POST");
  assert.equal(postCalls.length, 2);
  assert.equal(postCalls[0].headers?.["csrf-token"], "ajax:1234567890");
  assert.equal(postCalls[0].headers?.["x-li-rsc-stream"], "true");
  assert.equal(JSON.parse(postCalls[1].body || "{}").clientArguments.payload.token, "token_page_2");
});

test("不存在的个人号链接：不会误判为 0 条，而是报链接无效错误", async () => {
  const scraper = createLinkedInScraper({ source: "browser", paginationMinDelayMs: 0, paginationMaxDelayMs: 0, retryDelayMs: 0 });
  const { page } = createMockPersonalPage({
    startUrl: "https://www.linkedin.com/feed/",
    onFetch: () => ({
      status: 200,
      text: "<html><head><title>LinkedIn</title></head><body></body></html>",
    }),
  });

  await assert.rejects(
    () => scraper.scrapeAccount({
      page,
      account: { account: "ghost", link: "https://www.linkedin.com/in/nonexistent-user-xyz-999999/" },
      sinceTsMs: Date.parse("2026-12-01T00:00:00Z"),
      untilTsMs: Date.parse("2026-12-09T23:59:59Z"),
      limit: 0,
    } as any),
    /链接不对，逆风车下/,
  );
});

test("缺少 JSESSIONID 登录态时个人号抛出 FatalPlatformError 终止平台", async () => {
  const scraper = createLinkedInScraper({ source: "browser", paginationMinDelayMs: 0, paginationMaxDelayMs: 0, retryDelayMs: 0 });
  const { page } = createMockPersonalPage({
    startUrl: "https://www.linkedin.com/feed/",
    cookie: "",
    onFetch: () => ({
      status: 200,
      text: "<html><head><title>动态 | Changan El Salvador | LinkedIn</title></head><body>关注者 0</body></html>",
    }),
  });

  await assert.rejects(
    () => scraper.scrapeAccount({
      page,
      account: { account: "changan-el-salvador-8826543aa", link: "https://www.linkedin.com/in/changan-el-salvador-8826543aa" },
      sinceTsMs: Date.parse("2026-12-01T00:00:00Z"),
      untilTsMs: Date.parse("2026-12-09T23:59:59Z"),
      limit: 0,
    } as any),
    (err: any) => err instanceof FatalPlatformError && /未登录 LinkedIn/.test(err.message),
  );
});
