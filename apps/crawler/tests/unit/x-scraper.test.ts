import test from "node:test";
import assert from "node:assert/strict";
import {
  extractForwardedHeaders,
  hasRequiredAuthHeaders,
  toContentRow,
} from "../../src/platforms/x/shared.ts";
import {
  extractLegacyInstructions,
  isLegacyGraphqlUrl,
  parseLegacyTimelineInstructions,
} from "../../src/platforms/x/legacy.ts";
import {
  buildRelayTimelineUrl,
  extractRelayInstructions,
  extractRelaySsrTimeline,
  isRelayGraphqlUrl,
  parseRelayTimelineInstructions,
} from "../../src/platforms/x/relay.ts";
import { createXScraper } from "../../src/platforms/x/scraper.ts";

test("shared: extractForwardedHeaders normalizes header casing", () => {
  const headers = extractForwardedHeaders({
    Authorization: "Bearer token-1",
    "X-Csrf-Token": "csrf-1",
    "Content-Type": "application/json",
    "User-Agent": "ignored",
  });
  assert.deepEqual(headers, {
    authorization: "Bearer token-1",
    "x-csrf-token": "csrf-1",
    "content-type": "application/json",
  });
  assert.equal(hasRequiredAuthHeaders(headers), true);
  assert.equal(hasRequiredAuthHeaders({ authorization: "Bearer token-1" }), false);
});

test("legacy: url matcher and instruction parser handle pinned, normal, retweet, and bottom cursor", () => {
  assert.equal(isLegacyGraphqlUrl("https://x.com/i/api/graphql/abc/UserTweets?variables=%7B%7D"), true);
  assert.equal(isLegacyGraphqlUrl("https://api.x.com/graphql/abc/UserOriginalsTimeline"), false);

  const body = {
    data: {
      user: {
        result: {
          timeline: {
            timeline: {
              instructions: [
                {
                  type: "TimelinePinEntry",
                  entry: {
                    content: {
                      itemContent: {
                        tweet_results: {
                          result: {
                            __typename: "Tweet",
                            core: { user_results: { result: { core: { screen_name: "GWM_UK" } } } },
                            views: { count: "1200" },
                            legacy: {
                              id_str: "1001",
                              created_at: "Mon Jan 05 10:00:00 +0000 2026",
                              full_text: "Pinned legacy post",
                              favorite_count: 10,
                              reply_count: 2,
                              retweet_count: 3,
                              bookmark_count: 4,
                              is_quote_status: false,
                            },
                          },
                        },
                      },
                    },
                  },
                },
                {
                  type: "TimelineAddEntries",
                  entries: [
                    {
                      content: {
                        itemContent: {
                          tweet_results: {
                            result: {
                              __typename: "Tweet",
                              core: { user_results: { result: { core: { screen_name: "GWM_UK" } } } },
                              views: { count: "500" },
                              legacy: {
                                id_str: "1002",
                                created_at: "Tue Jan 06 12:30:00 +0000 2026",
                                full_text: "Photo post",
                                favorite_count: 5,
                                reply_count: 1,
                                retweet_count: 0,
                                bookmark_count: 1,
                                is_quote_status: true,
                                extended_entities: { media: [{ type: "photo" }] },
                              },
                            },
                          },
                        },
                      },
                    },
                    {
                      content: {
                        cursorType: "Bottom",
                        value: "legacy-cursor-2",
                      },
                    },
                  ],
                },
              ],
            },
          },
        },
      },
    },
  };

  const instructions = extractLegacyInstructions(body);
  assert.ok(instructions);
  const parsed = parseLegacyTimelineInstructions(instructions);
  assert.equal(parsed.tweets.length, 2);
  assert.equal(parsed.tweets[0].isPinned, true);
  assert.equal(parsed.tweets[0].id, "1001");
  assert.equal(parsed.tweets[1].isPinned, false);
  assert.equal(parsed.tweets[1].isQuote, true);
  assert.equal(parsed.tweets[1].mediaType, "photo");
  assert.equal(parsed.bottomCursor, "legacy-cursor-2");

  const row = toContentRow(parsed.tweets[1], "GWM_UK", 0);
  assert.equal(row.type, "图片帖");
  assert.equal(row.url, "https://x.com/GWM_UK/status/1002");
});

