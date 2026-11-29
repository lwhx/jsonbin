import { getJson, putJson, listJsonObjects, requireDataBucket } from "./r2";
import { normalizeEtag } from "./bin-state";
import { base64UrlDecode, base64UrlEncode } from "../lib/crypto";

export type Webhook = {
  id: string;
  name: string;
  url: string;
  secret?: string;
  secretEncryption?: "aes-gcm-v1";
  secretIv?: string;
  secretCiphertext?: string;
  events: string[];
  active: boolean;
  createdAt: string;
  updatedAt: string;
};

/** 对外脱敏后的 Webhook 视图，不暴露明文签名密钥或密文载荷。 */
export type PublicWebhook = {
  id: string;
  name: string;
  url: string;
  secretConfigured: boolean;
  events: string[];
  active: boolean;
  createdAt: string;
  updatedAt: string;
};

export function toPublicWebhook(webhook: Webhook): PublicWebhook {
  return {
    id: webhook.id,
    name: webhook.name,
    url: webhook.url,
    secretConfigured: Boolean(webhook.secretCiphertext || webhook.secret),
    events: webhook.events,
    active: webhook.active,
    createdAt: webhook.createdAt,
    updatedAt: webhook.updatedAt,
  };
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

/** 判断 IPv4 地址是否落入回环、私网、链路本地、CGNAT 或保留网段。 */
function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 192 && b === 0) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a >= 224) return true;
  return false;
}

