import { historyPolicySchema, LEGACY_HISTORY_POLICY, historyCandidates, type HistoryPolicy } from '../../shared/history-policy.ts';
import { isImportMarker } from '../../shared/backup.ts';
import { SystemError } from '../../shared/system.ts';
import { binMetaKey, isActiveBin, normalizeEtag, type StoredBinMeta } from './bin-state';
import { listBinVersions, type BinMeta } from './bins';
import { getJson, putJson, requireDataBucket } from './r2';
import { recordActivity } from '../activity';

const MAX_BATCH = 100;
const MAX_PAGES = 20;
const sweepKey = 'system/history-sweep.json';
type Snapshot = { value: BinMeta; etag: string };
type SweepState = { day: string; cursor: string | null; done: boolean };
const versionKey = (id: string, n: number) => 'bins/' + id + '/versions/' + String(n).padStart(6,'0') + '.json';
const conflict = () => new SystemError(412, 'etag_conflict');

async function snapshot(env: Env, id: string, allowArchived = false): Promise<Snapshot> {
  const record = await getJson<StoredBinMeta>(requireDataBucket(env), binMetaKey(id));
  if (!record || isImportMarker(record.value) || record.value.purgeState || (!allowArchived && !isActiveBin(record.value))) throw new SystemError(404,'not_found');
  return { value: record.value, etag: record.etag };
}
function policyFor(meta: BinMeta): HistoryPolicy {
  const parsed = historyPolicySchema.safeParse(meta.historyPolicy ?? LEGACY_HISTORY_POLICY);
  if (!parsed.success) throw new SystemError(503,'history_policy_unavailable');
  return parsed.data;
}
function writable(current: Snapshot, expected: string) {
  if (!expected?.trim()) throw new SystemError(428,'precondition_required');
  if (normalizeEtag(current.etag) !== normalizeEtag(expected)) throw conflict();
  if (current.value.locked) throw new SystemError(423,'bin_locked');
  if (current.value.historyPrunePending?.length) throw new SystemError(409,'history_prune_pending');
}
async function save(env: Env, current: Snapshot, value: BinMeta) {
  // R2 ETags are content-based. Claiming then clearing a prune intent must
  // never recreate the pre-prune ETag, or a delayed publisher/pin could commit
  // a reference to an already deleted version (ABA).
  const result = await putJson(requireDataBucket(env), binMetaKey(value.id), {...value, historyRevision:crypto.randomUUID()}, {
    onlyIf: { etagMatches: normalizeEtag(current.etag) },
  });
  if (!result) throw conflict();
  return result.httpEtag;
}
export async function previewHistory(env: Env, id: string, now = Date.now()) {
  const current = await snapshot(env,id);
  const policy = policyFor(current.value);
  const listing = await listBinVersions(env,id,MAX_PAGES);
  const latest = await snapshot(env,id);
  if (!listing || latest.etag !== current.etag) throw conflict();
  const candidates = current.value.historyPrunePending?.length ? [] : historyCandidates(listing.items,current.value,policy,now);
  return { etag: current.etag, policy, legacy: !current.value.historyPolicy,
    pinnedVersions: current.value.versionPins ?? [], pending: current.value.historyPrunePending?.length ?? 0,
    total: listing.total, storedBytes: listing.items.reduce((n,v)=>n+v.size,0),
    reclaimableBytes: candidates.reduce((n,v)=>n+v.size,0),
    eligibleCount: candidates.length, candidates: candidates.slice(0,MAX_BATCH) };
}
export async function setHistoryPolicy(env: Env,id:string,policy:HistoryPolicy,expected:string) {
  const current = await snapshot(env,id); writable(current,expected);
  const etag = await save(env,current,{...current.value, historyPolicy:policy});
  return {policy,etag};
}
export async function setVersionPin(env:Env,id:string,version:number,pinned:boolean,expected:string) {
  const current = await snapshot(env,id); writable(current,expected);
  if (version > current.value.currentVersion || !(await requireDataBucket(env).head(versionKey(id,version)))) throw new SystemError(404,'version_not_found');
  const pins = new Set(current.value.versionPins ?? []);
  if (pinned) pins.add(version); else pins.delete(version);
  if (pins.size > 1000) throw new SystemError(422,'history_pin_limit');
  const versionPins = [...pins].sort((a,b)=>a-b);
  const etag = await save(env,current,{...current.value,versionPins});
  return {versionPins,etag};
}
/** A CAS commit makes candidates unavailable before any irreversible deletion.
 * Publish, restore and pin operations cannot win with a stale metadata ETag.
 * A failed delete leaves a durable intent which is safe to retry. */
