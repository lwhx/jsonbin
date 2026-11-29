import { z } from 'zod';
import { ACTIVITY_ACTIONS, ACTIVITY_RESOURCE_TYPES, type ActivityAction, type ActivityEntry, type ActivityPage, type ActivityQuery } from '../../shared/activity';
import { base64UrlDecode, base64UrlEncode } from '../lib/crypto';
import { requireDataBucket } from './r2';

export const ACTIVITY_RETENTION = 2000;
const DATE_MAX = 8640000000000000;
const uuid = z.string().uuid();
const actions = Object.keys(ACTIVITY_ACTIONS) as [ActivityAction, ...ActivityAction[]];
const actor = z.object({ type: z.enum(['session', 'api_key', 'anonymous', 'system']), id: z.string().nullable() }).strict();
export const identitySchema = z.object({ actor, provider: z.enum(['password', 'github', 'api_key', 'anonymous', 'system']) }).strict().refine(({ actor, provider }) => {
  if (actor.type === 'anonymous' || actor.type === 'system') return provider === actor.type && actor.id === null;
  if (actor.type === 'api_key') return provider === 'api_key' && uuid.safeParse(actor.id).success;
  return provider === 'password' ? actor.id === 'local-admin' : provider === 'github' && /^\d{1,20}$/.test(actor.id ?? '');
});
const entrySchema = z.object({ id: uuid, action: z.enum(actions), resourceType: z.enum(ACTIVITY_RESOURCE_TYPES),
  resourceId: uuid.nullable(), actor, provider: z.enum(['password', 'github', 'api_key', 'anonymous', 'system']),
  timestamp: z.iso.datetime(), summary: z.string(), requestId: uuid }).strict().refine(entry => {
    const [type, summary] = ACTIVITY_ACTIONS[entry.action];
    return entry.resourceType === type && entry.summary === summary && ((type === 'auth' || type === 'system') ? entry.resourceId === null : entry.resourceId !== null)
      && identitySchema.safeParse({ actor: entry.actor, provider: entry.provider }).success;
  });
export function activityKey(timestamp: number, id: string) {
  return `activity/${String(DATE_MAX - timestamp).padStart(16, '0')}-${id}.json`;
}
function validKey(key: string) {
  const match = /^activity\/(\d{16})-([0-9a-f-]{36})\.json$/.exec(key);
  if (!match || !uuid.safeParse(match[2]).success) return false;
  const millis = DATE_MAX - Number(match[1]);
  return millis >= 0 && Number.isSafeInteger(millis) && activityKey(millis, match[2]) === key;
}
const cursorSchema = z.object({ v: z.literal(1), after: z.string().refine(key => key.startsWith('activity/') && new TextEncoder().encode(key).length <= 1024), action: z.enum(actions).nullable(),
  resourceType: z.enum(ACTIVITY_RESOURCE_TYPES).nullable() }).strict();
