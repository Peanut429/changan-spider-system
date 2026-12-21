import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import type { BrowserType } from "playwright";

const defaultChromeExecutable = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const DEFAULT_LAUNCH_RETRY_DELAYS_MS = [2000, 3000, 5000, 5000];
const DEFAULT_LOCK_POLL_MS = 250;

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 判断 launchPersistentContext 报错是否属于「Chrome profile 目录暂被占用 / 刚关闭尚未释放」的可重试错误。
 * 典型表现（Windows 中文 Chrome）：
 *   Target page, context or browser has been closed
 *   [out] 正在现有的浏览器会话中打开（GBK 乱码） / Opening in existing browser session
 *   <process did exit: exitCode=0>
 */
export function isProfileBusyLaunchError(error: unknown): boolean {
  const message = String((error as any)?.message || error || "");
  if (!message) return false;
  if (/ENOENT|Missing X server|cannot open display|Executable doesn't exist/i.test(message)) {
    return false;
  }
  return (
    /Target page, context or browser has been closed/i.test(message)
    || /Browser has been closed/i.test(message)
    || /Opening in existing browser session/i.test(message)
    || message.includes("正在现有的浏览器会话中打开")
    || /ProcessSingleton|SingletonLock|profile appears to be in use/i.test(message)
  );
}

/**
 * 检测 Chrome user-data-dir 当前是否仍被活跃进程锁住：
 * - Windows：Chrome 对 `<userDataDir>/lockfile` 持有独占锁（FILE_FLAG_DELETE_ON_CLOSE），打开 r+ 会报 EBUSY/EPERM/EACCES。
 * - macOS/Linux：Chrome 创建 `<userDataDir>/SingletonLock` 软链指向 `<host>-<pid>`，校验该 pid 是否仍存活。
 */
export async function isProfileLocked(
  userDataDir: string,
  platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
  if (!userDataDir) return false;

  if (platform === "win32") {
    const lockPath = path.join(userDataDir, "lockfile");
    let handle: fs.promises.FileHandle | null = null;
    try {
      handle = await fs.promises.open(lockPath, "r+");
      return false;
    } catch (error: any) {
      if (error?.code === "ENOENT") return false;
      if (error?.code === "EBUSY" || error?.code === "EPERM" || error?.code === "EACCES") {
        return true;
      }
      return false;
    } finally {
      await handle?.close().catch(() => {});
    }
  }

  const singletonLock = path.join(userDataDir, "SingletonLock");
  try {
    const target = await fs.promises.readlink(singletonLock);
    const match = /-(\d+)$/.exec(target);
    if (!match) return false;
    const pid = Number(match[1]);
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch (killErr: any) {
      if (killErr?.code === "EPERM") return true;
      return false;
    }
  } catch {
    return false;
  }
}

export async function waitForProfileUnlock(
  userDataDir: string,
  options: {
    timeoutMs?: number;
    pollMs?: number;
    minDelayMs?: number;
    postUnlockDelayMs?: number;
    sleep?: (ms: number) => Promise<void>;
    checkLocked?: (dir: string) => Promise<boolean>;
  } = {},
): Promise<{ unlocked: boolean; waitedForLock: boolean }> {
  const sleep = options.sleep ?? defaultSleep;
  const checkLocked = options.checkLocked ?? isProfileLocked;
  const timeoutMs = options.timeoutMs ?? (process.platform === "win32" ? 6000 : 2500);
  const pollMs = options.pollMs ?? DEFAULT_LOCK_POLL_MS;
  const minDelayMs = options.minDelayMs ?? 0;
  const postUnlockDelayMs = options.postUnlockDelayMs ?? (process.platform === "win32" ? 400 : 100);

  if (minDelayMs > 0) {
    await sleep(minDelayMs);
  }
  if (!userDataDir) {
    return { unlocked: true, waitedForLock: false };
  }

  let waitedForLock = false;
  const deadline = Date.now() + Math.max(0, timeoutMs);
  while (true) {
    const locked = await checkLocked(userDataDir);
    if (!locked) {
      if (waitedForLock && postUnlockDelayMs > 0) {
        await sleep(postUnlockDelayMs);
      }
      return { unlocked: true, waitedForLock };
    }
    waitedForLock = true;
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      return { unlocked: false, waitedForLock };
    }
    await sleep(Math.min(pollMs, remaining));
  }
}

