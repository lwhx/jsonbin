import { auditRequest } from "../activity";
import { historyPolicySchema } from "../../shared/history-policy.ts";
import { previewHistory, setHistoryPolicy, setVersionPin, pruneHistory, resumeHistoryPrune } from "../storage/history";
import { publicCurrentJsonResponse } from "../lib/public-bin-response";
import { Hono, type MiddlewareHandler } from "hono";
import { z } from "zod";
import { requireAccess } from "../middleware/auth";
import { readSession } from "../auth/session";
import { managementSession, readBoundedJson } from "../lib/system-http";
import { SystemError } from "../../shared/system";
import { MAX_VALUE_BYTES } from "../../shared/backup";
import { conditionalGet, matchesIfNoneMatch } from "../middleware/conditional";
import { normalizeEtag } from "../storage/bin-state";
import { limitAnonymousRequest } from "../storage/rate-limit";
import { detectFormat, formatContentType, serializeContent, type ExportFormat } from "../lib/format-serializers";
import {
  cloneBin,
  createBin,
  deleteBin,
  getBin,
  getBinMetadata,
  getBinBySlug,
  getBinVersion,
  listBins,
  listBinVersions,
  publishBinVersion,
  restoreBinVersion,
  transformBin,
  updateBin,
  updateBinMetadata,
  type BinRecord,
} from "../storage/bins";
import { createTemplate } from "../storage/templates";
import { readTrash } from "../storage/trash";
import { mergePatch, readValue, valuePath, writeValue } from "../validation/json-operations";
import { applyJsonPatch, JsonPatchError, type JsonPatchOperation } from "../validation/json-patch";

import { SchemaError } from "../validation/schema";

import { checkResourceAccess, type ApiKey } from "../storage/keys";

type Variables = {
  bin?: BinRecord | null;
  user?: {
    id: string;
    username: string;
    provider: "password" | "github";
  };
  apiKey?: ApiKey;
  authorizedBinEtag?: string;
  publicBinSnapshot?: NonNullable<Awaited<ReturnType<typeof getBinMetadata>>>;
};

const app = new Hono<{ Bindings: Env; Variables: Variables }>();
const checkBinMutationAccess: MiddlewareHandler<{ Bindings: Env; Variables: Variables }> = async (c, next) => {
  const key = c.get("apiKey");
  if (!key || key.resourceAccess?.mode !== "restricted") return next();

  const id = c.req.param("id");
  if (!id) return next();

  const current = await getBinMetadata(c.env, id);
  if (current && !checkResourceAccess(key, { type: "bin", id: current.value.id, collectionId: current.value.collectionId })) {
    return c.json({ error: "resource_forbidden" }, 403);
  }
  // 防止受限 Key 通过重复 DELETE 探测或操作未授权的已软删除/已过期 Bin
  if (!current && c.req.method === "DELETE") {
    const trashed = await readTrash(c.env, id);
    if (trashed && !checkResourceAccess(key, { type: "bin", id: trashed.meta.id, collectionId: trashed.meta.collectionId })) {
      return c.json({ error: "resource_forbidden" }, 403);
    }
  }
  // Pin the exact snapshot the resource verdict was computed on. Unpreconditioned
  // writes (PUT/DELETE without If-Match) must commit against it or fail with 412:
  // authorizing one read while committing a different one is a TOCTOU bypass.
  if (current) c.set("authorizedBinEtag", current.etag);
  await next();
};
const expiresAtSchema = z.iso.datetime({ offset: true }).refine(value => Date.parse(value) > Date.now(), "expiresAt must be in the future")
  .transform(value => new Date(value).toISOString()).nullable().optional();

// Visibility can change; do not retain an anonymous response in browser/CDN caches.
app.use("*", async (c, next) => { c.header("Cache-Control", "no-store"); await next(); });
// Conditional reads: If-None-Match turns unchanged GETs into empty 304s.
app.use("*", conditionalGet);

/** 剥离 URL 路径末尾的格式协商扩展名（如 .yaml/.yml/.toml/.env），还原原始 ID 或 Slug。 */
function stripFormatExtension(value: string): string {
  return value.replace(/\.(?:yaml|yml|toml|env)$/i, "");
}

/** 为非 JSON 表示派生格式区分 ETag，避免不同 Accept/格式共用同一 304 缓存键。 */
function representationEtag(etag: string, format: ExportFormat): string {
  if (format === "json") return etag;
  return `"${normalizeEtag(etag)}-${format}"`;
}