async function finishPending(env:Env,id:string,expected:string) {
  // An accepted intent is irreversible. It can finish after expiration or
  // archiving, but never start a fresh prune there or switch to a newer intent.
  const current = await snapshot(env,id,true);
  if (normalizeEtag(expected)!==normalizeEtag(current.etag)) throw conflict();
  const pending = current.value.historyPrunePending ?? [];
  if (!pending.length) return 0;
  if (current.value.locked) throw new SystemError(423,'bin_locked');
  const pins = new Set(current.value.versionPins ?? []);
  if (pending.length > MAX_BATCH || pending.some(v=>!Number.isSafeInteger(v)||v<1||v>=current.value.currentVersion||v===current.value.publishedVersion||pins.has(v)))
    throw new SystemError(503,'history_prune_invalid');
  await requireDataBucket(env).delete(pending.map(n=>versionKey(id,n)));
  // Concurrent ordinary mutations preserve intent via meta spread. If the
  // clear CAS fails, the next invocation retries the same idempotent delete.
  const { historyPrunePending: _, ...meta } = current.value;
  await save(env,current,meta);
  return pending.length;
}
export async function pruneHistory(env:Env,id:string,versions:number[],expected:string,now=Date.now()) {
  const current = await snapshot(env,id); writable(current,expected);
  if (!versions.length || versions.length > MAX_BATCH || new Set(versions).size !== versions.length)
    throw new SystemError(422,'validation_failed');
  const plan = await previewHistory(env,id,now);
  if (normalizeEtag(plan.etag) !== normalizeEtag(current.etag)) throw conflict();
  const allowed = new Set(plan.candidates.map(v=>v.version));
  if (versions.some(v=>!allowed.has(v))) throw new SystemError(409,'history_version_protected');
  // Persist intent in the SAME canonical record used by publish/restore/lock.
  const claimedEtag = await save(env,current,{...current.value,historyPrunePending:versions});
  try { return {deleted: await finishPending(env,id,claimedEtag), pending: false}; }
  catch { return {deleted:0,pending:true}; }
}
export async function resumeHistoryPrune(env:Env,id:string,expected:string) {
  const current = await snapshot(env,id,true);
  if (!expected?.trim()) throw new SystemError(428,'precondition_required');
  if (normalizeEtag(expected)!==normalizeEtag(current.etag)) throw conflict();
  return {deleted:await finishPending(env,id,current.etag),pending:false};
}
/** One bounded cursor page per 15-minute tick; start a new sweep once daily.
 * R2 is the cursor authority, not eventually consistent KV. */
export async function sweepHistory(env:Env,now:number) {
  if (!env.DATA || !Number.isFinite(now)) return;
  const date = new Date(now), day = date.toISOString().slice(0,10);
  const bucket = requireDataBucket(env);
  const previous = await getJson<SweepState>(bucket,sweepKey);
  if (previous?.value.done && previous.value.day===day) return;
  if ((!previous || previous.value.done) && date.getUTCHours()<4) return;
  const state = previous && !previous.value.done ? previous.value : {day,cursor:null,done:false};
  const page = await bucket.list({prefix:'bins/',delimiter:'/',limit:8,...(state.cursor ? {cursor:state.cursor}: {})});
  for (const prefix of page.delimitedPrefixes ?? []) {
    const id = prefix.slice('bins/'.length,-1);
    if (!/^[0-9a-f-]{36}$/i.test(id)) continue;
    try {
      const current = await snapshot(env,id,true);
      let deleted = 0;
      if (current.value.historyPrunePending?.length && !current.value.locked) deleted += await finishPending(env,id,current.etag);
      if (isActiveBin(current.value,now) && !current.value.locked && current.value.historyPolicy && policyFor(current.value).mode!=='all') {
        const plan = await previewHistory(env,id,now);
        if (plan.candidates.length) deleted += (await pruneHistory(env,id,plan.candidates.map(v=>v.version),plan.etag,now)).deleted;
      }
      if (deleted) await recordActivity(env,{action:'bin.history_pruned',resourceId:id,requestId:crypto.randomUUID(),identity:{actor:{type:'system',id:null},provider:'system'}});
    } catch(error) {
      if (!(error instanceof SystemError && [404,412].includes(error.status))) console.error('history_sweep_bin_failed');
    }
  }
  await putJson(bucket,sweepKey,{day:state.day,cursor:page.truncated?page.cursor:null,done:!page.truncated},{
    onlyIf:previous?{etagMatches:normalizeEtag(previous.etag)}:{etagDoesNotMatch:'*'},
  });
}