/**
 * 6 个平台共享一个 Chrome profile（user data dir）：
 *   1) 平台独立 env  `${PLATFORM}_USER_DATA_DIR`（一般用不到）
 *   2) 通用 env  `SOCIAL_BROWSER_USER_DATA_DIR`
 *   3) 兜底  `~/.mavis/changan-chrome-profile`
 *
 * 共享 profile 的目的：很多平台支持 Google 登录，一次登录 6 个平台都能用。
 * 6 个平台用各自的 `defaultBrowserOptions` 调用，但读同一个 env / 兜底路径。
 */
const FALLBACK_USER_DATA_DIR = path.join(os.homedir(), ".mavis", "changan-chrome-profile");

export function sharedUserDataDir(envPrefix: string): string {
  return process.env[`${envPrefix}_USER_DATA_DIR`]
    || process.env.SOCIAL_BROWSER_USER_DATA_DIR
    || FALLBACK_USER_DATA_DIR;
}

export function defaultBrowserOptions(workspace, profileName, envPrefix) {
  return {
    browserMode: process.env[`${envPrefix}_BROWSER_MODE`] || process.env.SOCIAL_BROWSER_MODE || "playwright",
    userDataDir: sharedUserDataDir(envPrefix),
    profileDirectory: process.env[`${envPrefix}_BROWSER_PROFILE_DIRECTORY`] || process.env.SOCIAL_BROWSER_PROFILE_DIRECTORY || "",
    executablePath: process.env[`${envPrefix}_BROWSER_EXECUTABLE`] || process.env.SOCIAL_BROWSER_EXECUTABLE || "",
    loginOnly: false,
  };
}

export function expandHome(input) {
  return String(input || "").replace(/^~(?=\/|$)/, process.env.HOME || "");
}

export function browserUsageLines(profileName) {
  return [
    "  --browser-mode <模式>  playwright 或 cdp，默认 playwright",
    "  --user-data-dir <目录> Playwright 用户目录，默认 work/playwright-social-profile",
    "  --browser-profile-directory <目录名> Playwright/Chrome 使用的 profile 目录，例如 Profile 2",
    "  --browser-executable <路径> Playwright 控制的浏览器可执行文件，默认自动使用本机 Chrome 作为兜底",
    "  --login-only           只打开 Playwright 浏览器用于登录，不抓取数据",
  ];
}

export function validateBrowserMode(args) {
  if (!["playwright", "cdp"].includes(args.browserMode)) {
    throw new Error("--browser-mode 只能是 playwright 或 cdp");
  }
}

export type OpenBrowserSessionOptions = {
  cdpLabel?: string;
  pageUrlPattern?: RegExp | null;
  preferNewPage?: boolean;
  retryDelaysMs?: number[];
  lockWaitTimeoutMs?: number;
  closeSettleMs?: number;
  closeLockWaitTimeoutMs?: number;
  lockPollMs?: number;
  sleep?: (ms: number) => Promise<void>;
  checkLocked?: (dir: string) => Promise<boolean>;
};