const readCurrent: MiddlewareHandler<{ Bindings: Env; Variables: Variables }> = async (c, next) => {
  const rawId = c.req.param("id")!;
  const id = stripFormatExtension(rawId);
  const format = detectFormat(c.req.url, c.req.header("Accept"));
  const serve = async (metadata: Awaited<ReturnType<typeof getBinMetadata>>): Promise<void> => {
    // This route only: the other read paths still need their value for JSON
    // pointer processing, published-version resolution, or representation.
    const isCurrentRecord = /^\/api\/v1\/bins\/[^/]+\/?$/.test(new URL(c.req.url).pathname);
    const condition = c.req.header("If-None-Match");
    const effectiveEtag = metadata ? representationEtag(metadata.etag, format) : "";
    if (metadata && c.req.method === "GET" && isCurrentRecord && condition && matchesIfNoneMatch(condition, effectiveEtag)) {
      // Authentication, resource-scoped key grants, TTL and public rate limits
      // have all been checked before returning an empty, metadata-only 304.
      c.header("ETag", effectiveEtag);
      c.header("Vary", "Accept");
      c.header("X-JSONBin-Version", String(metadata.value.currentVersion));
      c.res = c.body(null, 304);
      return;
    }
    // The anonymous current-JSON route can serve the immutable R2 value as a
    // stream. Authorization, anonymous DO quota, and live metadata checks have
    // already completed; all other representations retain the existing path.
    if (metadata && isCurrentRecord && c.req.method === "GET" &&
        metadata.value.visibility === "public" && !c.get("user") &&
        !c.req.raw.headers.has("Authorization") &&
        format === "json") {
      c.set("publicBinSnapshot", metadata);
      await next();
      return;
    }
    c.set("bin", metadata ? await getBin(c.env, id, metadata) : null);
    await next();
  };
  // Bearer authentication takes precedence even if the Bin is public.
  if (c.req.raw.headers.has("Authorization")) return requireAccess("bin:read")(c, async () => {
    const metadata = await getBinMetadata(c.env, id);
    const key = c.get("apiKey");
    if (key && metadata && !checkResourceAccess(key, { type: "bin", id: metadata.value.id, collectionId: metadata.value.collectionId })) {
      c.res = c.json({ error: "resource_forbidden" }, 403);
      return;
    }
    await serve(metadata);
  });
  // A valid administrator Session must not be charged against the shared
  // anonymous IP quota. An invalid cookie never grants access.
  if (c.req.raw.headers.has("Cookie")) {
    const user = await readSession(c);
    if (user) {
      c.set("user", user);
      c.set("activityIdentity", { actor: { type: "session", id: user.id }, provider: user.provider });
      return serve(await getBinMetadata(c.env, id));
    }
  }
  // Enforce the anonymous quota BEFORE any R2 metadata lookup. Otherwise
  // random/private Bin ID probing can bypass the public-read limiter while
  // performing unlimited R2 requests. Private and missing resources count.
  const limited = await limitAnonymousRequest(c.env, c.req.raw);
  if (limited) return limited;
  const metadata = await getBinMetadata(c.env, id);
  if (metadata?.value.visibility === "public") return serve(metadata);
  // The handler uses exactly the snapshot that was authorized, including
  // public visibility, expiry and the immutable referenced version.
  return requireAccess("bin:read")(c, () => serve(metadata));
};

const slugSchema = z.string().trim().regex(/^[a-z0-9][a-z0-9-_]{1,62}[a-z0-9]$/i, "invalid_slug").transform(s => s.toLowerCase()).nullable().optional();
const tagsSchema = z.array(z.string().trim().min(1).max(32)).max(20).optional();

const createSchema = z.object({
  name: z.string().trim().min(1).max(160),
  slug: slugSchema,
  tags: tagsSchema,
  favorite: z.boolean().optional(),
  pinned: z.boolean().optional(),
  description: z.string().max(1000).optional(),
  visibility: z.enum(["private", "public"]).optional(),
  collectionId: z.string().uuid().nullable().optional(),
  schemaId: z.string().uuid().nullable().optional(),
  schemaRevision: z.number().int().positive().nullable().optional(),
  schemaLocked: z.boolean().optional(),
  expiresAt: expiresAtSchema,
  value: z.unknown(),
}).strict();

const updateSchema = z.object({
  value: z.unknown(),
});

const metadataSchema = z.object({
  name: z.string().trim().min(1).max(160).optional(),
  slug: slugSchema,
  tags: tagsSchema,
  favorite: z.boolean().optional(),
  pinned: z.boolean().optional(),
  description: z.string().max(1000).optional(),
  visibility: z.enum(["private", "public"]).optional(),
  collectionId: z.string().uuid().nullable().optional(),
  schemaId: z.string().uuid().nullable().optional(),
  schemaLocked: z.boolean().optional(),
  refreshSchema: z.boolean().optional(),
  locked: z.boolean().optional(),
  contentSearchMode: z.enum(["off", "keys", "all"]).optional(),
  expiresAt: expiresAtSchema,
}).strict().refine((input) => Object.keys(input).length > 0);

const handleBinError = (error: Error, c: any) => {
  if (error instanceof SystemError) return c.json({ error: error.code }, error.status as 400);
  if (error.message === "slug_conflict") return c.json({ error: "slug_conflict" }, 409);
  if (error.message === "invalid_slug") return c.json({ error: "invalid_slug" }, 422);
  if (error.message === "invalid_tags" || error.message === "tags_limit_reached") return c.json({ error: error.message }, 422);
  if (error.message === "version_limit_reached") return c.json({ error: "version_limit_reached" }, 409);
  if (error.message === "settings_unavailable") return c.json({ error: "settings_unavailable" }, 503);
  if (error.message === "bin_locked") return c.json({ error: "bin_locked" }, 423);
  if (error.message === "etag_conflict") return c.json({ error: "etag_conflict" }, 412);
  if (error.message === "path_not_found") return c.json({ error: "path_not_found" }, 404);
  if (["invalid_path", "patch_too_deep"].includes(error.message)) return c.json({ error: error.message }, 422);
  if (error instanceof SchemaError) {
    const status = error.message === "schema_locked" ? 423 : error.message === "schema_unavailable" ? 409 : 422;
    return c.json({ error: error.message, issues: error.issues }, status);
  }
  if (error.message === "collection_unavailable") return c.json({ error: "collection_unavailable" }, 409);
  if (error.message === "collection_delete_conflict") return c.json({ error: "collection_delete_conflict" }, 409);
  if (error.message === "version_missing" || error.message === "schema_revision_missing") return c.json({ error: error.message }, 409);
  throw error;
};