test("relay: extracts SSR HTML timeline + queryHash/variables and parses pinned, video, quote, note_tweet, and cursor", () => {
  assert.equal(isRelayGraphqlUrl("https://api.x.com/graphql/NXsZJdAlGuHXxBT0VZ00iA/UserOriginalsTimeline"), true);
  assert.equal(isRelayGraphqlUrl("https://x.com/i/api/graphql/abc/UserTweets"), false);

  const payload = {
    data: {
      user_result_by_screen_name: {
        result: {
          __typename: "User",
          profile_user_originals_timeline: {
            timeline: {
              id: "ProfileOriginalsProduct-Timeline",
              instructions: [
                { __typename: "TimelineClearCache" },
                {
                  __typename: "TimelinePinEntry",
                  entry: {
                    content: {
                      __typename: "TimelineTimelineItem",
                      content: {
                        __typename: "TimelineTweet",
                        tweet_results: {
                          result: {
                            __typename: "Tweet",
                            rest_id: "2001",
                            core: { user_results: { result: { core: { screen_name: "MGMotorEurope" } } } },
                            details: { created_at_ms: 1752750001000, full_text: "Short preview..." },
                            note_tweet: { note_tweet_results: { result: { text: "Full expanded note tweet text" } } },
                            counts: { favorite_count: 11, reply_count: 1, retweet_count: 2, bookmark_count: 3 },
                            views: { count: "888" },
                            quoted_tweet_results: { result: { __typename: "Tweet", rest_id: "999" } },
                          },
                        },
                      },
                    },
                  },
                },
                {
                  __typename: "TimelineAddEntries",
                  entries: [
                    {
                      content: {
                        __typename: "TimelineTimelineItem",
                        content: {
                          __typename: "TimelineTweet",
                          tweet_results: {
                            result: {
                              __typename: "Tweet",
                              rest_id: "2002",
                              core: { user_results: { result: { core: { screen_name: "MGMotorEurope" } } } },
                              details: { created_at_ms: 1752478200000, full_text: "Watch our new EV!" },
                              counts: { favorite_count: 20, reply_count: 4, retweet_count: 5, bookmark_count: 6 },
                              views: { count: "1544" },
                              media_entities2: [{ type: "video" }],
                            },
                          },
                        },
                      },
                    },
                    {
                      content: {
                        __typename: "TimelineTimelineCursor",
                        cursor_type: "Bottom",
                        value: "relay-cursor-2",
                      },
                    },
                  ],
                },
              ],
            },
          },
        },
      },
    },
  };

  const keyRaw = `NXsZJdAlGuHXxBT0VZ00iA${JSON.stringify({ screenName: "MGMotorEurope", count: 20 })}`;
  const html = `<html><body><script nonce="abc">($R=>$R[34].next($R[42]={kind:1,requestId:4,key:${JSON.stringify(keyRaw)},value:${JSON.stringify(JSON.stringify(payload))}}))($R["tsr"]);document.currentScript.remove()</script></body></html>`;

  const ssr = extractRelaySsrTimeline(html);
  assert.ok(ssr);
  assert.equal(ssr.queryHash, "NXsZJdAlGuHXxBT0VZ00iA");
  assert.deepEqual(ssr.variables, { screenName: "MGMotorEurope", count: 20 });

  const synthesized = buildRelayTimelineUrl(ssr.queryHash!, ssr.variables!);
  assert.ok(synthesized.startsWith("https://api.x.com/graphql/NXsZJdAlGuHXxBT0VZ00iA/UserOriginalsTimeline?variables="));

  const parsed = parseRelayTimelineInstructions(ssr.instructions);
  assert.equal(parsed.tweets.length, 2);
  assert.equal(parsed.tweets[0].id, "2001");
  assert.equal(parsed.tweets[0].isPinned, true);
  assert.equal(parsed.tweets[0].isQuote, true);
  assert.equal(parsed.tweets[0].text, "Full expanded note tweet text");
  assert.equal(parsed.tweets[0].likeText, "11");
  assert.equal(parsed.tweets[0].readText, "888");
  assert.equal(parsed.tweets[1].id, "2002");
  assert.equal(parsed.tweets[1].mediaType, "video");
  assert.equal(parsed.bottomCursor, "relay-cursor-2");

  const row = toContentRow(parsed.tweets[1], "MGMotorEurope", 0);
  assert.equal(row.type, "视频");
  assert.equal(row.publishTime, new Date(1752478200000).toISOString());
});

test("relay: extractRelayInstructions matches profile_user_originals_timeline", () => {
  assert.equal(extractRelayInstructions({ data: {} }), null);
  const ins = extractRelayInstructions({
    data: {
      user_result_by_screen_name: {
        result: {
          profile_user_originals_timeline: { timeline: { instructions: [] } },
        },
      },
    },
  });
  assert.deepEqual(ins, []);
});