/** 将 IPv6 字面量严格解析为 8 个 16-bit 段；非法格式返回 null。 */
function parseIpv6Groups(rawHost: string): number[] | null {
  let host = rawHost.replace(/^\[|\]$/g, "").toLowerCase();
  if (!host || host.includes("%")) return null;
  // 处理尾部内嵌 IPv4（如 ::ffff:127.0.0.1）
  const lastColon = host.lastIndexOf(":");
  if (lastColon !== -1 && host.slice(lastColon + 1).includes(".")) {
    const v4Parts = host.slice(lastColon + 1).split(".").map(Number);
    if (v4Parts.length !== 4 || v4Parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return null;
    const hi = ((v4Parts[0] << 8) | v4Parts[1]).toString(16);
    const lo = ((v4Parts[2] << 8) | v4Parts[3]).toString(16);
    host = `${host.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const halves = host.split("::");
  if (halves.length > 2) return null;
  const parseSide = (part: string): number[] | null => {
    if (!part) return [];
    const segs = part.split(":");
    const nums: number[] = [];
    for (const seg of segs) {
      if (!/^[0-9a-f]{1,4}$/.test(seg)) return null;
      nums.push(parseInt(seg, 16));
    }
    return nums;
  };
  const left = parseSide(halves[0]);
  const right = halves.length === 2 ? parseSide(halves[1]) : [];
  if (!left || !right) return null;
  if (halves.length === 1) return left.length === 8 ? left : null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...Array<number>(missing).fill(0), ...right];
}

/** 采用公网白名单校验 IPv6：仅放行常规全局单播 2000::/3，并排除隧道/文档/保留前缀。 */
function isPrivateIpv6(rawHost: string): boolean {
  const g = parseIpv6Groups(rawHost);
  if (!g) return true;
  // 非全局单播（含 ::、::1、IPv4-compatible/mapped、NAT64 64:ff9b::/96、ULA fc00::/7、链路本地 fe80::/10、站点本地 fec0::/10、组播 ff00::/8）一律拒绝
  if ((g[0] & 0xe000) !== 0x2000) return true;
  // 排除 6to4 (2002::/16)
  if (g[0] === 0x2002) return true;
  // 排除 Teredo (2001::/32)、基准测试 (2001:2::/48)、ORCHID (2001:10::/28, 2001:20::/28)、文档 (2001:db8::/32)
  if (g[0] === 0x2001) {
    if (g[1] === 0x0000 || g[1] === 0x0db8) return true;
    if (g[1] === 0x0002 && g[2] === 0x0000) return true;
    if ((g[1] & 0xfff0) === 0x0010 || (g[1] & 0xfff0) === 0x0020) return true;
  }
  return false;
}

/**
 * 校验 Webhook 目标 URL 的安全性，阻断 SSRF、明文协议、凭据 URL 与自调用环路。
 * 仅在显式配置 WEBHOOK_ALLOW_PRIVATE_URLS="1"（本地自动化测试专用）时允许 http/私网地址。
 */
export function isSafeWebhookUrl(rawUrl: string, env: Env): boolean {
  let url: URL;
  try {
    url = new URL(rawUrl.trim());
  } catch {
    return false;
  }
  if (url.username || url.password) return false;
  const allowPrivate = env.WEBHOOK_ALLOW_PRIVATE_URLS === "1";
  if (allowPrivate) {
    return url.protocol === "https:" || url.protocol === "http:";
  }
  if (url.protocol !== "https:") return false;
  if (url.port && url.port !== "443") return false;
  const rawHost = url.hostname.toLowerCase();
  if (!rawHost || rawHost.startsWith(".") || rawHost.includes("..")) return false;
  // 剥离 FQDN 末尾点号（如 localhost. / metadata.google.internal.）后再执行全部黑名单与同源比对
  const host = rawHost.replace(/\.+$/, "");
  if (!host || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) {
    return false;
  }
  if (env.APP_ORIGIN) {
    try {
      const appHost = new URL(env.APP_ORIGIN).hostname.toLowerCase().replace(/\.+$/, "");
      if (appHost === host) return false;
    } catch { /* ignore invalid APP_ORIGIN */ }
  }
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) {
    return !isPrivateIpv4(host);
  }
  if (host.startsWith("[") || host.includes(":")) {
    return !isPrivateIpv6(host);
  }
  // 拒绝纯数字/十六进制短写 IPv4 绕过形式（如 0x7f000001 / 2130706433）
  if (/^(?:0x[0-9a-f]+|\d+)$/i.test(host)) return false;
  return host.includes(".");
}

async function webhookEncryptionKey(env: Env): Promise<CryptoKey | null> {
  if (!env.SESSION_SECRET || env.SESSION_SECRET.length < 32) return null;
  const baseKey = await crypto.subtle.importKey(
    "raw",
    textEncoder.encode(env.SESSION_SECRET),
    { name: "HKDF" },
    false,
    ["deriveKey"],
  );
  return crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: textEncoder.encode("jsonbin/webhook-secret/salt/v1"),
      info: textEncoder.encode("jsonbin/webhook-secret/aes-gcm/v1"),
    },
    baseKey,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

async function protectWebhookSecret(env: Env, id: string, secret: string): Promise<Pick<Webhook, "secret" | "secretEncryption" | "secretIv" | "secretCiphertext">> {
  const key = await webhookEncryptionKey(env);
  if (!key) throw new Error("webhook_encryption_unavailable");
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: textEncoder.encode(`jsonbin/webhook/${id}`) },
    key,
    textEncoder.encode(secret),
  );
  return {
    secretEncryption: "aes-gcm-v1",
    secretIv: base64UrlEncode(iv),
    secretCiphertext: base64UrlEncode(ciphertext),
  };
}

async function resolveWebhookSecret(env: Env, webhook: Webhook): Promise<string | null> {
  if (webhook.secretEncryption === "aes-gcm-v1" && webhook.secretIv && webhook.secretCiphertext) {
    const key = await webhookEncryptionKey(env);
    if (!key) return null;
    try {
      const plaintext = await crypto.subtle.decrypt(
        { name: "AES-GCM", iv: base64UrlDecode(webhook.secretIv), additionalData: textEncoder.encode(`jsonbin/webhook/${webhook.id}`) },
        key,
        base64UrlDecode(webhook.secretCiphertext),
      );
      return textDecoder.decode(plaintext);
    } catch {
      return null;
    }
  }
  return typeof webhook.secret === "string" && webhook.secret ? webhook.secret : null;
}

export type WebhookDelivery = {
  id: string;
  webhookId: string;
  event: string;
  payload: {
    event: string;
    resourceId: string | null;
    actor: { type: string; id: string | null } | null;
    requestId?: string;
    dispatchedAt: string;
    test?: boolean;
  };
  attempts: number;
  maxAttempts: number;
  nextRetryAt: string;
  status: "pending" | "delivered" | "failed";
  lastError?: string;
  lastStatusCode?: number;
  deliveredAt?: string;
  createdAt: string;
};

const metaKey = (id: string) => `webhooks/${id}/meta.json`;
const deliveryKey = (webhookId: string, id: string) => `webhooks/${webhookId}/deliveries/${id}.json`;
/**
 * Sortable delivery ids that order NEWEST FIRST: R2 lists keys lexically
 * ascending, so inverting the timestamp keeps the newest deliveries inside any
 * read window (list cap, sweep pages). Legacy ascending ids keep sorting after
 * every new-format key and remain readable until pruned.
 */
function newDeliveryId(now = Date.now()) {
  return `${String(99999999999999 - now).padStart(14, "0")}-${crypto.randomUUID().slice(0, 8)}`;
}

/** Selectable event groups: every audited action except auth/key administration. */
export const WEBHOOK_EVENT_PATTERNS = [
  "bin.*", "collection.*", "schema.*", "template.*", "system.*",
] as const;

/** Concrete actions selectable in addition to the group wildcards. */
export const WEBHOOK_EVENT_ACTIONS = [
  "bin.created", "bin.updated", "bin.metadata_updated", "bin.version_restored",
  "bin.history_pruned", "bin.history_policy_updated", "bin.history_pin_updated",
  "bin.deleted", "bin.restored", "bin.purged", "bin.expired", "bin.exported", "bin.imported",
  "collection.created", "collection.updated", "collection.deleted", "collection.imported",
  "schema.created", "schema.updated", "schema.deleted", "schema.imported",
  "template.created", "template.updated", "template.deleted", "template.imported",
  "system.settings_updated", "system.exported",
] as const;

const SELECTABLE_EVENTS = new Set<string>([...WEBHOOK_EVENT_PATTERNS, ...WEBHOOK_EVENT_ACTIONS]);
export function isSelectableEvent(value: string): boolean {
  return SELECTABLE_EVENTS.has(value);
}

export function matchesEvent(patterns: string[], action: string): boolean {
  return patterns.some(pattern => pattern === action || pattern.endsWith(".*") && action.startsWith(pattern.slice(0, -1)));
}

export async function listWebhooks(env: Env): Promise<Webhook[]> {
  const items = await listJsonObjects<Webhook>(requireDataBucket(env), "webhooks/");
  return items.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/**
 * KV mirror of the webhook roster for the per-write dispatch path: without it
 * every business mutation pays one R2 LIST plus one GET per hook just to learn
 * whether anyone is subscribed. KV is disposable — management mutations
 * refresh it, a missing or corrupt entry is rebuilt from authoritative R2,
 * and management reads never consult it.
 */
const WEBHOOK_INDEX_KEY = "idx:webhooks";
function isWebhook(value: unknown): value is Webhook {
  return Boolean(value) && typeof value === "object"
    && typeof (value as Webhook).id === "string"
    && typeof (value as Webhook).url === "string"
    && Array.isArray((value as Webhook).events)
    && typeof (value as Webhook).active === "boolean";
}
async function readWebhookIndex(env: Env): Promise<Webhook[] | null> {
  if (!env.CACHE) return null;
  try {
    const raw = await env.CACHE.get(WEBHOOK_INDEX_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed) || !parsed.every(isWebhook)) return null;
    return parsed;
  } catch { return null; }
}
async function refreshWebhookIndex(env: Env): Promise<Webhook[]> {
  const hooks = await listWebhooks(env);
  if (env.CACHE) {
    // 派生 KV 索引绝不写入明文 secret，仅保留非删除记录及加密后的密钥字段
    const sanitized = hooks
      .filter(hook => !("deletedAt" in hook))
      .map(({ secret: _plain, ...rest }) => rest);
    await env.CACHE.put(WEBHOOK_INDEX_KEY, JSON.stringify(sanitized),
      { expirationTtl: 7 * 86400 }).catch(() => {});
  }
  return hooks;
}
/** Roster for dispatch: the KV mirror when valid, R2 (and then cached) otherwise. */
async function dispatchRoster(env: Env): Promise<Webhook[]> {
  return (await readWebhookIndex(env)) ?? refreshWebhookIndex(env);
}

export async function getWebhook(env: Env, id: string): Promise<{ webhook: Webhook; etag: string } | null> {
  const stored = await getJson<Webhook>(requireDataBucket(env), metaKey(id));
  if (!stored) return null;
  return { webhook: stored.value, etag: stored.etag };
}

export type WebhookInput = {
  name: string;
  url: string;
  secret: string;
  events: string[];
  active?: boolean;
};

export async function createWebhook(env: Env, input: WebhookInput): Promise<Webhook> {
  if (!isSafeWebhookUrl(input.url, env)) throw new Error("unsafe_webhook_url");
  const bucket = requireDataBucket(env);
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  const protectedSecret = await protectWebhookSecret(env, id, input.secret);
  const webhook: Webhook = { id, name: input.name.trim(), url: input.url.trim(), ...protectedSecret,
    events: Array.from(new Set(input.events)), active: input.active ?? true, createdAt: now, updatedAt: now };
  const created = await putJson(bucket, metaKey(id), webhook, { onlyIf: { etagDoesNotMatch: "*" } });
  if (!created) throw new Error("webhook_conflict");
  await refreshWebhookIndex(env);
  return webhook;
}

export async function updateWebhook(env: Env, id: string, input: Partial<WebhookInput>, expectedEtag: string): Promise<Webhook | null> {
  if (input.url !== undefined && !isSafeWebhookUrl(input.url, env)) throw new Error("unsafe_webhook_url");
  const bucket = requireDataBucket(env);
  const current = await getWebhook(env, id);
  if (!current) return null;
  if (normalizeEtag(current.etag) !== normalizeEtag(expectedEtag)) throw new Error("etag_conflict");
  let secretFields: Partial<Webhook> = {};
  if (input.secret !== undefined && input.secret !== "") {
    const protectedSecret = await protectWebhookSecret(env, id, input.secret);
    secretFields = { secret: undefined, secretEncryption: undefined, secretIv: undefined, secretCiphertext: undefined, ...protectedSecret };
  }
  const next: Webhook = {
    ...current.webhook,
    ...(input.name !== undefined ? { name: input.name.trim() } : {}),
    ...(input.url !== undefined ? { url: input.url.trim() } : {}),
    ...secretFields,
    ...(input.events !== undefined ? { events: Array.from(new Set(input.events)) } : {}),
    ...(input.active !== undefined ? { active: input.active } : {}),
    updatedAt: new Date().toISOString(),
  };
  if (next.secret === undefined) delete next.secret;
  const written = await putJson(bucket, metaKey(id), next, { onlyIf: { etagMatches: normalizeEtag(current.etag) } });
  if (!written) throw new Error("etag_conflict");
  await refreshWebhookIndex(env);
  return next;
}

export async function deleteWebhook(env: Env, id: string, expectedEtag: string): Promise<boolean> {
  const bucket = requireDataBucket(env);
  const current = await getWebhook(env, id);
  if (!current) return false;
  if (normalizeEtag(current.etag) !== normalizeEtag(expectedEtag)) throw new Error("etag_conflict");
  // CAS tombstone claim first so a concurrent edit cannot resurrect the hook.
  const tombstoned = await putJson(bucket, metaKey(id), { ...current.webhook, active: false, deletedAt: new Date().toISOString() },
    { onlyIf: { etagMatches: normalizeEtag(current.etag) } });
  if (!tombstoned) throw new Error("etag_conflict");
  let cursor: string | undefined;
  do {
    const page = await bucket.list({ prefix: `webhooks/${id}/deliveries/`, cursor });
    if (page.objects.length) await bucket.delete(page.objects.map(o => o.key));
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  await bucket.delete(metaKey(id));
  await refreshWebhookIndex(env);
  return true;
}

export async function listDeliveries(env: Env, webhookId: string, limit = 20): Promise<WebhookDelivery[]> {
  const bucket = requireDataBucket(env);
  const items: WebhookDelivery[] = [];
  let cursor: string | undefined;
  do {
    const page = await bucket.list({ prefix: `webhooks/${webhookId}/deliveries/`, cursor, limit: 100 });
    // One bounded round per page replaces a serial GET chain; new-format ids
    // already list newest-first, so early pages carry the visible window.
    const batch = await Promise.all(page.objects.map(object => getJson<WebhookDelivery>(bucket, object.key)));
    for (const stored of batch) if (stored) items.push(stored.value);
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor && items.length < 500);
  return items.sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, limit);
}

/** Backoff schedule for retries; the first retry is soon enough for quick recovery. */
const RETRY_DELAYS_MS = [10_000, 60_000, 600_000, 3_600_000, 21_600_000];
const DELIVERY_TIMEOUT_MS = 5_000;
const encoder = new TextEncoder();

/** GitHub-style hex HMAC: receivers verify sha256=HMAC(secret, "<timestamp>.<body>"). */
async function signDelivery(secret: string, timestamp: string, body: string) {
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(`${timestamp}.${body}`));
  return [...new Uint8Array(signature)].map(byte => byte.toString(16).padStart(2, "0")).join("");
}

async function attemptDelivery(env: Env, delivery: WebhookDelivery, webhook: Webhook, expectedEtag?: string): Promise<WebhookDelivery> {
  const bucket = requireDataBucket(env);
  const body = JSON.stringify({ ...delivery.payload, deliveryId: delivery.id, attempts: delivery.attempts + 1, webhook: { id: webhook.id, name: webhook.name } });
  const timestamp = new Date().toISOString();
  let statusCode: number | null = null;
  let error: string | undefined;
  let permanentReject = false;

  if (!isSafeWebhookUrl(webhook.url, env)) {
    error = "unsafe_url";
    permanentReject = true;
  } else {
    let secret = await resolveWebhookSecret(env, webhook);
    if (!secret) {
      // KV 索引可能只含脱敏副本（历史未加密记录），回退从权威 R2 读取
      const authoritative = await getWebhook(env, webhook.id);
      secret = authoritative ? await resolveWebhookSecret(env, authoritative.webhook) : null;
    }
    if (!secret) {
      error = "secret_unavailable";
      permanentReject = true;
    } else {
      const signature = await signDelivery(secret, timestamp, body);
      try {
        const response = await fetch(webhook.url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json; charset=utf-8",
            "User-Agent": "JSONBin-Webhook/1.0",
            "X-JSONBin-Event": delivery.event,
            "X-JSONBin-Delivery": delivery.id,
            "X-JSONBin-Timestamp": timestamp,
            "X-JSONBin-Signature": `sha256=${signature}`,
          },
          body,
          redirect: "manual",
          signal: AbortSignal.timeout(DELIVERY_TIMEOUT_MS),
        });
        statusCode = response.status;
        if (!response.ok) error = `http_${response.status}`;
      } catch (caught) {
        error = caught instanceof Error ? (caught.name === "TimeoutError" ? "timeout" : "network_error") : "network_error";
      }
    }
  }

  const attempts = delivery.attempts + 1;
  const next: WebhookDelivery = { ...delivery, attempts, lastStatusCode: statusCode ?? undefined, lastError: error };
  if (!error) {
    next.status = "delivered";
    next.deliveredAt = new Date().toISOString();
  } else if (permanentReject || attempts >= delivery.maxAttempts) {
    next.status = "failed";
  } else {
    next.nextRetryAt = new Date(Date.now() + RETRY_DELAYS_MS[Math.min(attempts - 1, RETRY_DELAYS_MS.length - 1)]).toISOString();
  }
  const written = expectedEtag
    ? await putJson(bucket, deliveryKey(delivery.webhookId, delivery.id), next, { onlyIf: { etagMatches: normalizeEtag(expectedEtag) } })
    : await putJson(bucket, deliveryKey(delivery.webhookId, delivery.id), next);
  if (expectedEtag && !written) {
    // A concurrent attempt already advanced this delivery. Its newer attempt
    // counter, status and backoff schedule must never be rolled back by this
    // stale write: adopt whatever is canonical now (at-least-once delivery
    // makes the duplicate HTTP call acceptable; state regression is not).
    const latest = await getJson<WebhookDelivery>(bucket, deliveryKey(delivery.webhookId, delivery.id));
    return latest ? latest.value : next;
  }
  return next;
}

/** Queue and best-effort deliver an event to every matching active webhook. */
export async function dispatchWebhooks(env: Env, event: {
  action: string;
  resourceId: string | null;
  actor?: { type: string; id: string | null } | null;
  requestId?: string;
  test?: { webhookId: string };
}): Promise<void> {
  try {
    const webhooks = await dispatchRoster(env);
    // Explicit test deliveries target one hook regardless of its active flag;
    // real events require an active hook with a matching subscription.
    const targets = webhooks.filter(hook => !("deletedAt" in hook) &&
      (event.test ? hook.id === event.test.webhookId : hook.active && matchesEvent(hook.events, event.action)));
    const bucket = requireDataBucket(env);
    const now = new Date();
    for (const hook of targets) {
      const delivery: WebhookDelivery = {
        id: newDeliveryId(now.getTime()),
        webhookId: hook.id,
        event: event.action,
        payload: {
          event: event.action,
          resourceId: event.resourceId,
          actor: event.actor ?? null,
          ...(event.requestId ? { requestId: event.requestId } : {}),
          dispatchedAt: now.toISOString(),
          ...(event.test ? { test: true } : {}),
        },
        attempts: 0,
        maxAttempts: RETRY_DELAYS_MS.length + 1,
        nextRetryAt: now.toISOString(),
        status: "pending",
        createdAt: now.toISOString(),
      };
      // Persist first: even if this isolate dies, Cron retries the delivery.
      const stored = await putJson(bucket, deliveryKey(hook.id, delivery.id), delivery);
      await attemptDelivery(env, delivery, hook, stored?.httpEtag).catch(() => {});
    }
  } catch {
    console.error("webhook_dispatch_failed");
  }
}

/** Cron sweep: retry due pending deliveries and prune resolved records. */
export async function sweepWebhookDeliveries(env: Env, now = Date.now()): Promise<{ retried: number; pruned: number }> {
  const bucket = requireDataBucket(env);
  const result = { retried: 0, pruned: 0 };
  const webhooks = new Map<string, Webhook>();
  let cursor: string | undefined;
  do {
    const page = await bucket.list({ prefix: "webhooks/", cursor, limit: 1000 });
    const metaKeys = page.objects.filter(o => o.key.endsWith("/meta.json"));
    for (const object of metaKeys) {
      const stored = await getJson<Webhook & { deletedAt?: string }>(bucket, object.key);
      if (stored && !stored.value.deletedAt) webhooks.set(stored.value.id, stored.value);
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);

  for (const hook of webhooks.values()) {
    // Pausing a hook silences all outbound traffic, not just new events:
    // due pending deliveries wait until the hook is resumed (their schedule
    // and attempt count are preserved). Pruning is cleanup and continues.
    const paused = !hook.active;
    let deliveryCursor: string | undefined;
    do {
      const page = await bucket.list({ prefix: `webhooks/${hook.id}/deliveries/`, cursor: deliveryCursor, limit: 100 });
      for (const object of page.objects) {
        const stored = await getJson<WebhookDelivery>(bucket, object.key);
        if (!stored) continue;
        const delivery = stored.value;
        if (delivery.status === "pending" && !paused && Date.parse(delivery.nextRetryAt) <= now) {
          await attemptDelivery(env, delivery, hook, stored.etag).catch(() => {});
          result.retried++;
        } else if (delivery.status !== "pending" && Date.parse(delivery.createdAt) < now - 24 * 3600_000) {
          await bucket.delete(object.key);
          result.pruned++;
        }
      }
      deliveryCursor = page.truncated ? page.cursor : undefined;
    } while (deliveryCursor);
  }
  return result;
}