function decodeCursor(query: ActivityQuery) {
  if (query.cursor === undefined) return undefined;
  try {
    if (query.cursor.length > 16384 || !/^[A-Za-z0-9_-]+$/.test(query.cursor)) throw new Error();
    const value = cursorSchema.parse(JSON.parse(new TextDecoder().decode(base64UrlDecode(query.cursor))));
    if (value.action !== (query.action ?? null) || value.resourceType !== (query.resourceType ?? null)) throw new Error();
    return value.after;
  } catch { throw new Error('invalid_activity_query'); }
}
/** Body fetches per span; the 40-GET budget still bounds the whole request. */
const ACTIVITY_FETCH_CONCURRENCY = 4;
export async function listActivity(env: Env, query: ActivityQuery): Promise<ActivityPage> {
  let after = decodeCursor(query);
  const bucket = requireDataBucket(env), items: ActivityEntry[] = [];
  const limit = query.limit ?? 50;
  let scanned = 0, gets = 0;
  let cursor: string | undefined;
  const result = (more: boolean): ActivityPage => ({ items, retentionLimit: ACTIVITY_RETENTION,
    nextCursor: more && after ? base64UrlEncode(JSON.stringify({ v: 1, after, action: query.action ?? null, resourceType: query.resourceType ?? null })) : null });
  while (scanned < 1000) {
    const page = await bucket.list({ prefix: 'activity/', cursor, startAfter: cursor ? undefined : after, limit: 200, include: ['customMetadata'] });
    let spanStart = 0;
    while (spanStart < page.objects.length) {
      // Walk one bounded span: gather up to ACTIVITY_FETCH_CONCURRENCY fetch
      // candidates while applying the same sync stop points as a serial walk
      // (40 GETs / 1000 scanned keys). The resume cursor only ever advances to
      // positions whose results have been committed below.
      const candidates: { index: number; key: string; metadata: Record<string, string> | undefined }[] = [];
      const scannedAtSpanStart = scanned;
      let spanEnd = spanStart, syncStopAt = -1;
      for (; spanEnd < page.objects.length; spanEnd++) {
        const object = page.objects[spanEnd]; scanned++;
        // Every scanned key advances the list marker; only canonical keys are read.
        after = object.key;
        if (validKey(object.key)) {
          const metadata = object.customMetadata;
          if ((!query.action || metadata?.action === query.action) && (!query.resourceType || metadata?.resourceType === query.resourceType)) {
            gets++;
            candidates.push({ index: spanEnd, key: object.key, metadata });
            if (gets >= 40) { syncStopAt = spanEnd; spanEnd++; break; }
            // 严格执行每轮并发上限，避免单页一次并发过多 R2 GET
            if (candidates.length >= ACTIVITY_FETCH_CONCURRENCY) { spanEnd++; break; }
          }
        }
        if (scanned >= 1000) { syncStopAt = spanEnd; spanEnd++; break; }
      }
      const bodies = await Promise.all(candidates.map(candidate => bucket.get(candidate.key)
        .then(stored => stored ? stored.json().catch(() => null) : null)));
      for (let position = spanStart; position < spanEnd; position++) {
        const slot = candidates.findIndex(candidate => candidate.index === position);
        if (slot >= 0) {
          const candidate = candidates[slot], data = bodies[slot];
          if (data != null) {
            const parsed = entrySchema.safeParse(data);
            if (parsed.success && activityKey(Date.parse(parsed.data.timestamp), parsed.data.id) === candidate.key
              && candidate.metadata?.action === parsed.data.action && candidate.metadata?.resourceType === parsed.data.resourceType) items.push(parsed.data);
          }
          if (items.length >= limit) {
            // A mid-span stop must forget keys that were only prefetched ahead of it.
            scanned = scannedAtSpanStart + (position - spanStart + 1);
            after = page.objects[position].key;
            return result(position < page.objects.length - 1 || page.truncated);
          }
        }
        if (position === syncStopAt) return result(position < page.objects.length - 1 || page.truncated);
      }
      spanStart = spanEnd;
    }
    if (!page.truncated) return result(false);
    cursor = page.cursor;
  }
  return result(true);
}

export async function appendActivity(env: Env, input: import('../../shared/activity').ActivityInput): Promise<ActivityEntry> {
  const checked = z.object({ action: z.enum(actions), resourceId: uuid.nullable(), identity: identitySchema, requestId: uuid }).strict().parse(input);
  const [resourceType, summary] = ACTIVITY_ACTIONS[checked.action];
  if ((resourceType === 'auth' || resourceType === 'system') !== (checked.resourceId === null)) throw new Error('invalid_activity');
  const bucket = requireDataBucket(env), timestamp = Date.now();
  for (let attempt = 0; attempt < 3; attempt++) {
    const id = crypto.randomUUID();
    const entry: ActivityEntry = { id, action: checked.action, resourceType, resourceId: checked.resourceId,
      actor: { type: checked.identity.actor.type, id: checked.identity.actor.id }, provider: checked.identity.provider,
      timestamp: new Date(timestamp).toISOString(), summary, requestId: checked.requestId };
    const written = await bucket.put(activityKey(timestamp, id), JSON.stringify(entry), {
      onlyIf: { etagDoesNotMatch: '*' }, httpMetadata: { contentType: 'application/json; charset=utf-8' },
      customMetadata: { action: entry.action, resourceType: entry.resourceType },
    });
    if (written) return entry;
  }
  throw new Error('activity_create_conflict');
}

export async function pruneActivity(env: Env): Promise<{ deleted: number }> {
  const bucket = requireDataBucket(env);
  let after: string | undefined, retained = 0, deleted = 0;
  while (true) {
    const page = await bucket.list({ prefix: 'activity/', startAfter: after, limit: 1000 });
    const keys: string[] = [];
    for (const object of page.objects) {
      if (validKey(object.key) && ++retained > ACTIVITY_RETENTION) keys.push(object.key);
    }
    if (keys.length) { await bucket.delete(keys); deleted += keys.length; }
    if (!page.truncated || page.objects.length === 0) break;
    after = page.objects.at(-1)!.key;
  }
  return { deleted };
}
