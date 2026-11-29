import { z } from 'zod';

export const historyPolicySchema = z.object({
  mode: z.enum(['all', 'count', 'time', 'both']),
  maxVersions: z.number().int().min(1).max(10000).nullable(),
  maxAgeDays: z.number().int().min(1).max(3650).nullable(),
  graceHours: z.number().int().min(1).max(720),
  protectCurrent: z.literal(true),
  protectPublished: z.literal(true),
  protectPinned: z.literal(true),
  skipLocked: z.literal(true),
}).strict().refine(p =>
  (p.maxVersions !== null) === (p.mode === 'count' || p.mode === 'both') &&
  (p.maxAgeDays !== null) === (p.mode === 'time' || p.mode === 'both'));
export type HistoryPolicy = z.infer<typeof historyPolicySchema>;
export const DEFAULT_HISTORY_POLICY: HistoryPolicy = {
  mode: 'count', maxVersions: 50, maxAgeDays: null, graceHours: 72,
  protectCurrent: true, protectPublished: true, protectPinned: true, skipLocked: true,
};
export const LEGACY_HISTORY_POLICY: HistoryPolicy = {
  ...DEFAULT_HISTORY_POLICY, mode: 'all', maxVersions: null,
};
export const versionPinsSchema = z.array(z.number().int().positive().max(Number.MAX_SAFE_INTEGER))
  .max(1000).refine(v => new Set(v).size === v.length);
export type HistoryVersion = { version: number; createdAt: string; size: number };
export function historyCandidates<T extends HistoryVersion>(
  versions: T[], meta: { currentVersion: number; publishedVersion?: number | null; versionPins?: number[]; locked: boolean },
  policy: HistoryPolicy, now = Date.now(),
): T[] {
  if (policy.mode === 'all' || meta.locked) return [];
  const pinned = new Set(meta.versionPins ?? []);
  // A newer-than-current object may belong to a failed/in-flight append. Never
  // collect it, or reuse its number. Grace-period files don't consume N slots.
  const mature = versions.filter(v =>
    v.version < meta.currentVersion && v.version !== meta.publishedVersion &&
    !pinned.has(v.version) && Number.isFinite(Date.parse(v.createdAt)) &&
    now - Date.parse(v.createdAt) >= policy.graceHours * 3600000
  ).sort((a,b) => b.version - a.version);
  return mature.filter((v,i) =>
    (policy.maxVersions !== null && i >= policy.maxVersions) ||
    (policy.maxAgeDays !== null && now - Date.parse(v.createdAt) >= policy.maxAgeDays * 86400000)
  ).sort((a,b) => a.version - b.version);
}