app.onError(handleBinError);

function parseVersion(value: string) {
  if (!/^[1-9]\d*$/.test(value)) return null;
  const version = Number(value);
  return Number.isSafeInteger(version) ? version : null;
}

// Write bodies are streamed against a byte budget before parsing: a value plus
// its envelope can never legitimately exceed one business value plus slack.
const BINS_WRITE_LIMIT = MAX_VALUE_BYTES + 64 * 1024;
// Metadata-sized envelopes (batch items, metadata patches, publish/rollback
// instructions, template names) sit far below the value budget and get a
// proportionally tight cap.
const BINS_META_LIMIT = 64 * 1024;
async function parseBoundedBody<T = unknown>(c: { req: { raw: Request } }, limit = BINS_WRITE_LIMIT): Promise<T | null> {
  try {
    return await readBoundedJson(c.req.raw, limit) as T;
  } catch (error) {
    if (error instanceof SystemError && error.status === 413) throw error;
    return null;
  }
}

app.get("/:id/versions", requireAccess("history:read"), checkBinMutationAccess, async (c) => {
  const limit = c.req.query("limit"), before = c.req.query("before");
  // 严格校验正整数 limit（拒绝前导零与超界）及依赖 limit 的 before 游标
  if (limit !== undefined && (!/^[1-9]\d*$/.test(limit) || Number(limit) > 100)) return c.json({ error: "invalid_query" }, 400);
  if (before !== undefined && (limit === undefined || parseVersion(before) === null)) return c.json({ error: "invalid_query" }, 400);
  const versions = await listBinVersions(c.env, c.req.param("id"), limit === undefined ? undefined : 20);
  if (!versions) return c.json({ error: "not_found" }, 404);
  if (limit === undefined) return c.json(versions);
  const eligible = versions.items.filter(v => before === undefined || v.version < Number(before));
  const items = eligible.slice(0, Number(limit));
  return c.json({ ...versions, items, nextCursor: eligible.length > items.length ? String(items.at(-1)!.version) : null });
});

// 所有破坏性历史管理操作仅允许 Session Cookie，禁止 Bearer Key
app.get("/:id/versions/stats", managementSession, async (c) => c.json(await previewHistory(c.env, c.req.param("id"))));
app.patch("/:id/versions/policy", managementSession, async (c) => {
  const input = historyPolicySchema.safeParse(await parseBoundedBody(c, BINS_META_LIMIT));
  if (!input.success) return c.json({ error: "validation_failed" }, 422);
  const result = await setHistoryPolicy(c.env, c.req.param("id"), input.data, c.req.header("If-Match") ?? "");
  c.header("ETag", result.etag);
  await auditRequest(c, "bin.history_policy_updated", c.req.param("id"));
  return c.json(result);
});
app.post("/:id/versions/prune/preview", managementSession, async (c) => c.json(await previewHistory(c.env, c.req.param("id"))));
app.post("/:id/versions/prune", managementSession, async (c) => {
  const input = z.object({ versions: z.array(z.number().int().positive().max(Number.MAX_SAFE_INTEGER)).min(1).max(100) }).strict().safeParse(await parseBoundedBody(c, BINS_META_LIMIT));
  if (!input.success) return c.json({ error: "validation_failed" }, 422);
  const result = await pruneHistory(c.env, c.req.param("id"), input.data.versions, c.req.header("If-Match") ?? "");
  c.header("ETag", result.etag);
  // 仅当实际发生了物理删除时写入审计日志，物理删除成功但清除 CAS 冲突时也不漏记审计
  if (result.deleted || result.physicallyDeleted) await auditRequest(c, "bin.history_pruned", c.req.param("id"));
  return c.json({ deleted: result.deleted, pending: result.pending });
});
app.post("/:id/versions/prune/resume", managementSession, async (c) => {
  const result = await resumeHistoryPrune(c.env, c.req.param("id"), c.req.header("If-Match") ?? "");
  c.header("ETag", result.etag);
  if (result.deleted) await auditRequest(c, "bin.history_pruned", c.req.param("id"));
  return c.json({ deleted: result.deleted, pending: result.pending });
});
app.patch("/:id/versions/:version", managementSession, async (c) => {
  const version = parseVersion(c.req.param("version"));
  const input = z.object({ pinned: z.boolean() }).strict().safeParse(await parseBoundedBody(c, BINS_META_LIMIT));
  if (version === null || !input.success) return c.json({ error: "validation_failed" }, 422);
  const result = await setVersionPin(c.env, c.req.param("id"), version, input.data.pinned, c.req.header("If-Match") ?? "");
  c.header("ETag", result.etag);
  await auditRequest(c, "bin.history_pin_updated", c.req.param("id"));
  return c.json(result);
});

app.get("/:id/versions/:version", requireAccess("history:read"), checkBinMutationAccess, async (c) => {
  const version = parseVersion(c.req.param("version"));
  if (version === null) return c.json({ error: "invalid_version" }, 422);
  const record = await getBinVersion(c.env, c.req.param("id"), version);
  if (!record) return c.json({ error: "not_found" }, 404);
  c.header("ETag", record.etag);
  c.header("X-JSONBin-Version", String(version));
  return c.json(record);
});

