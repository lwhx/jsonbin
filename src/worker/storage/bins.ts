import { syncSearchResource } from './search';
import { assertBytes, canonicalJson, isImportMarker, validateBusinessValue, MAX_VALUE_BYTES } from '../../shared/backup.ts';
import { resolveCreateDefaults, getSettings } from './settings';
import { DEFAULT_HISTORY_POLICY, LEGACY_HISTORY_POLICY, type HistoryPolicy } from '../../shared/history-policy.ts';
import { SystemError } from '../../shared/system.ts';
import { getJson, putJson, requireDataBucket, listJsonObjects } from "./r2";
import { assertCollectionAvailable, getCollection, detachBinFromCollection } from "./collections";

import { resolveSchemaBinding, assertBoundSchema } from "./schemas";
import { SchemaError } from "../validation/schema";
import { isActiveBin, normalizeEtag, binVersionSequenceKey, type StoredBinMeta } from "./bin-state";
export { normalizeEtag } from "./bin-state";
import { binAliasKey, claimBinAlias, createBinAlias, readBinAlias, reconcileBinAliasToCanonical, releaseBinAlias, rewriteBinAlias, type BinAliasRecord } from "./bin-alias";
export { binAliasKey, createBinAlias, rewriteBinAlias, claimBinAlias, type BinAliasRecord } from "./bin-alias";

export type BinMeta = {
  id: string;
  name: string;
  slug?: string | null;
  tags?: string[];
  favorite?: boolean;
  pinned?: boolean;
  description: string;
  visibility: "private" | "public";
  collectionId: string | null;
  schemaId: string | null;
  schemaRevision: number | null;
  currentVersion: number;
  size: number;
  locked: boolean;
  schemaLocked: boolean;
  createdAt: string;
  updatedAt: string;
  expiresAt: string | null;
  contentSearchMode?: "off" | "keys" | "all";
  publishedVersion?: number | null;
  publishedAt?: string | null;
  deletedAt?: string;
  deletionReason?: "manual" | "expired";
  purgeState?: "purging";
  purgeEtag?: string;
  lifecycleId?: string;
  historyPolicy?: HistoryPolicy;
  versionPins?: number[];
  historyPrunePending?: number[];
  /** 历史管理变更的唯一修订标记，防止清理登记与清除产生 ETag ABA 冲突。 */
  historyRevision?: string;
};

export type BinRecord = {
  meta: BinMeta;
  value: unknown;
  etag: string;
};

export function validateSlug(slug: string | null | undefined): string | null {
  if (slug === null || slug === undefined || slug === "") return null;
  const normalized = slug.trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9-_]{1,62}[a-z0-9]$/.test(normalized)) {
    throw new Error("invalid_slug");
  }
  return normalized;
}

export function validateTags(tags: string[] | undefined): string[] {
  if (!tags) return [];
  if (!Array.isArray(tags)) throw new Error("invalid_tags");
  if (tags.length > 20) throw new Error("tags_limit_reached");
  const result: string[] = [];
  const seen = new Set<string>();
  for (const raw of tags) {
    if (typeof raw !== "string") throw new Error("invalid_tags");
    const tag = raw.trim();
    if (!tag || tag.length > 32) throw new Error("invalid_tags");
    if (!seen.has(tag)) {
      seen.add(tag);
      result.push(tag);
    }
  }
  return result;
}

export type BinVersionSummary = {
  version: number;
  createdAt: string;
  size: number;
  message?: string;
};
export type BinVersionRecord = BinVersionSummary & {
  id: string;
  value: unknown;
  etag: string;
};

function metaKey(id: string) {
  return `bins/${id}/meta.json`;
}

function versionKey(id: string, version: number) {
  return `bins/${id}/versions/${String(version).padStart(6, "0")}.json`;
}

function assertWritable(meta: BinMeta, etag: string, expectedEtag?: string) {
  if (meta.locked) throw new Error("bin_locked");
  if (expectedEtag && normalizeEtag(expectedEtag) !== normalizeEtag(etag)) {
    throw new Error("etag_conflict");
  }
}

/**
 * 在写入不可变版本正文之前，先通过独立的 R2 CAS 高水位记录预留版本号。
 * Bin 存续期间高水位单调递增，即使元数据 CAS 失败或历史被清理也不会回退，
 * 避免延迟写请求复用已清理的版本号，且预留过程不改变外部可见的元数据 ETag。
 */
