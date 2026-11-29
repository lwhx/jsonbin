import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import type { Context } from "hono";
import { SystemError } from "../../shared/system";
import {
  base64UrlDecode,
  base64UrlEncode,
  hmacSign,
  timingSafeEqualBase64Url,
} from "../lib/crypto";

const COOKIE_NAME = "jsonbin_session";
const SESSION_TTL_SECONDS = 60 * 60 * 24 * 14;
const REVOKED_SESSION_PREFIX = "revoked:session:";

export type SessionUser = {
  id: string;
  username: string;
  provider: "password" | "github";
};

type SessionPayload = SessionUser & {
  exp: number;
  jti?: string;
  cred?: string;
};

/** 派生当前密码凭据版本指纹，管理员修改用户名或密码后旧会话自动失效。 */
async function passwordCredentialFingerprint(env: Env): Promise<string | null> {
  if (!env.SESSION_SECRET || !env.ADMIN_USERNAME || !env.ADMIN_PASSWORD) return null;
  return hmacSign(env.SESSION_SECRET, `password-cred/v1\0${env.ADMIN_USERNAME}\0${env.ADMIN_PASSWORD}`);
}

type JsonBinContextEnv = { Bindings: Env };

export function sessionConfigured(env: Env) {
  return typeof env.SESSION_SECRET === 'string' && env.SESSION_SECRET.length >= 32;
}

function sessionSecret<T extends JsonBinContextEnv>(c: Context<T>) {
  const secret = c.env.SESSION_SECRET;
  if (!secret || secret.length < 32) {
    throw new SystemError(503, "session_not_configured");
  }
  return secret;
}

export async function issueSession<T extends JsonBinContextEnv>(
  c: Context<T>,
  user: SessionUser,
) {
  const cred = user.provider === "password" ? (await passwordCredentialFingerprint(c.env)) ?? undefined : undefined;
  const payload: SessionPayload = {
    ...user,
    exp: Math.floor(Date.now() / 1000) + SESSION_TTL_SECONDS,
    jti: crypto.randomUUID(),
    ...(cred ? { cred } : {}),
  };

  const encodedPayload = base64UrlEncode(JSON.stringify(payload));
  const signature = await hmacSign(sessionSecret(c), encodedPayload);
  const token = `${encodedPayload}.${signature}`;

  setCookie(c, COOKIE_NAME, token, {
    httpOnly: true,
    secure: new URL(c.req.url).protocol === "https:",
    sameSite: "Lax",
    path: "/",
    maxAge: SESSION_TTL_SECONDS,
  });
}

async function parseVerifiedPayload<T extends JsonBinContextEnv>(c: Context<T>): Promise<SessionPayload | null> {
  if (!sessionConfigured(c.env)) return null;
  const token = getCookie(c, COOKIE_NAME);
  if (!token || token.length > 4096) return null;
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [encodedPayload, signature] = parts;
  if (!/^[A-Za-z0-9_-]+$/.test(encodedPayload) || !/^[A-Za-z0-9_-]{43}$/.test(signature)) return null;
  const bytes = base64UrlDecode(encodedPayload);
  if (base64UrlEncode(bytes) !== encodedPayload || base64UrlEncode(base64UrlDecode(signature)) !== signature) return null;
  const expected = await hmacSign(sessionSecret(c), encodedPayload);
  if (!await timingSafeEqualBase64Url(signature, expected)) return null;
  const json = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes);
  const payload = JSON.parse(json) as SessionPayload;
  if (!payload || typeof payload !== 'object' ||
    typeof payload.id !== 'string' || !payload.id || payload.id.length > 128 ||
    typeof payload.username !== 'string' || !payload.username || payload.username.length > 128 ||
    !['password', 'github'].includes(payload.provider) ||
    !Number.isSafeInteger(payload.exp) || payload.exp <= Math.floor(Date.now() / 1000)) return null;
  return payload;
}

export async function clearSession<T extends JsonBinContextEnv>(c: Context<T>) {
  // 若携带有效会话且配置了 CACHE，将 jti 写入服务端吊销表直至原过期时间
  try {
    const payload = await parseVerifiedPayload(c);
    if (payload?.jti && c.env.CACHE) {
      const remainingSeconds = Math.max(60, payload.exp - Math.floor(Date.now() / 1000));
      await c.env.CACHE.put(`${REVOKED_SESSION_PREFIX}${payload.jti}`, "1", { expirationTtl: remainingSeconds }).catch(() => {});
    }
  } catch { /* best effort */ }
  deleteCookie(c, COOKIE_NAME, { path: "/", httpOnly: true, sameSite: "Lax", secure: new URL(c.req.url).protocol === "https:" });
}

export async function readSession<T extends JsonBinContextEnv>(
  c: Context<T>,
): Promise<SessionUser | null> {
  if (!sessionConfigured(c.env)) return null;
  try {
    const payload = await parseVerifiedPayload(c);
    if (!payload) return null;

    // 校验服务端主动吊销记录（仅匹配显式吊销标记 "1"，防止异常/损坏 KV 返回任意字符串误杀会话）
    if (payload.jti && c.env.CACHE) {
      const revoked = await c.env.CACHE.get(`${REVOKED_SESSION_PREFIX}${payload.jti}`).catch(() => null);
      if (revoked === "1") return null;
    }

    // 实时绑定当前凭据版本与允许的 GitHub 用户 ID，停用/改密/旧版无 cred Cookie 立即失效（Fail-Closed）
    if (payload.provider === "github") {
      if (!c.env.GITHUB_ALLOWED_USER_ID || payload.id !== String(c.env.GITHUB_ALLOWED_USER_ID)) return null;
    } else if (payload.provider === "password") {
      const expectedCred = await passwordCredentialFingerprint(c.env);
      if (!expectedCred || typeof payload.cred !== "string" || !await timingSafeEqualBase64Url(payload.cred, expectedCred)) return null;
    }

    return {
      id: payload.id,
      username: payload.username,
      provider: payload.provider,
    };
  } catch {
    return null;
  }
}
