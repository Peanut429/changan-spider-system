import assert from "node:assert/strict";
import test from "node:test";
import { detectPlatformFromUrl, normalizeAccountUrl } from "@changan/db/account-url";

test("detectPlatformFromUrl detects standard and mobile domains", () => {
  assert.equal(detectPlatformFromUrl("https://www.instagram.com/altayermotorsdeepaluae"), "instagram");
  assert.equal(detectPlatformFromUrl("https://m.facebook.com/profile.php?id=123"), "facebook");
  assert.equal(detectPlatformFromUrl("https://twitter.com/ChanganKuwait"), "x");
  assert.equal(detectPlatformFromUrl("https://es.linkedin.com/company/changan-spain/posts/?feedView=all"), "linkedin");
  assert.equal(detectPlatformFromUrl("https://tiktok.com/@changan.eg?lang=en"), "tiktok");
  assert.equal(detectPlatformFromUrl("https://youtube.com/@ChanganColombia"), "youtube");
});

test("Facebook keeps id query for profile.php and normalizes /people/<name>/<id>", () => {
  const r1 = normalizeAccountUrl("https://www.facebook.com/profile.php?id=100072507753162&mibextid=ZbWKwL", "facebook");
  assert.equal(r1.ok, true);
  assert.equal(r1.profileUrl, "https://www.facebook.com/profile.php?id=100072507753162");
  assert.equal(r1.canonicalUrl, "facebook.com/profile.php?id=100072507753162");
  assert.equal(r1.handle, "100072507753162");

  const r2 = normalizeAccountUrl("https://www.facebook.com/people/Changan-Uzbekistan/61561976270288", "facebook");
  assert.equal(r2.ok, true);
  assert.equal(r2.profileUrl, "https://www.facebook.com/profile.php?id=61561976270288");
  assert.equal(r2.canonicalUrl, "facebook.com/profile.php?id=61561976270288");
  assert.equal(r2.handle, "61561976270288");

  const r3 = normalizeAccountUrl("https://www.facebook.com/AlTayerMotors/?ref=page_internal", "facebook");
  assert.equal(r3.ok, true);
  assert.equal(r3.profileUrl, "https://www.facebook.com/AlTayerMotors");
  assert.equal(r3.canonicalUrl, "facebook.com/altayermotors");
  assert.equal(r3.handle, "AlTayerMotors");

  const bad = normalizeAccountUrl("https://www.facebook.com/profile.php?locale=en_US", "facebook");
  assert.equal(bad.ok, false);

  const share = normalizeAccountUrl("https://www.facebook.com/share/15W8hriw5D", "facebook");
  assert.equal(share.ok, false);
});

test("Non-Facebook platforms strip all query params and tabs", () => {
  const li = normalizeAccountUrl("https://www.linkedin.com/company/byd-italia/posts/?feedView=all", "linkedin");
  assert.equal(li.ok, true);
  assert.equal(li.profileUrl, "https://www.linkedin.com/company/byd-italia");
  assert.equal(li.canonicalUrl, "linkedin.com/company/byd-italia");
  assert.equal(li.handle, "byd-italia");

  const liAmp = normalizeAccountUrl("https://www.linkedin.com/company/byd-uk&ie/posts/?feedView=all", "linkedin");
  assert.equal(liAmp.ok, true);
  assert.equal(liAmp.profileUrl, "https://www.linkedin.com/company/byd-uk&ie");
  assert.equal(liAmp.handle, "byd-uk&ie");

  const liAccent = normalizeAccountUrl("https://www.linkedin.com/company/changan-per%C3%BA/", "linkedin");
  assert.equal(liAccent.ok, true);
  assert.equal(liAccent.profileUrl, "https://www.linkedin.com/company/changan-per%C3%BA");
  assert.equal(liAccent.canonicalUrl, "linkedin.com/company/changan-perú");
  assert.equal(liAccent.handle, "changan-perú");

  const tt = normalizeAccountUrl("https://tiktok.com/@libyachangan?lang=en", "tiktok");
  assert.equal(tt.ok, true);
  assert.equal(tt.profileUrl, "https://www.tiktok.com/@libyachangan");
  assert.equal(tt.canonicalUrl, "tiktok.com/@libyachangan");
  assert.equal(tt.handle, "@libyachangan");

  const ig = normalizeAccountUrl("https://www.instagram.com/Changan_ksa/?hl=en", "instagram");
  assert.equal(ig.ok, true);
  assert.equal(ig.profileUrl, "https://www.instagram.com/Changan_ksa");
  assert.equal(ig.canonicalUrl, "instagram.com/changan_ksa");
  assert.equal(ig.handle, "Changan_ksa");

  const x = normalizeAccountUrl("https://twitter.com/ChanganKuwait?s=20", "x");
  assert.equal(x.ok, true);
  assert.equal(x.profileUrl, "https://x.com/ChanganKuwait");
  assert.equal(x.canonicalUrl, "x.com/changankuwait");
  assert.equal(x.handle, "ChanganKuwait");
});

test("YouTube preserves case for /channel/UC... and lowercases @handle/user/custom", () => {
  const ch = normalizeAccountUrl("https://www.youtube.com/channel/UC4R23XxZNfeqkrXk6Lx4p9g/videos", "youtube");
  assert.equal(ch.ok, true);
  assert.equal(ch.profileUrl, "https://www.youtube.com/channel/UC4R23XxZNfeqkrXk6Lx4p9g");
  assert.equal(ch.canonicalUrl, "youtube.com/channel/UC4R23XxZNfeqkrXk6Lx4p9g");
  assert.equal(ch.handle, "UC4R23XxZNfeqkrXk6Lx4p9g");

  const at = normalizeAccountUrl("https://youtube.com/@ChanganColombia/shorts?si=abc", "youtube");
  assert.equal(at.ok, true);
  assert.equal(at.profileUrl, "https://www.youtube.com/@ChanganColombia");
  assert.equal(at.canonicalUrl, "youtube.com/@changancolombia");
  assert.equal(at.handle, "@ChanganColombia");

  const user = normalizeAccountUrl("https://www.youtube.com/user/HYUNDAIMOTOREUROPE", "youtube");
  assert.equal(user.ok, true);
  assert.equal(user.canonicalUrl, "youtube.com/user/hyundaimotoreurope");
  assert.equal(user.handle, "HYUNDAIMOTOREUROPE");

  const custom = normalizeAccountUrl("https://www.youtube.com/bydeurope", "youtube");
  assert.equal(custom.ok, true);
  assert.equal(custom.canonicalUrl, "youtube.com/bydeurope");
  assert.equal(custom.handle, "bydeurope");

  const watch = normalizeAccountUrl("https://www.youtube.com/watch?v=123", "youtube");
  assert.equal(watch.ok, false);
});

test("Rejects platform mismatch and invalid post/reel URLs", () => {
  assert.equal(normalizeAccountUrl("https://www.instagram.com/p/C12345/", "instagram").ok, false);
  assert.equal(normalizeAccountUrl("https://www.facebook.com/AlTayerMotors", "instagram").ok, false);
  assert.equal(normalizeAccountUrl("https://www.tiktok.com/changan", "tiktok").ok, false);
});