async function appendVersion(bucket: R2Bucket, id: string, currentVersion: number, value: unknown, message?: string) {
  const sequenceKey = binVersionSequenceKey(id);
  let floor = currentVersion + 1;
  let scan = false;
  for (let attempt = 0; attempt < 16; attempt++) {
    let sequence: Awaited<ReturnType<typeof getJson<{ lastVersion: number }>>>;
    try {
      sequence = await getJson<{ lastVersion: number }>(bucket, sequenceKey);
    } catch {
      throw new SystemError(503, "version_sequence_unavailable");
    }
    if (sequence && (!sequence.value || typeof sequence.value !== "object" || !Number.isSafeInteger(sequence.value.lastVersion) || sequence.value.lastVersion < 1)) {
      throw new SystemError(503, "version_sequence_unavailable");
    }
    if (!sequence || scan) {
      let cursor: string | undefined;
      do {
        const page = await bucket.list({ prefix: `bins/${id}/versions/`, cursor });
        for (const object of page.objects) {
          const filename = object.key.split("/").pop()!;
          if (!/^\d{6,}\.json$/.test(filename)) continue;
          const number = Number(filename.slice(0, -5));
          if (Number.isSafeInteger(number) && number > 0 && object.key === versionKey(id, number)) {
            floor = Math.max(floor, number + 1);
          }
        }
        cursor = page.truncated ? page.cursor : undefined;
      } while (cursor);
      scan = false;
    }
    const nextVersion = Math.max(floor, (sequence?.value.lastVersion ?? 0) + 1);
    if (!Number.isSafeInteger(nextVersion) || nextVersion < 1) throw new Error("version_limit_reached");
    const reserved = await putJson(bucket, sequenceKey, { lastVersion: nextVersion }, {
      onlyIf: sequence ? { etagMatches: normalizeEtag(sequence.etag) } : { etagDoesNotMatch: "*" },
    });
    if (!reserved) continue;
    const written = await putJson(bucket, versionKey(id, nextVersion), value, {
      onlyIf: { etagDoesNotMatch: "*" },
      customMetadata: message ? { message: message.slice(0, 500) } : undefined,
    });
    if (written) return nextVersion;
    floor = nextVersion + 1;
    scan = true;
  }
  throw new Error("etag_conflict");
}

export async function listBins(env: Env, options?: { tag?: string; favorite?: boolean; pinned?: boolean }): Promise<BinMeta[]> {
  const items = await listJsonObjects<StoredBinMeta>(requireDataBucket(env), "bins/");
  return (items.filter(item => isActiveBin(item, Date.now())) as BinMeta[]).filter(item => {
    if (options?.favorite !== undefined && (item.favorite ?? false) !== options.favorite) return false;
    if (options?.pinned !== undefined && (item.pinned ?? false) !== options.pinned) return false;
    if (options?.tag && !(item.tags ?? []).includes(options.tag)) return false;
    return true;
  }).sort((a, b) => {
    const pinA = a.pinned ? 1 : 0;
    const pinB = b.pinned ? 1 : 0;
    if (pinA !== pinB) return pinB - pinA;
    return b.updatedAt.localeCompare(a.updatedAt);
  });
}

