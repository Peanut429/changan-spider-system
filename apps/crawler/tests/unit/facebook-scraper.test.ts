import assert from "node:assert/strict";
import { test } from "node:test";
import { collectFacebookFeedPages } from "../../src/platforms/facebook/scraper.ts";

function makeStory(id: string, isoTime: string) {
  return {
    __typename: "Story",
    post_id: id,
    creation_time: Math.floor(Date.parse(isoTime) / 1000),
    permalink_url: `https://www.facebook.com/ChanganTest/posts/${id}`,
    comet_sections: {
      content: {
        story: {
          post_id: id,
          wwwURL: `https://www.facebook.com/ChanganTest/posts/${id}`,
          message: { text: `Post ${id}` },
          actors: [{ url: "https://www.facebook.com/ChanganTest" }],
        },
      },
    },
  };
}

const WINDOW_ARGS = {
  sinceTime: Date.parse("2026-12-08T00:00:00+08:00"),
  untilTime: Date.parse("2026-12-09T23:59:59+08:00"),
  rangeTimeZone: "Asia/Shanghai",
  limitPages: 200,
  maxContents: 0,
};

const noopSleep = async () => {};
const noopLog = () => {};

test("窗口内 0 帖账号在连续遇到 3 条早于窗口的帖子后立即停止，不再翻完历史页", async () => {
  let calls = 0;
  const result = await collectFacebookFeedPages({
    account: "ChanganCL",
    args: WINDOW_ARGS,
    sleepFn: noopSleep,
    log: noopLog,
    fetchPage: async (cursor) => {
      calls += 1;
      if (calls > 5) throw new Error("未触发早停，发生了无限翻页");
      return {
        stories: [
          makeStory(`${calls}-1`, "2026-12-06T10:00:00+08:00"),
          makeStory(`${calls}-2`, "2026-12-05T10:00:00+08:00"),
          makeStory(`${calls}-3`, "2026-12-04T10:00:00+08:00"),
        ],
        pageInfo: { end_cursor: `cursor-${calls}`, has_next_page: true },
      };
    },
  });

  assert.equal(calls, 1);
  assert.equal(result.pages, 1);
  assert.equal(result.rows.length, 0);
  assert.match(result.stopReason, /连续 3 条早于窗口起点/);
});

test("顶部有旧置顶帖 + 晚于窗口帖时不会被误停，能翻到窗口内内容并在越界后停止", async () => {
  const pages = [
    {
      stories: [
        // 顶部一条 2024 年置顶帖（before），随后是晚于窗口的新帖（after，应清零连续早于计数）
        makeStory("pinned-old", "2024-05-01T10:00:00+08:00"),
        makeStory("after-1", "2026-12-11T10:00:00+08:00"),
        makeStory("after-2", "2026-12-10T10:00:00+08:00"),
      ],
      pageInfo: { end_cursor: "c2", has_next_page: true },
    },
    {
      stories: [
        makeStory("in-1", "2026-12-09T12:00:00+08:00"),
        makeStory("in-2", "2026-12-08T12:00:00+08:00"),
        makeStory("old-1", "2026-12-07T12:00:00+08:00"),
      ],
      pageInfo: { end_cursor: "c3", has_next_page: true },
    },
    {
      stories: [
        makeStory("old-2", "2026-12-06T12:00:00+08:00"),
        makeStory("old-3", "2026-12-05T12:00:00+08:00"),
      ],
      pageInfo: { end_cursor: "c4", has_next_page: true },
    },
    {
      stories: [makeStory("should-not-fetch", "2026-12-01T12:00:00+08:00")],
      pageInfo: { end_cursor: "c5", has_next_page: true },
    },
  ];

  let idx = 0;
  const result = await collectFacebookFeedPages({
    account: "ChanganTest",
    args: WINDOW_ARGS,
    sleepFn: noopSleep,
    log: noopLog,
    fetchPage: async () => pages[idx++],
  });

  assert.equal(result.pages, 3);
  assert.deepEqual(
    result.rows.map((r) => r.postId),
    ["in-1", "in-2"],
  );
});

test("重复 cursor 或连续两页无新帖时立即停止，防止死循环", async () => {
  let calls = 0;
  const result = await collectFacebookFeedPages({
    account: "ChanganLoop",
    args: { ...WINDOW_ARGS, sinceTime: null, untilTime: null },
    sleepFn: noopSleep,
    log: noopLog,
    fetchPage: async () => {
      calls += 1;
      return {
        stories: [makeStory("same-post", "2026-12-08T10:00:00+08:00")],
        pageInfo: { end_cursor: "stuck-cursor", has_next_page: true },
      };
    },
  });

  assert.equal(calls, 2);
  assert.equal(result.rows.length, 1);
});

test("达到 limitPages 上限时停止翻页", async () => {
  let calls = 0;
  const result = await collectFacebookFeedPages({
    account: "ChanganCap",
    args: { ...WINDOW_ARGS, sinceTime: null, untilTime: null, limitPages: 3 },
    sleepFn: noopSleep,
    log: noopLog,
    fetchPage: async () => {
      calls += 1;
      return {
        stories: [makeStory(`p-${calls}`, "2026-12-08T10:00:00+08:00")],
        pageInfo: { end_cursor: `c-${calls}`, has_next_page: true },
      };
    },
  });

  assert.equal(calls, 3);
  assert.equal(result.pages, 3);
  assert.equal(result.rows.length, 3);
  assert.match(result.stopReason, /达到最大翻页上限 3/);
});