app.post("/:id/versions/:version/restore", requireAccess(["bin:update", "history:read"]), checkBinMutationAccess, async (c) => {
  const version = parseVersion(c.req.param("version"));
  if (version === null) return c.json({ error: "invalid_version" }, 422);
  const expectedEtag = c.req.header("If-Match");
  if (!expectedEtag?.trim()) return c.json({ error: "precondition_required" }, 428);
  try {
    const record = await restoreBinVersion(c.env, c.req.param("id"), version, expectedEtag);
    if (!record) return c.json({ error: "not_found" }, 404);
    c.header("ETag", record.etag);
    c.header("X-JSONBin-Version", String(record.meta.currentVersion));
    await auditRequest(c, "bin.version_restored", record.meta.id);
    return c.json(record);
  } catch (error) {
    if (error instanceof Error && error.message === "bin_locked") return c.json({ error: "bin_locked" }, 423);
    if (error instanceof Error && error.message === "etag_conflict") return c.json({ error: "etag_conflict" }, 412);
    throw error;
  }
});

app.get("/", requireAccess("bin:read"), async (c) => {
  const tag = c.req.query("tag")?.trim();
  const favoriteParam = c.req.query("favorite");
  const pinnedParam = c.req.query("pinned");

  const favorite = favoriteParam === "true" ? true : favoriteParam === "false" ? false : undefined;
  const pinned = pinnedParam === "true" ? true : pinnedParam === "false" ? false : undefined;

  let items = await listBins(c.env, { tag: tag || undefined, favorite, pinned });
  const key = c.get("apiKey");
  if (key && key.resourceAccess && key.resourceAccess.mode === "restricted") {
    items = items.filter(item => checkResourceAccess(key, { type: "bin", id: item.id, collectionId: item.collectionId }));
  }

  return c.json({
    items,
    total: items.length,
  });
});

const batchOperationSchema = z.object({
  operation: z.enum([
    "move_collection",
    "set_visibility",
    "add_tags",
    "remove_tags",
    "set_favorite",
    "unset_favorite",
    "set_pinned",
    "unset_pinned",
    "trash",
  ]),
  items: z
    .array(
      z.object({
        id: z.string().uuid(),
        etag: z.string().min(1),
      }),
    )
    .min(1)
    .max(100)
    .refine((items) => new Set(items.map((i) => i.id)).size === items.length, {
      message: "duplicate_ids_in_batch",
    }),
  payload: z
    .object({
      collectionId: z.string().uuid().nullable().optional(),
      visibility: z.enum(["private", "public"]).optional(),
      tags: z.array(z.string().trim().min(1).max(32)).max(20).optional(),
    })
    .optional(),
}).superRefine((data, ctx) => {
  if (data.operation === "set_visibility" && !data.payload?.visibility) {
    ctx.addIssue({ code: "custom", path: ["payload", "visibility"], message: "visibility_required" });
  }
  if ((data.operation === "add_tags" || data.operation === "remove_tags") && (!data.payload?.tags || data.payload.tags.length === 0)) {
    ctx.addIssue({ code: "custom", path: ["payload", "tags"], message: "tags_required" });
  }
});

const saveAsTemplateSchema = z.object({
  name: z.string().trim().min(1).max(160).optional(),
  description: z.string().max(1000).optional(),
}).strict();

const publishBodySchema = z.object({
  version: z.number().int().positive().optional(),
}).strict();

const rollbackBodySchema = z.object({
  version: z.number().int().positive(),
}).strict();

app.post("/batch", async (c) => {
  // 先有界读取请求体判断所需 scope（超 64 KiB 在解析前流式拦截返 413），认证/限流失败直接返回中间件响应
  const rawBody = await parseBoundedBody<Record<string, unknown>>(c, BINS_META_LIMIT);
  const requiredScope = rawBody && typeof rawBody === "object" && rawBody.operation === "trash" ? "bin:delete" : "bin:update";

  const authMiddleware = requireAccess(requiredScope);
  let authed = false;
  const authResponse = await authMiddleware(c, async () => {
    authed = true;
  });
  if (!authed) return authResponse ?? c.json({ error: "unauthorized" }, 401);

  const parsed = batchOperationSchema.safeParse(rawBody);
  if (!parsed.success) {
    return c.json({ error: "validation_failed", issues: parsed.error.issues }, 422);
  }

  const { operation, items, payload } = parsed.data;
  const key = c.get("apiKey");
  const results: Array<{ id: string; status: "updated" | "etag_conflict" | "not_found" | "locked" | "forbidden" | "error" }> = [];

  for (const item of items) {
    try {
      // 仅读取轻量元数据检查权限/锁/ETag，避免在调用 updateBinMetadata 前重复读取完整 JSON 正文
      const current = await getBinMetadata(c.env, item.id);
      if (!current) {
        results.push({ id: item.id, status: "not_found" });
        continue;
      }

      if (key && !checkResourceAccess(key, { type: "bin", id: current.value.id, collectionId: current.value.collectionId })) {
        results.push({ id: item.id, status: "forbidden" });
        continue;
      }

      if (current.value.locked) {
        results.push({ id: item.id, status: "locked" });
        continue;
      }

      if (normalizeEtag(current.etag) !== normalizeEtag(item.etag)) {
        results.push({ id: item.id, status: "etag_conflict" });
        continue;
      }

      if (operation === "trash") {
        const deleted = await deleteBin(c.env, item.id, item.etag);
        if (deleted) {
          if (!deleted.alreadyDeleted) await auditRequest(c, "bin.deleted", item.id);
          results.push({ id: item.id, status: "updated" });
        } else {
          results.push({ id: item.id, status: "error" });
        }
        continue;
      }

      let metaPatch: Parameters<typeof updateBinMetadata>[2] = {};
      if (operation === "move_collection") {
        const targetCollectionId = payload?.collectionId ?? null;
        if (key && key.resourceAccess?.mode === "restricted") {
          if (!targetCollectionId || !checkResourceAccess(key, { type: "collection", id: targetCollectionId })) {
            results.push({ id: item.id, status: "forbidden" });
            continue;
          }
        }
        metaPatch.collectionId = targetCollectionId;
      } else if (operation === "set_visibility") {
        metaPatch.visibility = payload!.visibility!;
      } else if (operation === "add_tags") {
        const existing = new Set(current.value.tags || []);
        for (const t of payload!.tags!) existing.add(t);
        metaPatch.tags = Array.from(existing);
      } else if (operation === "remove_tags") {
        const toRemove = new Set(payload!.tags!);
        metaPatch.tags = (current.value.tags || []).filter((t) => !toRemove.has(t));
      } else if (operation === "set_favorite") {
        metaPatch.favorite = true;
      } else if (operation === "unset_favorite") {
        metaPatch.favorite = false;
      } else if (operation === "set_pinned") {
        metaPatch.pinned = true;
      } else if (operation === "unset_pinned") {
        metaPatch.pinned = false;
      }

      const updated = await updateBinMetadata(c.env, item.id, metaPatch, item.etag);
      if (updated) {
        await auditRequest(c, "bin.metadata_updated", item.id);
        results.push({ id: item.id, status: "updated" });
      } else {
        results.push({ id: item.id, status: "error" });
      }
    } catch (err: any) {
      if (err.message === "etag_conflict") results.push({ id: item.id, status: "etag_conflict" });
      else if (err.message === "not_found") results.push({ id: item.id, status: "not_found" });
      else if (err.message === "bin_locked") results.push({ id: item.id, status: "locked" });
      else results.push({ id: item.id, status: "error" });
    }
  }

  return c.json({ results });
});