test("scraper: detects relay mode via SSR HTML + api.x.com auth headers and paginates page 2 via pageFetch", async () => {
  const listeners: Array<(res: any) => void> = [];
  const page1Payload = {
    data: {
      user_result_by_screen_name: {
        result: {
          profile_user_originals_timeline: {
            timeline: {
              instructions: [
                {
                  __typename: "TimelineAddEntries",
                  entries: [
                    {
                      content: {
                        __typename: "TimelineTimelineItem",
                        content: {
                          tweet_results: {
                            result: {
                              __typename: "Tweet",
                              rest_id: "3001",
                              core: { user_results: { result: { core: { screen_name: "GWM_UK" } } } },
                              details: { created_at_ms: Date.parse("2026-12-09T10:00:00Z"), full_text: "Page 1 post" },
                              counts: { favorite_count: 10, reply_count: 1, retweet_count: 2, bookmark_count: 0 },
                              views: { count: "300" },
                            },
                          },
                        },
                      },
                    },
                    {
                      content: {
                        __typename: "TimelineTimelineCursor",
                        cursor_type: "Bottom",
                        value: "cursor-page-2",
                      },
                    },
                  ],
                },
              ],
            },
          },
        },
      },
    },
  };

  const page2Payload = {
    data: {
      user_result_by_screen_name: {
        result: {
          profile_user_originals_timeline: {
            timeline: {
              instructions: [
                {
                  __typename: "TimelineAddEntries",
                  entries: [
                    {
                      content: {
                        __typename: "TimelineTimelineItem",
                        content: {
                          tweet_results: {
                            result: {
                              __typename: "Tweet",
                              rest_id: "3002",
                              core: { user_results: { result: { core: { screen_name: "GWM_UK" } } } },
                              details: { created_at_ms: Date.parse("2026-12-08T10:00:00Z"), full_text: "Page 2 post" },
                              counts: { favorite_count: 8, reply_count: 0, retweet_count: 1, bookmark_count: 2 },
                              views: { count: "200" },
                            },
                          },
                        },
                      },
                    },
                  ],
                },
              ],
            },
          },
        },
      },
    },
  };

  const keyRaw = `HASH123${JSON.stringify({ screenName: "GWM_UK", count: 20 })}`;
  const html = `<html><script>($R=>$R[1].next({key:${JSON.stringify(keyRaw)},value:${JSON.stringify(JSON.stringify(page1Payload))}}))</script></html>`;

  const fetchedUrls: string[] = [];
  const fakePage = {
    url: () => "https://x.com/GWM_UK",
    on: (event: string, fn: any) => {
      if (event === "response") listeners.push(fn);
    },
    off: (event: string, fn: any) => {
      const idx = listeners.indexOf(fn);
      if (idx >= 0) listeners.splice(idx, 1);
    },
    waitForTimeout: async () => {},
    goto: async () => {
      for (const fn of [...listeners]) {
        await fn({
          url: () => "https://x.com/GWM_UK",
          status: () => 200,
          headers: () => ({ "content-type": "text/html; charset=utf-8" }),
          request: () => ({ resourceType: () => "document", method: () => "GET", allHeaders: async () => ({}) }),
          text: async () => html,
        });
        await fn({
          url: () => "https://api.x.com/graphql/xyz/earlyActiveUserRequestQuery?variables=%7B%7D",
          status: () => 200,
          headers: () => ({ "content-type": "application/json" }),
          request: () => ({
            resourceType: () => "fetch",
            method: () => "GET",
            allHeaders: async () => ({
              Authorization: "Bearer test-token",
              "x-csrf-token": "test-csrf",
            }),
          }),
          json: async () => ({ data: { user_type: "Normal" } }),
        });
      }
    },
    evaluate: async (fn: any, arg?: any) => {
      const src = String(fn);
      if (src.includes("SideNav_AccountSwitcher_Button")) {
        return { loginForm: false, loginGate: false, loggedInNav: true, sample: "GWM UK" };
      }
      if (src.includes("parseProfileSchema")) {
        return {
          account: arg,
          displayName: "GWM UK",
          profileUrl: "https://x.com/GWM_UK",
          followersText: "1,135",
          followingText: "9",
          pageTitle: "GWM UK (@GWM_UK) / X",
          rawHeaderText: "GWM UK",
        };
      }
      // pageFetch call for page 2
      if (arg && typeof arg === "object" && typeof arg.url === "string") {
        fetchedUrls.push(arg.url);
        return { status: 200, url: arg.url, text: JSON.stringify(page2Payload) };
      }
      return null;
    },
  };

  const scraper = createXScraper();
  const result = await scraper.scrapeAccount({
    page: fakePage,
    account: { id: "acc-1", account: "GWM_UK", link: "https://x.com/GWM_UK" },
    sinceTsMs: Date.parse("2026-12-01T00:00:00Z"),
    untilTsMs: Date.parse("2026-12-10T00:00:00Z"),
    limit: 0,
  } as any);

  assert.equal(result.accountRow.displayName, "GWM UK");
  assert.equal(result.contentRows.length, 2);
  assert.equal(result.contentRows[0].tweetId, "3001");
  assert.equal(result.contentRows[1].tweetId, "3002");
  assert.equal(fetchedUrls.length, 1);
  assert.ok(fetchedUrls[0].includes("cursor-page-2"));
});
