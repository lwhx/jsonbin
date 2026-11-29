import type { BinRecord, MetadataInput, BinVersionRecord, BinVersionList } from "./types";

import type { HistoryPolicy } from '../../../shared/history-policy.ts';
import type { SchemaIssue } from "../schemas/api";

const endpoint = "/api/v1/bins";
const messages: Record<number, string> = {
  0: "无法连接 Worker API，请检查网络后重试。",
  401: "登录已过期，请重新登录。",
  404: "数据仓不存在、已删除或已到期。可到回收站检查并恢复。",
  409: "集合已删除或正在删除，请重新选择集合。当前草稿已保留。",
  412: "数据已被其他请求修改。请重新加载后再保存；当前草稿已保留。",
  422: "内容校验失败，请检查输入。",
  423: "数据仓已锁定，无法修改。当前草稿已保留。",
  428: "请重新加载当前版本后再操作。",
};
export class BinApiError extends Error {
  status: number;
  issues: SchemaIssue[];
  constructor(status: number, issues: SchemaIssue[] = [], code?: string) {
    const schemaMessages: Record<string, string> = {
      schema_validation_failed: "JSON 不符合绑定的模型，当前草稿已保留。",
      schema_locked: "模型绑定已锁定，请先单独解除模型锁定并保存。",
      schema_unavailable: "模型已删除或不可用，请重新选择。",
      schema_required: "请先绑定数据模型，再锁定或升级修订。",
      history_prune_pending: "历史清理尚未完成，请先继续清理后再操作。",
      history_version_protected: "版本已受保护或清理候选已变化，请刷新后重新预览。",
      history_scan_limit: "历史版本超过单次扫描上限，请联系管理员处理。",
      version_not_found: "目标历史版本不存在或已被清理，请刷新版本列表。",
      version_missing: "当前版本正文缺失，请联系管理员核查存储。",
    };
    super((code && schemaMessages[code]) || messages[status] || "操作失败，请稍后重试。当前草稿已保留。");
    this.status = status; this.issues = issues;
  }
}
async function request(url: string, init: RequestInit = {}, allow304 = false): Promise<Response> {
  let response: Response;
  try { response = await fetch(url, { ...init, credentials: "include" }); }
  catch (error) {
    if (init.signal?.aborted) throw error;
    throw new BinApiError(0);
  }
  if (!response.ok && !(allow304 && response.status === 304)) {
    const body = await response.json().catch(() => ({})) as { error?: string; issues?: SchemaIssue[] };
    throw new BinApiError(response.status, body.issues?.filter(issue => typeof issue.path === "string") ?? [], body.error);
  }
  return response;
}
async function recordResponse(response: Response): Promise<BinRecord> {
  const record = await response.json() as BinRecord;
  return { ...record, etag: response.headers.get("ETag") ?? record.etag };
}
export async function getBin(id: string, base = endpoint, signal?: AbortSignal) {
  return recordResponse(await request(`${base}/${encodeURIComponent(id)}`, { signal }));
}
/** Revalidate a cached Bin without downloading the unchanged JSON body. */
export async function getBinIfChanged(id: string, cached: BinRecord | undefined, base = endpoint, signal?: AbortSignal): Promise<BinRecord> {
  const response = await request(`${base}/${encodeURIComponent(id)}`, {
    signal,
    ...(cached?.etag ? { headers: { "If-None-Match": cached.etag } } : {}),
  }, true);
  if (response.status === 304) {
    // Never return an empty 304 as a Bin. A missing local snapshot gets a fresh GET.
    return cached ?? getBin(id, base, signal);
  }
  return recordResponse(response);
}

export async function saveBin(id: string, value: unknown, etag: string, base = endpoint, message?: string) {
  return recordResponse(await request(`${base}/${encodeURIComponent(id)}`, {
    method: "PUT", headers: {
      "Content-Type": "application/json", "If-Match": etag,
      ...(message ? { "X-JSONBin-Message": encodeURIComponent(message) } : {}),
    },
    body: JSON.stringify({ value }),
  }));
}
export async function saveBinMetadata(id: string, input: Partial<MetadataInput> & { locked?: boolean }, etag: string, base = endpoint) {
  return recordResponse(await request(`${base}/${encodeURIComponent(id)}/meta`, {
    method: "PATCH", headers: { "Content-Type": "application/json", "If-Match": etag },
    body: JSON.stringify(input),
  }));
}
export async function removeBin(id: string, base = endpoint, etag?: string) {
  await request(`${base}/${encodeURIComponent(id)}`, { method: "DELETE", headers: etag ? { "If-Match": etag } : undefined });
}

export async function listBinVersions(id: string, base = endpoint, signal?: AbortSignal, page?: {limit:number;before?:string}): Promise<BinVersionList> {
  const params = page ? '?' + new URLSearchParams({limit:String(page.limit),...(page.before?{before:page.before}:{})}) : '';
  return (await request(`${base}/${encodeURIComponent(id)}/versions${params}`, { signal })).json();
}
export async function getBinVersion(id: string, version: number, base = endpoint, signal?: AbortSignal): Promise<BinVersionRecord> {
  const response = await request(`${base}/${encodeURIComponent(id)}/versions/${version}`, { signal });
  const record = await response.json() as BinVersionRecord;
  return { ...record, etag: response.headers.get("ETag") ?? record.etag };
}
export async function restoreBinVersion(id: string, version: number, etag: string, base = endpoint) {
  return recordResponse(await request(`${base}/${encodeURIComponent(id)}/versions/${version}/restore`, {
    method: "POST", headers: { "If-Match": etag },
  }));
}
export async function publishBinVersion(id: string, version: number, etag: string, base = endpoint): Promise<BinRecord> {
  return recordResponse(await request(`${base}/${encodeURIComponent(id)}/publish`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "If-Match": etag },
    body: JSON.stringify({ version }),
  }));
}
export async function cloneBinRecord(id: string, etag: string, base = endpoint): Promise<BinRecord> {
  return recordResponse(await request(`${base}/${encodeURIComponent(id)}/clone`, {
    method: "POST",
    headers: { "If-Match": etag },
  }));
}

export type HistoryPreview = { etag: string; policy: HistoryPolicy; legacy: boolean; pinnedVersions: number[]; pending: number; total: number; storedBytes: number; reclaimableBytes: number; eligibleCount: number; candidates: BinVersionList["items"] };
export async function historyStats(id: string, signal?: AbortSignal): Promise<HistoryPreview> {
  return (await request(endpoint + "/" + encodeURIComponent(id) + "/versions/stats", { signal })).json();
}
export async function previewHistoryPrune(id: string, signal?: AbortSignal): Promise<HistoryPreview> {
  return (await request(endpoint + "/" + encodeURIComponent(id) + "/versions/prune/preview", { method: "POST", signal })).json();
}
export async function changeHistory(id: string, action: "policy" | "prune" | "prune/resume" | number, etag: string, body?: unknown) {
  const method = action === "policy" || typeof action === "number" ? "PATCH" : "POST";
  return (await request(endpoint + "/" + encodeURIComponent(id) + "/versions/" + action, { method, headers: { "Content-Type": "application/json", "If-Match": etag }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })).json();
}