export async function openBrowserSession(
  chromium: BrowserType,
  args,
  {
    cdpLabel = "Chrome",
    pageUrlPattern = null,
    preferNewPage = false,
    retryDelaysMs = DEFAULT_LAUNCH_RETRY_DELAYS_MS,
    lockWaitTimeoutMs = process.platform === "win32" ? 6000 : 2500,
    closeSettleMs = process.platform === "win32" ? 800 : 200,
    closeLockWaitTimeoutMs = process.platform === "win32" ? 6000 : 2500,
    lockPollMs = DEFAULT_LOCK_POLL_MS,
    sleep = defaultSleep,
    checkLocked = isProfileLocked,
  }: OpenBrowserSessionOptions = {},
) {
  if (args.browserMode === "cdp") {
    try {
      const cdp = args.cdp.replace(/\/$/, "");
      const check = await fetch(`${cdp}/json/version`, { signal: AbortSignal.timeout(3000) });
      if (!check.ok) throw new Error(`HTTP ${check.status}`);
      const browser = await chromium.connectOverCDP(args.cdp);
      const context = browser.contexts()[0] || await browser.newContext();
      const pages = context.pages();
      const page = preferNewPage
        ? await context.newPage()
        : ((pageUrlPattern ? pages.find((p) => pageUrlPattern.test(p.url())) : null) || pages[0] || await context.newPage());
      page.setDefaultTimeout(args.waitTimeoutMs || 45000);
      await page.bringToFront().catch(() => {});
      return { page, close: () => browser.close().catch(() => {}) };
    } catch (error) {
      throw new Error([
        `无法连接到 ${cdpLabel}：${args.cdp}。`,
        "默认建议使用 Playwright 隔离浏览器：先运行对应脚本的 --login-only 登录，再运行抓取。",
        `原始错误：${error.message}`,
      ].join("\n"));
    }
  }

  const launchOptions: Record<string, any> = {
    headless: false,
    viewport: null,
    args: [
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-blink-features=AutomationControlled",
      "--disable-background-mode",
    ],
  };
  if (args.profileDirectory) {
    launchOptions.args.push(`--profile-directory=${args.profileDirectory}`);
  }
  if (args.executablePath) {
    launchOptions.executablePath = args.executablePath;
  } else if (fs.existsSync(defaultChromeExecutable)) {
    launchOptions.executablePath = defaultChromeExecutable;
  }

  const postUnlockDelayMs = process.platform === "win32" ? 400 : 100;
  if (args.userDataDir) {
    const preWait = await waitForProfileUnlock(args.userDataDir, {
      timeoutMs: lockWaitTimeoutMs,
      pollMs: lockPollMs,
      minDelayMs: 0,
      postUnlockDelayMs,
      sleep,
      checkLocked,
    });
    if (preWait.waitedForLock) {
      console.warn(
        preWait.unlocked
          ? `[browser] ${cdpLabel} 检测到前序 Chrome 正在释放 profile 锁，已等待释放完成后继续启动`
          : `[browser] ${cdpLabel} 等待 profile 锁释放超时（${lockWaitTimeoutMs}ms），继续尝试启动`,
      );
    }
  }

  let context: Awaited<ReturnType<BrowserType["launchPersistentContext"]>> | null = null;
  let lastError: unknown = null;
  for (let attempt = 0; attempt <= retryDelaysMs.length; attempt += 1) {
    try {
      context = await chromium.launchPersistentContext(args.userDataDir, launchOptions);
      break;
    } catch (error) {
      lastError = error;
      if (attempt >= retryDelaysMs.length || !isProfileBusyLaunchError(error)) {
        throw error;
      }
      const delayMs = retryDelaysMs[attempt]!;
      console.warn(
        `[browser] 启动 ${cdpLabel} 遇到 profile 占用/会话未释放，${delayMs}ms 后重试（第 ${attempt + 1}/${retryDelaysMs.length} 次重试）`,
      );
      await sleep(delayMs);
      if (args.userDataDir) {
        await waitForProfileUnlock(args.userDataDir, {
          timeoutMs: lockWaitTimeoutMs,
          pollMs: lockPollMs,
          minDelayMs: 0,
          postUnlockDelayMs,
          sleep,
          checkLocked,
        });
      }
    }
  }
  if (!context) throw lastError;

  const pages = context.pages();
  const page = preferNewPage
    ? await context.newPage()
    : ((pageUrlPattern ? pages.find((p) => pageUrlPattern.test(p.url())) : null) || pages[0] || await context.newPage());
  page.setDefaultTimeout(args.waitTimeoutMs || 45000);
  await page.bringToFront().catch(() => {});

  let closed = false;
  return {
    page,
    close: async () => {
      if (closed) return;
      closed = true;
      await context.close().catch(() => {});
      await waitForProfileUnlock(args.userDataDir, {
        timeoutMs: closeLockWaitTimeoutMs,
        pollMs: lockPollMs,
        minDelayMs: closeSettleMs,
        postUnlockDelayMs,
        sleep,
        checkLocked,
      });
    },
  };
}

export async function waitForManualLogin(page, args, { platform, startUrl }) {
  await page.goto(startUrl, { waitUntil: "domcontentloaded", timeout: args.waitTimeoutMs || 45000 }).catch(() => {});
  console.log("");
  console.log(`${platform} Playwright 登录窗口已打开。`);
  console.log(`登录状态会保存到：${args.userDataDir}`);
  console.log("登录完成后，在终端按 Ctrl+C 关闭登录窗口。之后再运行正式抓取命令。");
  await new Promise(() => {});
}