// Template management is Session-only (P15); bin:read must not imply template
// writes. An explicit Authorization header never falls back to the cookie.
app.post("/:id/save-as-template", managementSession, checkBinMutationAccess, async (c) => {
  const ifMatch = c.req.header("If-Match");
  if (!ifMatch?.trim()) {
    return c.json({ error: "precondition_required" }, 428);
  }

  const id = c.req.param("id");
  const current = await getBin(c.env, id);
  if (!current) return c.json({ error: "not_found" }, 404);

  if (normalizeEtag(current.etag) !== normalizeEtag(ifMatch)) {
    return c.json({ error: "etag_conflict" }, 412);
  }

  const rawBody = await parseBoundedBody(c, BINS_META_LIMIT);
  const parsed = saveAsTemplateSchema.safeParse(rawBody === null ? {} : rawBody);
  if (!parsed.success) return c.json({ error: "validation_failed", issues: parsed.error.issues }, 422);
  const name = parsed.data.name || `${current.meta.name} 模板`.slice(0, 160);
  const description = parsed.data.description !== undefined ? parsed.data.description.trim() : (current.meta.description || "");

  const template = await createTemplate(c.env, {
    name,
    description,
    tags: Array.isArray(current.meta.tags) ? [...current.meta.tags] : [],
    value: current.value,
    schemaId: current.meta.schemaId,
    // Inherit the source Bin's pinned revision, never the schema's latest.
    schemaRevision: current.meta.schemaRevision,
  });
  c.header("ETag", template.etag);
  await auditRequest(c, "template.created", template.meta.id);
  return c.json(template, 201);
});

app.post("/:id/publish", requireAccess("bin:update"), checkBinMutationAccess, async (c) => {
  const ifMatch = c.req.header("If-Match");
  if (!ifMatch?.trim()) return c.json({ error: "precondition_required" }, 428);

  const id = c.req.param("id");
  const rawBody = await parseBoundedBody(c, BINS_META_LIMIT);
  const parsed = publishBodySchema.safeParse(rawBody === null ? {} : rawBody);
  if (!parsed.success) return c.json({ error: "invalid_version", issues: parsed.error.issues }, 422);

  try {
    const updated = await publishBinVersion(c.env, id, parsed.data.version, ifMatch);
    if (!updated) return c.json({ error: "not_found" }, 404);

    c.header("ETag", updated.etag);
    c.header("X-JSONBin-Version", String(updated.meta.currentVersion));
    await auditRequest(c, "bin.metadata_updated", updated.meta.id);
    return c.json(updated);
  } catch (err: any) {
    if (err.message === "invalid_version" || err.message === "version_not_found") return c.json({ error: err.message }, 422);
    throw err;
  }
});

app.post("/:id/rollback", requireAccess("bin:update"), checkBinMutationAccess, async (c) => {
  const ifMatch = c.req.header("If-Match");
  if (!ifMatch?.trim()) return c.json({ error: "precondition_required" }, 428);

  const id = c.req.param("id");
  const rawBody = await parseBoundedBody(c, BINS_META_LIMIT);
  const parsed = rollbackBodySchema.safeParse(rawBody);
  if (!parsed.success) return c.json({ error: "invalid_version", issues: parsed.error.issues }, 422);

  try {
    const updated = await publishBinVersion(c.env, id, parsed.data.version, ifMatch);
    if (!updated) return c.json({ error: "not_found" }, 404);

    c.header("ETag", updated.etag);
    c.header("X-JSONBin-Version", String(updated.meta.currentVersion));
    await auditRequest(c, "bin.metadata_updated", updated.meta.id);
    return c.json(updated);
  } catch (err: any) {
    if (err.message === "invalid_version" || err.message === "version_not_found") return c.json({ error: err.message }, 422);
    throw err;
  }
});