export async function cloneBin(
  env: Env,
  id: string,
  ifMatch?: string,
  source?: BinRecord,
): Promise<BinRecord> {
  // Callers that must authorize against the source may pass the exact snapshot
  // they inspected, so permission checks and the write use the same data.
  const current = source ?? await getBin(env, id);
  if (!current) throw new Error("not_found");
  if (ifMatch && normalizeEtag(current.etag) !== normalizeEtag(ifMatch)) {
    throw new Error("etag_conflict");
  }

  // 克隆前校验所属集合仍处于 active 状态，避免与集合删除并发产生悬空引用
  await assertCollectionAvailable(env, current.meta.collectionId);

  // Schema pinned revision validation
  if (current.meta.schemaId && current.meta.schemaRevision) {
    await assertBoundSchema(env, { schemaId: current.meta.schemaId, schemaRevision: current.meta.schemaRevision }, current.value);
  }

  const name = `${current.meta.name} - 副本`.slice(0, 160);
  const bucket = requireDataBucket(env);
  const newId = crypto.randomUUID();
  const lifecycleId = crypto.randomUUID();
  const now = new Date().toISOString();
  const json = JSON.stringify(current.value);

  const meta: BinMeta = {
  id: newId,
  name,
  slug: null,
  tags: Array.isArray(current.meta.tags) ? [...current.meta.tags] : [],
  favorite: false,
    pinned: false,
    description: current.meta.description ?? "",
    visibility: "private",
    collectionId: current.meta.collectionId ?? null,
    schemaId: current.meta.schemaId ?? null,
    schemaRevision: current.meta.schemaRevision ?? null,
    currentVersion: 1,
    historyPolicy: await getSettings(env).then(r => r.settings.defaultHistoryPolicy ?? DEFAULT_HISTORY_POLICY).catch(() => LEGACY_HISTORY_POLICY),
    size: new TextEncoder().encode(json).byteLength,
    locked: false,
    schemaLocked: false,
    createdAt: now,
    updatedAt: now,
    expiresAt: null,
    lifecycleId,
  };

  await putJson(bucket, versionKey(newId, 1), current.value);
  const metaObject = await putJson(bucket, metaKey(newId), meta);
  await syncSearchResource(env, "bin", newId, meta);

  if (meta.collectionId && (await getCollection(env, meta.collectionId))?.meta.status !== "active") {
    await detachBinFromCollection(env, newId, meta.collectionId);
    const latest = await getBin(env, newId);
    if (latest) return latest;
  }

  return {
    meta,
    value: current.value,
    etag: metaObject.httpEtag,
  };
}

export async function createBin(
  env: Env,
  input: {
    name: string;
    slug?: string | null;
    tags?: string[];
    favorite?: boolean;
    pinned?: boolean;
    description?: string;
    value: unknown;
    visibility?: "private" | "public";
    collectionId?: string | null;
    schemaId?: string | null;
    schemaRevision?: number | null;
    schemaLocked?: boolean;
    expiresAt?: string | null;
  },
): Promise<BinRecord> {
  const bucket = requireDataBucket(env);
  const slug = validateSlug(input.slug);
  const tags = validateTags(input.tags);
  await assertCollectionAvailable(env, input.collectionId);
  // An explicit revision pins the binding instead of floating to the latest.
  let binding: { schemaId: string | null; schemaRevision: number | null };
  if (input.schemaId && input.schemaRevision) {
    await assertBoundSchema(env, { schemaId: input.schemaId, schemaRevision: input.schemaRevision }, input.value);
    binding = { schemaId: input.schemaId, schemaRevision: input.schemaRevision };
  } else {
    binding = await resolveSchemaBinding(env, input.schemaId, input.value);
  }
  if (input.schemaLocked && !binding.schemaId) throw new SchemaError("schema_required");
  const id = crypto.randomUUID();
  const lifecycleId = crypto.randomUUID();
  const now = new Date().toISOString();
  const defaults = await resolveCreateDefaults(env, input, Date.parse(now));
  // One shared business-JSON budget for every write entry: whatever the API
  // accepts must stay exportable and restorable (depth <= 64, bytes <= 1MiB).
  validateBusinessValue(input.value);
  assertBytes(input.value, MAX_VALUE_BYTES);
  const json = JSON.stringify(input.value);

  if (slug) {
    const aliasRecord: BinAliasRecord = { slug, binId: id, lifecycleId, createdAt: now };
    // 若原 slug 持有者已过期或软删除（非活跃），允许通过 CAS 安全接管避免僵尸锁死
    if (!(await claimAvailableSlug(env, bucket, aliasRecord))) throw new Error("slug_conflict");
  }

  const meta: BinMeta = {
    id,
    name: input.name,
    slug: slug ?? null,
    tags,
    favorite: input.favorite ?? false,
    pinned: input.pinned ?? false,
    description: input.description ?? "",
    visibility: defaults.visibility,
    collectionId: input.collectionId ?? null,
    ...binding,
    currentVersion: 1,
    historyPolicy: defaults.historyPolicy,
    size: new TextEncoder().encode(json).byteLength,
    locked: false,
    schemaLocked: input.schemaLocked ?? false,
    createdAt: now,
    updatedAt: now,
    expiresAt: defaults.expiresAt,
    lifecycleId,
  };

  let metaWritten = false;
  try {
    await putJson(bucket, versionKey(id, 1), input.value);
    const metaObject = await putJson(bucket, metaKey(id), meta);
    metaWritten = true;
    await syncSearchResource(env, 'bin', id, meta);

    if (input.collectionId && (await getCollection(env, input.collectionId))?.meta.status !== "active") {
      await detachBinFromCollection(env, id, input.collectionId);
      const latest = await getBin(env, id);
      if (latest) return latest;
    }

    return {
      meta,
      value: input.value,
      etag: metaObject.httpEtag,
    };
  } catch (error) {
    // 仅在 meta.json 尚未落盘时回滚别名，避免破坏已生效 Bin 的 slug 映射
    if (slug && !metaWritten) await releaseBinAlias(bucket, slug, id, lifecycleId);
    throw error;
  }
}

