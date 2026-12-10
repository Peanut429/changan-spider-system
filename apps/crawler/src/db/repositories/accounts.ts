import { and, eq, or, sql } from "drizzle-orm";
import { normalizeAccountUrl } from "@changan/db/account-url";
import type { Database } from "../factory.ts";
import { socialAccounts } from "../schema.ts";
import { nowTsMs } from "../../core/db-time.ts";
import { prefixedId } from "../../core/id.ts";
import { textOrNull } from "../../core/coerce.ts";

/**
 * 把平台侧真实 ID 缓存到 social_accounts：
 *   external_account_id = TikTok user_id
 *   metadata_json.tiktok = { userId, secUid, resolvedAt }
 * 下次抓取直接读，不再调「用户名 → sec_user_id」的付费接口。
 */
export async function saveTikTokIdentity(
  db: Database,
  { platformId, handle, userId, secUid }: { platformId: string; handle: string; userId?: string; secUid: string },
): Promise<void> {
  const now = nowTsMs();
  const cached = JSON.stringify({
    userId: userId || "",
    secUid,
    resolvedAt: new Date(now).toISOString(),
  });
  const values: Record<string, any> = {
    metadataJson: sql`coalesce(${socialAccounts.metadataJson}, '{}'::jsonb) || jsonb_build_object('tiktok', ${cached}::jsonb)`,
    updatedTsMs: now,
  };
  if (userId) values.externalAccountId = userId;

  await db
    .update(socialAccounts)
    .set(values)
    .where(and(
      eq(socialAccounts.platformId, platformId),
      eq(socialAccounts.handle, handle),
    ));
}

export async function ensureAccount(db: Database, platformId: string, row: any): Promise<string> {
  const now = nowTsMs();
  const rawHandle = String(row.account || row.handle || row.username || "").trim();
  if (!rawHandle) throw new Error("账号行缺少 account 字段");

  const rawProfileUrl = String(row.profileUrl || row.link || row.url || "").trim();
  const norm = rawProfileUrl ? normalizeAccountUrl(rawProfileUrl) : null;
  const canonicalUrl = norm?.ok ? norm.canonicalUrl : null;
  const profileUrl = norm?.ok ? norm.profileUrl : (rawProfileUrl || `unknown:${rawHandle}`);
  const handle = norm?.ok ? norm.handle : rawHandle;

  // 先按规范化链接或 handle 命中已有账号，避免重复建号
  const lookupCondition = canonicalUrl
    ? and(
        eq(socialAccounts.platformId, platformId),
        or(
          eq(socialAccounts.canonicalUrl, canonicalUrl),
          eq(socialAccounts.handle, rawHandle),
          eq(socialAccounts.handle, handle),
        ),
      )
    : and(
        eq(socialAccounts.platformId, platformId),
        eq(socialAccounts.handle, rawHandle),
      );

  const existing = await db
    .select({ id: socialAccounts.id })
    .from(socialAccounts)
    .where(lookupCondition)
    .limit(1);

  if (existing[0]?.id) return existing[0].id;

  const inserted = await db
    .insert(socialAccounts)
    .values({
      id: prefixedId("account"),
      platformId,
      handle,
      displayName: textOrNull(row.displayName || row.channel || rawHandle),
      profileUrl,
      canonicalUrl,
      externalAccountId: textOrNull(row.externalAccountId || row.channelId || row.tikhubUserId),
      active: true,
      metadataJson: {
        source: "scrape_result",
      },
      createdTsMs: now,
      updatedTsMs: now,
    })
    .onConflictDoNothing()
    .returning({ id: socialAccounts.id });

  if (inserted[0]?.id) return inserted[0].id;

  const retryExisting = await db
    .select({ id: socialAccounts.id })
    .from(socialAccounts)
    .where(lookupCondition)
    .limit(1);

  if (!retryExisting[0]?.id) {
    throw new Error(`未找到已存在账号：platformId=${platformId} handle=${handle}`);
  }
  return retryExisting[0].id;
}