app.get("/:id/published", readCurrent, async (c) => {
  const record = c.get("bin");
  if (!record) return c.json({ error: "not_found" }, 404);
  if (!record.meta.publishedVersion) return c.json({ error: "no_published_version" }, 404);

  const published = await getBinVersion(c.env, record.meta.id, record.meta.publishedVersion);
  if (!published) return c.json({ error: "published_version_missing" }, 404);

  const format = detectFormat(c.req.url, c.req.header("Accept"));
  c.header("ETag", representationEtag(record.etag, format));
  c.header("Vary", "Accept");
  c.header("X-JSONBin-Version", String(record.meta.publishedVersion));
  if (format !== "json") {
    c.header("Content-Type", formatContentType(format));
    return c.body(serializeContent(published.value, format));
  }
  return c.json({
    meta: record.meta,
    value: published.value,
    etag: record.etag,
  });
});

app.on("GET", ["/:id/published/value", "/:id/published/value/*"], readCurrent, async (c) => {
  const record = c.get("bin");
  if (!record) return c.json({ error: "not_found" }, 404);
  if (!record.meta.publishedVersion) return c.json({ error: "no_published_version" }, 404);

  const published = await getBinVersion(c.env, record.meta.id, record.meta.publishedVersion);
  if (!published) return c.json({ error: "published_version_missing" }, 404);

  const path = valuePath(c.req.url);
  const value = readValue(published.value, path);
  c.header("ETag", record.etag);
  c.header("X-JSONBin-Version", String(record.meta.publishedVersion));
  return c.json({ id: record.meta.id, path, value, etag: record.etag, version: record.meta.publishedVersion });
});

app.post("/:id/clone", requireAccess(["bin:read", "bin:create"]), checkBinMutationAccess, async (c) => {
  const ifMatch = c.req.header("If-Match");
  if (!ifMatch?.trim()) {
    return c.json({ error: "precondition_required" }, 428);
  }

  const id = c.req.param("id");
  const key = c.get("apiKey");

  // Restricted keys authorize the clone target (the inherited collection)
  // before any R2 write: no permission failure may leave a new Bin behind.
  const source = await getBin(c.env, id);
  if (!source) return c.json({ error: "not_found" }, 404);
  if (normalizeEtag(source.etag) !== normalizeEtag(ifMatch)) {
    return c.json({ error: "etag_conflict" }, 412);
  }
  if (key && key.resourceAccess?.mode === "restricted") {
    const targetCollectionId = source.meta.collectionId ?? null;
    if (!targetCollectionId || !checkResourceAccess(key, { type: "collection", id: targetCollectionId })) {
      return c.json({ error: "resource_forbidden" }, 403);
    }
  }

  try {
    const cloned = await cloneBin(c.env, id, ifMatch, source);

    c.header("ETag", cloned.etag);
    c.header("X-JSONBin-Version", String(cloned.meta.currentVersion));
    await auditRequest(c, "bin.created", cloned.meta.id);
    return c.json(cloned, 201);
  } catch (error: any) {
    if (error.message === "not_found") return c.json({ error: "not_found" }, 404);
    throw error;
  }
});

app.post("/", requireAccess("bin:create"), async (c) => {
  const parsed = createSchema.safeParse(await parseBoundedBody(c));
  if (!parsed.success) {
    return c.json(
      { error: "validation_failed", issues: parsed.error.issues },
      422,
    );
  }

  const key = c.get("apiKey");
  if (key && key.resourceAccess && key.resourceAccess.mode === "restricted") {
    if (!parsed.data.collectionId || !checkResourceAccess(key, { type: "collection", id: parsed.data.collectionId })) {
      return c.json({ error: "resource_forbidden" }, 403);
    }
  }

  const created = await createBin(c.env, parsed.data);

  c.header("ETag", created.etag);
  c.header("X-JSONBin-Version", String(created.meta.currentVersion));
  await auditRequest(c, "bin.created", created.meta.id);
  return c.json(created, 201);
});

app.get("/:id", readCurrent, async (c) => {
  const snapshot = c.get("publicBinSnapshot");
  if (snapshot) {
    let waitUntil: ((promise: Promise<unknown>) => void) | undefined;
    try { waitUntil = promise => c.executionCtx.waitUntil(promise); } catch { /* local invocation */ }
    return publicCurrentJsonResponse(c.env, c.req.raw, snapshot, waitUntil);
  }
  const record = c.get("bin");
  if (!record) return c.json({ error: "not_found" }, 404);

  const format = detectFormat(c.req.url, c.req.header("Accept"));
  c.header("ETag", representationEtag(record.etag, format));
  c.header("Vary", "Accept");
  c.header("X-JSONBin-Version", String(record.meta.currentVersion));
  if (format !== "json") {
    c.header("Content-Type", formatContentType(format));
    return c.body(serializeContent(record.value, format));
  }
  return c.json(record);
});

app.on("GET", ["/:id/value", "/:id/value/*"], readCurrent, (c) => {
  const record = c.get("bin");
  if (!record) return c.json({ error: "not_found" }, 404);
  const path = valuePath(c.req.url);
  const value = readValue(record.value, path);
  c.header("ETag", record.etag);
  c.header("X-JSONBin-Version", String(record.meta.currentVersion));
  return c.json({ id: record.meta.id, path, value, etag: record.etag, version: record.meta.currentVersion });
});

