import test from "node:test";
import assert from "node:assert/strict";
import {
  activityIdsFromRsc,
  extractExcerptsByActivity,
  parseRscChunkMap,
  parseRscFeed,
} from "../../src/platforms/linkedin/rsc-parser.ts";

function encodeFlightTextRow(id: string, content: string): string {
  const hexLen = Buffer.byteLength(content, "utf8").toString(16);
  return `${id}:T${hexLen},${content}`;
}

test("parseRscChunkMap: separates JSON chunks immediately following length-prefixed T frames without newlines", () => {
  const blobA = "CLjPARKlBwrdAYIB1gEKXQpbElcSAFJTEg9NZW1vcnlOYW1lc3BhY2U==";
  const utf8BlobWithNewline = "多字节中文内容\n第二行";
  const jsonInT = JSON.stringify({ ok: true, count: 3 });

  const stream = [
    encodeFlightTextRow("3", jsonInT) + encodeFlightTextRow("a", blobA) + `12:{"hello":"world"}`,
    encodeFlightTextRow("b", utf8BlobWithNewline) + `13:["$","div",null,{"children":"after-utf8"}]`,
  ].join("\n");

  const chunks = parseRscChunkMap(stream);
  assert.deepEqual(chunks.get("3"), { ok: true, count: 3 });
  assert.equal(chunks.has("a"), false);
  assert.deepEqual(chunks.get("12"), { hello: "world" });
  assert.deepEqual(chunks.get("13"), ["$", "div", null, { children: "after-utf8" }]);
});

test("parseRscFeed: extracts excerpts when card content chunk follows a T frame without newline", () => {
  const activityId = "7537275474784370688";
  const semanticId = "EsfXMH8eCOeZklXUcpeyfpm167MXbEMHi8jm3Jfpank";
  const breadcrumbJson = JSON.stringify({ updateUrn: `urn:li:activity:${activityId}` });
  const breadcrumbBuf = { type: "Buffer", data: [...Buffer.from(breadcrumbJson, "utf8")] };

  const chunk4 = [
    "$",
    "$L9",
    null,
    {
      semanticId,
      viewTrackingSpecs: {
        trackingScope: [{ breadcrumb: { content: breadcrumbBuf } }],
      },
    },
  ];
  const cardWrapper = [
    "$",
    "$L9",
    null,
    {
      componentKey: `update-card-focus${semanticId}FeedType_COMPANY_FEED`,
      children: "$L12",
    },
  ];
  const chunk12 = [
    "$",
    "div",
    null,
    {
      children: ["$L41"],
    },
  ];
  const chunk41 = [
    "$",
    "$L9",
    null,
    {
      viewTrackingSpecs: { viewName: "feed-commentary" },
      children: [
        "$",
        "$L7f",
        null,
        {
          textProps: {
            children: [
              ["$", "$b", "0", { children: [null, "The Yangwang U9 joins Forza Horizon 6"] }],
              ["$", "$b", "1", { children: [["$", "br", null, {}], "Arriving early 2027."] }],
            ],
          },
        },
      ],
    },
  ];

  // Simulate LinkedIn's post-Dec-10 Flight stream where `11:T...,<base64>` has NO trailing newline before `12:...`
  const rsc = [
    `4:${JSON.stringify(chunk4)}`,
    encodeFlightTextRow("a", "CLjPARKlBwrdAYIB1gEK==") + `e:${JSON.stringify(cardWrapper)}`,
    encodeFlightTextRow("11", "ZnBtMTY3TVhiRU1IaThqbTNKZnBhbmtGZWVkVHlwZV9DT01QQU5ZX0ZFRUQ=") + `12:${JSON.stringify(chunk12)}`,
    `41:${JSON.stringify(chunk41)}`,
    `99:{"state":"ReactionType_LIKE_urn:li:activity:${activityId}","intValue":298,"commentCount-urn:li:activity:${activityId}":{"intValue":11},"repostCount-urn:li:activity:${activityId}":{"intValue":17}}`,
  ].join("\n");

  const ids = activityIdsFromRsc(rsc);
  assert.deepEqual(ids, [activityId]);

  const excerpts = extractExcerptsByActivity(rsc);
  assert.equal(excerpts.get(activityId), "The Yangwang U9 joins Forza Horizon 6 Arriving early 2027.");

  const posts = parseRscFeed(rsc, ids);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].excerpt, "The Yangwang U9 joins Forza Horizon 6 Arriving early 2027.");
  assert.equal(posts[0].likeCount, 298);
  assert.equal(posts[0].commentCount, 11);
  assert.equal(posts[0].repostCount, 17);
});