/** Authoritative lightweight read: expiry/deletion checked before cache validation. */
export async function getBinMetadata(env: Env, id: string) {
  const meta = await getJson<StoredBinMeta>(requireDataBucket(env), metaKey(id));
  return meta && isActiveBin(meta.value)
    ? { value: meta.value, etag: meta.etag, uploaded: meta.uploaded }
    : null;
}

export async function getBin(
  env: Env,
  id: string,
  metadataSnapshot?: NonNullable<Awaited<ReturnType<typeof getBinMetadata>>>,
): Promise<BinRecord | null> {
  const bucket = requireDataBucket(env);
  const metaObject = metadataSnapshot ?? await getBinMetadata(env, id);
  if (!metaObject) return null;

  const valueObject = await getJson<unknown>(
    bucket,
    versionKey(id, metaObject.value.currentVersion),
  );
  if (!valueObject) {
    throw new Error(
      `Bin ${id} is missing version ${metaObject.value.currentVersion}`,
    );
  }

  return {
    meta: metaObject.value,
    value: valueObject.value,
    etag: metaObject.etag,
  };
}

export async function listBinVersions(env: Env, id: string, maxPages = 20, now = Date.now()) {
  const bucket = requireDataBucket(env);
  const current = await getJson<StoredBinMeta>(bucket, metaKey(id));
  if (!current || !isActiveBin(current.value, now)) return null;
  const items: BinVersionSummary[] = [];
  const pending = new Set(current.value.historyPrunePending ?? []);
  let cursor: string | undefined;
  let pages = 0;
  do {
    if (pages++ >= maxPages) throw new SystemError(503, "history_scan_limit");
    const page = await bucket.list({ prefix: `bins/${id}/versions/`, cursor, include: ["customMetadata"] });
    for (const object of page.objects) {
      const filename = object.key.split("/").pop()!;
      if (!/^\d{6,}\.json$/.test(filename)) continue;
      const version = Number(filename.slice(0, -5));
      if (!Number.isSafeInteger(version) || version < 1 || object.key !== versionKey(id, version)) continue;
      if (pending.has(version)) continue;
      items.push({
        version,
        createdAt: object.customMetadata?.originalUploadedAt ?? object.uploaded.toISOString(),
        size: object.size,
        message: object.customMetadata?.message,
      });
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return { items: items.sort((a, b) => b.version - a.version), currentVersion: current.value.currentVersion, total: items.length };
}

export async function getBinVersion(env: Env, id: string, version: number): Promise<BinVersionRecord | null> {
  const bucket = requireDataBucket(env);
  // Retained files of a deleted Bin are only accessible through future trash APIs.
  const current = await getJson<StoredBinMeta>(bucket, metaKey(id));
  if (!current || !isActiveBin(current.value) || current.value.historyPrunePending?.includes(version)) return null;
  const object = await bucket.get(versionKey(id, version));
  if (!object) return null;
  return { id, version, createdAt: object.customMetadata?.originalUploadedAt ?? object.uploaded.toISOString(), size: object.size,
    value: await object.json(), etag: object.httpEtag };
}

export async function restoreBinVersion(env: Env, id: string, version: number, expectedEtag: string) {
  const historical = await getBinVersion(env, id, version);
  if (!historical) return null;
  // Reuse conditional append and metadata CAS; restoration never overwrites history.
  return updateBin(env, id, historical.value, expectedEtag, undefined, undefined, true);
}

export async function updateBin(
  env: Env,
  id: string,
  value: unknown,
  expectedEtag?: string,
  message?: string,
  /** A meta snapshot the caller already read and asserts against; skips one R2 GET. */
  snapshot?: { value: StoredBinMeta; etag: string; currentValue?: unknown },
  forceVersion = false,
): Promise<(BinRecord & { unchanged?: boolean }) | null> {
  const bucket = requireDataBucket(env);
  const current = snapshot ?? await getJson<StoredBinMeta>(bucket, metaKey(id));
  if (!current || !isActiveBin(current.value)) return null;
  assertWritable(current.value, current.etag, expectedEtag);
  // Validate the FINAL value (post patch/merge/transform), before any
  // immutable version is created: patch amplification is bounded by the same
  // business-JSON budget as direct writes.
  validateBusinessValue(value);
  assertBytes(value, MAX_VALUE_BYTES);
  await assertBoundSchema(env, current.value, value);
  // 鉴权、锁、ETag 与 Schema 校验通过后，若 JSON 内容无实质变化且无备注/非显式恢复，直接返回原快照并标记 unchanged
  if (!forceVersion && !message) {
    const previous = snapshot && Object.hasOwn(snapshot, "currentValue")
      ? { value: snapshot.currentValue }
      : await getJson<unknown>(bucket, versionKey(id, current.value.currentVersion));
    if (!previous) throw new Error("version_missing");
    if (canonicalJson(previous.value) === canonicalJson(value)) {
      return { meta: current.value, value: previous.value, etag: current.etag, unchanged: true };
    }
  }
  let nextVersion: number;
  try {
    nextVersion = await appendVersion(bucket, id, current.value.currentVersion, value, message);
  } catch (error) {
    try {
      const latest = await getJson<StoredBinMeta>(bucket, metaKey(id));
      if (latest && !isImportMarker(latest.value) && latest.value.purgeState) await bucket.delete(binVersionSequenceKey(id));
    } catch { /* 清理失败不得覆盖原始写入异常 */ }
    throw error;
  }
  const now = new Date().toISOString();
  const json = JSON.stringify(value);

  const nextMeta: BinMeta = {
    ...current.value,
    currentVersion: nextVersion,
    size: new TextEncoder().encode(json).byteLength,
    updatedAt: now,
  };

  const written = await putJson(
    bucket,
    metaKey(id),
    nextMeta,
    { onlyIf: { etagMatches: normalizeEtag(current.etag) } },
  );
  if (!written) {
    // A purge may have raced this in-flight append; don't leave its new orphan behind.
    try {
      const latest = await getJson<StoredBinMeta>(bucket, metaKey(id));
      if (latest && !isImportMarker(latest.value) && latest.value.purgeState) await bucket.delete([versionKey(id, nextVersion), binVersionSequenceKey(id)]);
    } catch { /* 清理失败不得覆盖 etag_conflict */ }
    throw new Error("etag_conflict");
  }

  await syncSearchResource(env, 'bin', id, nextMeta);
  return {
    meta: nextMeta,
    value,
    etag: written.httpEtag,
  };
}

/** Derive and commit against the same snapshot; never merge against newer data silently. */
export async function transformBin(env: Env, id: string, transform: (value: unknown) => unknown, expectedEtag: string) {
  const current = await getBin(env, id);
  if (!current) return null;
  assertWritable(current.meta, current.etag, expectedEtag);
  // The snapshot transformBin already loaded IS the CAS baseline: re-reading
  // the metadata inside updateBin would fetch the identical bytes.
  return updateBin(env, id, transform(current.value), current.etag, undefined,
    { value: current.meta, etag: current.etag, currentValue: current.value });
}

export async function deleteBin(env: Env, id: string, expectedEtag?: string): Promise<{ ok: true; alreadyDeleted: boolean } | null> {
  const bucket = requireDataBucket(env);
  const current = await getJson<StoredBinMeta>(bucket, metaKey(id));
  if (!current || isImportMarker(current.value) || current.value.purgeState === "purged") return null;
  // 已软删除记录保持 DELETE 幂等语义，但标记 alreadyDeleted 避免重复触发审计日志
  if (current.value.deletedAt) return { ok: true, alreadyDeleted: true };
  if (!isActiveBin(current.value)) return null;

  // A CAS tombstone makes deletion compete atomically with locking and writes.
  // Retain it so no delayed writer can recreate an active Bin after deletion.
  assertWritable(current.value, current.etag, expectedEtag);
  const deleted: BinMeta = { ...current.value, deletedAt: new Date().toISOString(), deletionReason: "manual" };
  const written = await putJson(bucket, metaKey(id), deleted, {
    onlyIf: { etagMatches: normalizeEtag(current.etag) },
  });
  if (!written) throw new Error("etag_conflict");

  // Canonical metadata is now the trash record. Avoid a second mutable archive
  // which a delayed deletion could overwrite after restoration or permanent purge.
  await syncSearchResource(env, 'bin', id, deleted);
  return { ok: true, alreadyDeleted: false };
}

export type BinMetadataInput = {
  name?: string;
  slug?: string | null;
  tags?: string[];
  favorite?: boolean;
  pinned?: boolean;
  description?: string;
  visibility?: "private" | "public";
  collectionId?: string | null;
  schemaId?: string | null;
  schemaLocked?: boolean;
  refreshSchema?: boolean;
  locked?: boolean;
  contentSearchMode?: "off" | "keys" | "all";
  expiresAt?: string | null;
};

export async function publishBinVersion(
  env: Env,
  id: string,
  targetVersion?: number,
  expectedEtag?: string,
): Promise<BinRecord | null> {
  const current = await getBin(env, id);
  if (!current) return null;
  assertWritable(current.meta, current.etag, expectedEtag);

  const versionToPublish = targetVersion ?? current.meta.currentVersion;
  if (!Number.isInteger(versionToPublish) || versionToPublish < 1 || versionToPublish > current.meta.currentVersion) {
    throw new Error("invalid_version");
  }

  // Load target version value to validate against schema
  const versionObj = await getBinVersion(env, id, versionToPublish);
  if (!versionObj) throw new Error("version_not_found");

  if (current.meta.schemaId && current.meta.schemaRevision) {
    await assertBoundSchema(
      env,
      { schemaId: current.meta.schemaId, schemaRevision: current.meta.schemaRevision },
      versionObj.value,
    );
  }

  const bucket = requireDataBucket(env);
  const now = new Date().toISOString();
  const meta: BinMeta = {
    ...current.meta,
    publishedVersion: versionToPublish,
    publishedAt: now,
    updatedAt: now,
  };

  // The If-Match check above and this final write must commit against the same
  // snapshot, or a concurrent update could be silently overwritten here.
  const written = await putJson(bucket, metaKey(id), meta, {
    onlyIf: { etagMatches: normalizeEtag(current.etag) },
  });
  if (!written) throw new Error("etag_conflict");
  return {
    meta,
    value: current.value,
    etag: written.httpEtag,
  };
}

export async function updateBinMetadata(
  env: Env, id: string, input: BinMetadataInput, expectedEtag?: string,
): Promise<BinRecord | null> {
  const bucket = requireDataBucket(env);
  const current = await getBin(env, id);
  if (!current) return null;
  const unlockOnly = input.locked === false && Object.keys(input).length === 1;
  assertWritable(unlockOnly ? { ...current.meta, locked: false } : current.meta, current.etag, expectedEtag);
  if (input.locked === true && current.meta.historyPrunePending?.length) throw new SystemError(409, "history_prune_pending");
  await assertCollectionAvailable(env, input.collectionId);

  // 先规范化 input.slug 再与现有 slug 比较，避免仅大小写不同触发自我 slug_conflict
  const normalizedSlug = input.slug !== undefined ? validateSlug(input.slug) : undefined;
  const changedSlug = normalizedSlug !== undefined && normalizedSlug !== current.meta.slug;
  const newSlug = changedSlug ? normalizedSlug : current.meta.slug;
  const oldSlug = current.meta.slug;
  const tags = input.tags !== undefined ? validateTags(input.tags) : current.meta.tags;

  const { refreshSchema, ...fields } = input;
  const changedBinding = (input.schemaId !== undefined && input.schemaId !== current.meta.schemaId) || refreshSchema === true;
  if (current.meta.schemaLocked && changedBinding) throw new SchemaError("schema_locked");
  const requestedSchemaId = input.schemaId === undefined ? current.meta.schemaId : input.schemaId;
  if (refreshSchema && !requestedSchemaId) throw new SchemaError("schema_required");
  const binding = changedBinding ? await resolveSchemaBinding(env, requestedSchemaId, current.value)
    : { schemaId: current.meta.schemaId, schemaRevision: current.meta.schemaRevision ?? null };

  const lifecycleId = current.meta.lifecycleId ?? crypto.randomUUID();
  const now = new Date().toISOString();

  // Atomically claim new slug if changed (allowing CAS takeover from inactive holders)
  if (changedSlug && newSlug) {
    const aliasRecord: BinAliasRecord = { slug: newSlug, binId: id, lifecycleId, createdAt: now };
    if (!(await claimAvailableSlug(env, bucket, aliasRecord))) throw new Error("slug_conflict");
  }

  const meta: BinMeta = {
    ...current.meta,
    ...fields,
    ...(input.tags !== undefined ? { tags } : {}),
    ...(changedSlug ? { slug: newSlug } : {}),
    lifecycleId,
    ...binding,
    updatedAt: now,
  };
  if (meta.schemaLocked && !meta.schemaId) {
    if (changedSlug && newSlug) await releaseBinAlias(bucket, newSlug, id, lifecycleId);
    throw new SchemaError("schema_required");
  }

  let written: { httpEtag: string } | null = null;
  try {
    written = await putJson(bucket, metaKey(id), meta, {
      onlyIf: { etagMatches: normalizeEtag(current.etag) },
    });
    if (!written) {
      if (changedSlug && newSlug) await releaseBinAlias(bucket, newSlug, id, lifecycleId);
      throw new Error("etag_conflict");
    }
    // Delete old slug alias after CAS success, without touching a re-claimed slug.
    if (changedSlug && oldSlug) {
      await releaseBinAlias(bucket, oldSlug, id, lifecycleId);
    }
  } catch (error) {
    if (changedSlug && newSlug && !written) {
      await releaseBinAlias(bucket, newSlug, id, lifecycleId);
    }
    throw error;
  }

  if (input.collectionId && (await getCollection(env, input.collectionId))?.meta.status !== "active") {
    await detachBinFromCollection(env, id, input.collectionId);
    return getBin(env, id);
  }
  await syncSearchResource(env, 'bin', id, meta, changedSlug ? oldSlug : undefined);
  return { meta, value: current.value, etag: written.httpEtag };
}

/** 原子申请 slug：空位直接创建，若原持有者已非活跃或同 Bin 则通过 CAS 接管。 */
async function claimAvailableSlug(env: Env, bucket: R2Bucket, record: BinAliasRecord): Promise<boolean> {
  if (await createBinAlias(bucket, record)) return true;
  const existing = await readBinAlias(bucket, record.slug);
  if (!existing) return Boolean(await createBinAlias(bucket, record));
  if (existing.value.binId === record.binId) {
    return Boolean(await rewriteBinAlias(bucket, record, existing.etag));
  }
  const owner = await getBinMetadata(env, existing.value.binId);
  if (owner && owner.value.slug === record.slug) return false;
  return Boolean(await rewriteBinAlias(bucket, record, existing.etag));
}

export async function getBinBySlug(env: Env, slug: string): Promise<BinRecord | null> {
  const bucket = requireDataBucket(env);
  const normalized = validateSlug(slug);
  if (!normalized) return null;

  const alias = await readBinAlias(bucket, normalized);
  if (!alias) return null;

  const binRecord = await getBin(env, alias.value.binId);
  if (!binRecord) return null;

  // Verify full ownership and lifecycle consistency
  if (binRecord.meta.slug !== normalized) return null;
  if (alias.value.lifecycleId && binRecord.meta.lifecycleId && alias.value.lifecycleId !== binRecord.meta.lifecycleId) {
    // The alias is pinned to a lifecycle that never became canonical (a lost
    // restore race). Canonical metadata owns the slug: converge and resolve
    // instead of serving a permanent 404 for a live configuration URL.
    await reconcileBinAliasToCanonical(bucket, alias.value.binId);
    return binRecord;
  }

  return binRecord;
}