app.patch("/:id", requireAccess("bin:update"), checkBinMutationAccess, async (c) => {
  const etag = c.req.header("If-Match");
  if (!etag?.trim()) return c.json({ error: "precondition_required" }, 428);

  let payload: unknown;
  try {
    payload = await readBoundedJson(c.req.raw, BINS_WRITE_LIMIT);
  } catch (error) {
    if (error instanceof SystemError && error.status === 413) throw error;
    return c.json({ error: "invalid_json" }, 422);
  }

  const contentType = (c.req.header("content-type") || c.req.header("Content-Type") || "").toLowerCase();
  const isJsonPatch = contentType.includes("application/json-patch+json");

  try {
    const transformFn = isJsonPatch
      ? (value: unknown) => applyJsonPatch(value, payload as JsonPatchOperation[])
      : (value: unknown) => mergePatch(value, payload);

    const record = await transformBin(c.env, c.req.param("id"), transformFn, etag);
    if (!record) return c.json({ error: "not_found" }, 404);
    const { unchanged, ...body } = record;

    c.header("ETag", body.etag);
    c.header("X-JSONBin-Version", String(body.meta.currentVersion));
    if (!unchanged) await auditRequest(c, "bin.updated", body.meta.id);
    return c.json(body);
  } catch (error: any) {
    if (error instanceof JsonPatchError) {
      return c.json(
        {
          error: error.code,
          operation: error.operationIndex,
          path: error.path,
        },
        error.statusCode as any,
      );
    }
    if (error instanceof Error && error.message === "etag_conflict") return c.json({ error: "etag_conflict" }, 412);
    if (error instanceof Error && error.message === "bin_locked") return c.json({ error: "bin_locked" }, 423);
    // Delegate everything else (schema failures, path errors, ...) to the app-level
    // handler so the payload keeps `issues` and the documented status mapping.
    throw error;
  }
});

app.on("PUT", ["/:id/value", "/:id/value/*"], requireAccess("bin:update"), checkBinMutationAccess, async (c) => {
  const etag = c.req.header("If-Match");
  if (!etag?.trim()) return c.json({ error: "precondition_required" }, 428);
  const parsed = updateSchema.strict().safeParse(await parseBoundedBody(c));
  if (!parsed.success) return c.json({ error: "validation_failed", issues: parsed.error.issues }, 422);
  const path = valuePath(c.req.url);
  const record = await transformBin(c.env, c.req.param("id"), value => writeValue(value, path, parsed.data.value), etag);
  if (!record) return c.json({ error: "not_found" }, 404);
  const { unchanged, ...body } = record;
  c.header("ETag", body.etag);
  c.header("X-JSONBin-Version", String(body.meta.currentVersion));
  if (!unchanged) await auditRequest(c, "bin.updated", body.meta.id);
  return c.json(body);
});

app.put("/:id", requireAccess("bin:update"), checkBinMutationAccess, async (c) => {
  const parsed = updateSchema.safeParse(await parseBoundedBody(c));
  if (!parsed.success) {
    return c.json(
      { error: "validation_failed", issues: parsed.error.issues },
      422,
    );
  }

  const rawMessage = c.req.header("X-JSONBin-Message");
  let message: string | undefined;
  if (rawMessage) {
    try {
      message = (rawMessage.includes("%") ? decodeURIComponent(rawMessage) : rawMessage).slice(0, 500);
    } catch {
      message = rawMessage.slice(0, 500);
    }
  }

  try {
    const record = await updateBin(
      c.env,
      c.req.param("id"),
      parsed.data.value,
      // Restricted keys commit against the authorized snapshot when the client
      // sent no precondition (F03); everyone else keeps overwrite-latest semantics.
      c.req.header("If-Match") ?? c.get("authorizedBinEtag"),
      message,
    );

    if (!record) return c.json({ error: "not_found" }, 404);
    const { unchanged, ...body } = record;

    c.header("ETag", body.etag);
    c.header("X-JSONBin-Version", String(body.meta.currentVersion));
    if (!unchanged) await auditRequest(c, "bin.updated", body.meta.id);
    return c.json(body);
  } catch (error) {
    if (error instanceof Error && error.message === "bin_locked") {
      return c.json({ error: "bin_locked" }, 423);
    }

    if (error instanceof Error && error.message === "etag_conflict") {
      return c.json({ error: "etag_conflict" }, 412);
    }

    throw error;
  }
});

app.delete("/:id", requireAccess("bin:delete"), checkBinMutationAccess, async (c) => {
  const deleted = await deleteBin(c.env, c.req.param("id"), c.req.header("If-Match") ?? c.get("authorizedBinEtag"));
  if (!deleted) return c.json({ error: "not_found" }, 404);
  if (!deleted.alreadyDeleted) {
    await auditRequest(c, "bin.deleted", c.req.param("id"));
  }
  return c.json({ ok: true });
});

app.patch("/:id/meta", requireAccess("bin:update"), checkBinMutationAccess, async (c) => {
  const parsed = metadataSchema.safeParse(await parseBoundedBody(c, BINS_META_LIMIT));
  if (!parsed.success) {
    return c.json({ error: "validation_failed", issues: parsed.error.issues }, 422);
  }
  // Every metadata change is preconditioned: a stale UI must never re-apply an
  // old intent (slug/collection/schema/visibility) against a newer snapshot.
  if (!c.req.header("If-Match")?.trim()) return c.json({ error: "precondition_required" }, 428);

  const key = c.get("apiKey");
  if (key && key.resourceAccess?.mode === "restricted" && parsed.data.collectionId !== undefined) {
    // 与 POST / 及 POST /:id/clone 一致，禁止受限 Key 将 Bin 移出授权集合（含置为 null）
    if (!parsed.data.collectionId || !checkResourceAccess(key, { type: "collection", id: parsed.data.collectionId })) {
      return c.json({ error: "resource_forbidden" }, 403);
    }
  }

  try {
    const record = await updateBinMetadata(c.env, c.req.param("id"), parsed.data, c.req.header("If-Match"));
    if (!record) return c.json({ error: "not_found" }, 404);
    c.header("ETag", record.etag);
    c.header("X-JSONBin-Version", String(record.meta.currentVersion));
    await auditRequest(c, "bin.metadata_updated", record.meta.id);
    return c.json(record);
  } catch (error) {
    if (error instanceof Error && error.message === "bin_locked") return c.json({ error: "bin_locked" }, 423);
    if (error instanceof Error && error.message === "etag_conflict") return c.json({ error: "etag_conflict" }, 412);
    throw error;
  }
});

