import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  isProfileBusyLaunchError,
  isProfileLocked,
  openBrowserSession,
} from "../../src/core/browser.ts";
import { createYouTubeScraper } from "../../src/platforms/youtube/scraper.ts";

function makeFakeContext() {
  let closeCalls = 0;
  const page = {
    url: () => "about:blank",
    setDefaultTimeout: () => {},
    bringToFront: async () => {},
  };
  return {
    get closeCalls() {
      return closeCalls;
    },
    context: {
      pages: () => [page],
      newPage: async () => page,
      close: async () => {
        closeCalls += 1;
      },
    },
    page,
  };
}

test("isProfileBusyLaunchError recognizes Windows existing-session errors and ignores config errors", () => {
  assert.equal(
    isProfileBusyLaunchError(
      new Error(
        "browserType.launchPersistentContext: Target page, context or browser has been closed\n"
        + "[pid=13964][out] еỰд\n"
        + "<process did exit: exitCode=0, signal=null>",
      ),
    ),
    true,
  );
  assert.equal(isProfileBusyLaunchError(new Error("Opening in existing browser session.")), true);
  assert.equal(isProfileBusyLaunchError(new Error("正在现有的浏览器会话中打开")), true);
  assert.equal(isProfileBusyLaunchError(new Error("Failed to create ProcessSingleton")), true);

  assert.equal(isProfileBusyLaunchError(new Error("spawn chrome.exe ENOENT")), false);
  assert.equal(
    isProfileBusyLaunchError(
      new Error("Target page, context or browser has been closed\nMissing X server or $DISPLAY"),
    ),
    false,
  );
  assert.equal(isProfileBusyLaunchError(new Error("Executable doesn't exist at /bad/chrome")), false);
});

test("openBrowserSession waits for lock, retries busy launch error, passes --disable-background-mode, and waits on close", async () => {
  const sleeps: number[] = [];
  const fake = makeFakeContext();
  let lockChecks = 0;
  let launchAttempts = 0;
  let capturedArgs: string[] = [];

  const chromium = {
    launchPersistentContext: async (_dir: string, options: any) => {
      launchAttempts += 1;
      capturedArgs = options.args;
      if (launchAttempts <= 2) {
        throw new Error("browserType.launchPersistentContext: Target page, context or browser has been closed");
      }
      return fake.context;
    },
  } as any;

  const session = await openBrowserSession(
    chromium,
    {
      browserMode: "playwright",
      userDataDir: "/tmp/fake-profile",
      executablePath: "/fake/chrome",
    },
    {
      cdpLabel: "X",
      retryDelaysMs: [100, 200, 300],
      closeSettleMs: 50,
      lockWaitTimeoutMs: 500,
      closeLockWaitTimeoutMs: 500,
      lockPollMs: 10,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      checkLocked: async () => {
        lockChecks += 1;
        // First pre-launch check reports locked, subsequent checks report unlocked.
        return lockChecks === 1;
      },
    },
  );

  assert.equal(launchAttempts, 3);
  assert.ok(capturedArgs.includes("--disable-background-mode"));
  assert.ok(sleeps.includes(100));
  assert.ok(sleeps.includes(200));

  await session.close();
  await session.close();
  assert.equal(fake.closeCalls, 1, "close() 应幂等");
  assert.ok(sleeps.includes(50), "close() 后应等待冷却时间");
});

test("openBrowserSession fails fast on permanent launch error without retrying", async () => {
  let launchAttempts = 0;
  const chromium = {
    launchPersistentContext: async () => {
      launchAttempts += 1;
      throw new Error("spawn /missing/chrome ENOENT");
    },
  } as any;

  await assert.rejects(
    () =>
      openBrowserSession(
        chromium,
        { browserMode: "playwright", userDataDir: "/tmp/fake-profile", executablePath: "/missing/chrome" },
        {
          retryDelaysMs: [100, 200],
          sleep: async () => {},
          checkLocked: async () => false,
        },
      ),
    /ENOENT/,
  );
  assert.equal(launchAttempts, 1);
});

test("isProfileLocked inspects SingletonLock PID liveness on Unix", async () => {
  if (process.platform === "win32") return;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "changan-profile-lock-"));
  try {
    assert.equal(await isProfileLocked(dir), false);

    // Live PID (current process) -> locked
    const lockPath = path.join(dir, "SingletonLock");
    fs.symlinkSync(`localhost-${process.pid}`, lockPath);
    assert.equal(await isProfileLocked(dir), true);

    // Stale PID -> unlocked
    fs.unlinkSync(lockPath);
    fs.symlinkSync("localhost-999999999", lockPath);
    assert.equal(await isProfileLocked(dir), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("createYouTubeScraper only requires upfront browser in YOUTUBE_HTTP_MODE=browser", () => {
  const prev = process.env.YOUTUBE_HTTP_MODE;
  try {
    delete process.env.YOUTUBE_HTTP_MODE;
    assert.equal(createYouTubeScraper().requiresBrowser, false);

    process.env.YOUTUBE_HTTP_MODE = "auto";
    assert.equal(createYouTubeScraper().requiresBrowser, false);

    process.env.YOUTUBE_HTTP_MODE = "http";
    assert.equal(createYouTubeScraper().requiresBrowser, false);

    process.env.YOUTUBE_HTTP_MODE = "browser";
    assert.equal(createYouTubeScraper().requiresBrowser, true);
  } finally {
    if (prev === undefined) delete process.env.YOUTUBE_HTTP_MODE;
    else process.env.YOUTUBE_HTTP_MODE = prev;
  }
});