const readCurrentBySlug: MiddlewareHandler<{ Bindings: Env; Variables: Variables }> = async (c, next) => {
  const slug = stripFormatExtension(c.req.param("slug")!);
  // Slug and ID reads authorize the same canonical snapshot: a restricted key
  // must never widen its resource scope by switching to the /b/:slug entry.
  const load = async (): Promise<void> => {
    const record = await getBinBySlug(c.env, slug);
    c.set("bin", record);
    if (!record) {
      await next();
      return;
    }

    const key = c.get("apiKey");
    if (key && !checkResourceAccess(key, { type: "bin", id: record.meta.id, collectionId: record.meta.collectionId })) {
      c.res = c.json({ error: "resource_forbidden" }, 403);
      return;
    }
    await next();
  };
  // Explicit credentials keep their authentication and scope semantics on public Bins.
  if (c.req.raw.headers.has("Authorization")) return requireAccess("bin:read")(c, load);
  if (c.req.raw.headers.has("Cookie")) {
    const user = await readSession(c);
    if (user) {
      c.set("user", user);
      c.set("activityIdentity", { actor: { type: "session", id: user.id }, provider: user.provider });
      return load();
    }
  }
  // Slug probing has the same pre-R2 limit as ID probing; an invalid slug
  // must not become a free R2 lookup and bypass the anonymous quota.
  const limited = await limitAnonymousRequest(c.env, c.req.raw);
  if (limited) return limited;
  const record = await getBinBySlug(c.env, slug);
  c.set("bin", record);
  if (record?.meta.visibility === "public") return next();
  return requireAccess("bin:read")(c, next);
};

export const slugApp = new Hono<{ Bindings: Env; Variables: Variables }>();
// 挂载与 binRoutes 一致的错误映射，防止 invalid_slug / path_not_found / invalid_path 穿透为 500
slugApp.onError(handleBinError);
slugApp.use("*", async (c, next) => { c.header("Cache-Control", "no-store"); await next(); });
slugApp.use("*", conditionalGet);
slugApp.get("/:slug/published", readCurrentBySlug, async (c) => {
  const record = c.get("bin");
  if (!record) return c.json({ error: "not_found" }, 404);
  if (!record.meta.publishedVersion) return c.json({ error: "no_published_version" }, 404);

  const published = await getBinVersion(c.env, record.meta.id, record.meta.publishedVersion);
  if (!published) return c.json({ error: "published_version_missing" }, 404);

  const format = detectFormat(c.req.url, c.req.header("Accept"));
  c.header("ETag", representationEtag(record.etag, format));
  c.header("Vary", "Accept");
  c.header("X-JSONBin-Version", String(record.meta.publishedVersion));
  if (format !== "json") {
    c.header("Content-Type", formatContentType(format));
    return c.body(serializeContent(published.value, format));
  }
  return c.json({
    meta: record.meta,
    value: published.value,
    etag: record.etag,
  });
});

slugApp.get("/:slug", readCurrentBySlug, async (c) => {
  const record = c.get("bin");
  if (!record) return c.json({ error: "not_found" }, 404);

  const format = detectFormat(c.req.url, c.req.header("Accept"));
  c.header("ETag", representationEtag(record.etag, format));
  c.header("Vary", "Accept");
  c.header("X-JSONBin-Version", String(record.meta.currentVersion));
  if (format !== "json") {
    c.header("Content-Type", formatContentType(format));
    return c.body(serializeContent(record.value, format));
  }
  return c.json(record);
});

slugApp.on("GET", ["/:slug/published/value", "/:slug/published/value/*"], readCurrentBySlug, async (c) => {
  const record = c.get("bin");
  if (!record) return c.json({ error: "not_found" }, 404);
  if (!record.meta.publishedVersion) return c.json({ error: "no_published_version" }, 404);

  const published = await getBinVersion(c.env, record.meta.id, record.meta.publishedVersion);
  if (!published) return c.json({ error: "published_version_missing" }, 404);

  const path = valuePath(c.req.url);
  const value = readValue(published.value, path);
  c.header("ETag", record.etag);
  c.header("X-JSONBin-Version", String(record.meta.publishedVersion));
  return c.json({ id: record.meta.id, path, value, etag: record.etag, version: record.meta.publishedVersion });
});

slugApp.on("GET", ["/:slug/value", "/:slug/value/*"], readCurrentBySlug, (c) => {
  const record = c.get("bin");
  if (!record) return c.json({ error: "not_found" }, 404);
  const path = valuePath(c.req.url);
  const value = readValue(record.value, path);
  c.header("ETag", record.etag);
  c.header("X-JSONBin-Version", String(record.meta.currentVersion));
  return c.json({ id: record.meta.id, slug: record.meta.slug, path, value, etag: record.etag, version: record.meta.currentVersion });
});

export default app;
