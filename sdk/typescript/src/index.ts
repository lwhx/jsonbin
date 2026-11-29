import { mapHttpError } from "./errors.js";
import type {
  JsonBinOptions,
  JsonSchema,
  BinRecord,
  BinMeta,
  BinVersionList,
  BinVersionRecord,
  CollectionListItem,
  CollectionRecord,
  CreateBinInput,
  JsonPatchOperation,
  SchemaMeta,
  SchemaRecord,
  SearchMetadataResult,
  TrashEntry,
} from "./types.js";

export * from "./errors.js";
export * from "./types.js";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** 对单个 URL 路径段进行编码，防止路径遍历与参数注入。 */
function encodeSegment(value: string | number): string {
  return encodeURIComponent(String(value));
}

export class JsonBinClient {
  private baseUrl: string;
  private token?: string;
  private timeoutMs: number;

  constructor(options: JsonBinOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.token = options.token;
    this.timeoutMs = options.timeoutMs ?? 30000;
  }

  private async request<T = any>(
    path: string,
    init: RequestInit & { ifMatch?: string; ifNoneMatch?: string } = {},
  ): Promise<{ data: T; etag: string; status: number; headers: Headers }> {
    const url = `${this.baseUrl}/api/v1${path.startsWith("/") ? path : `/${path}`}`;
    const headers = new Headers(init.headers);

    if (this.token && !headers.has("Authorization")) {
      headers.set("Authorization", `Bearer ${this.token}`);
    }
    if (init.ifMatch) {
      headers.set("If-Match", init.ifMatch);
    }
    if (init.ifNoneMatch) {
      headers.set("If-None-Match", init.ifNoneMatch);
    }

    const controller = new AbortController();
    const externalSignal = init.signal;
    const onExternalAbort = () => controller.abort(externalSignal?.reason);

    // 同步处理已预中止的外部信号，并在请求结束时清理监听器，避免监听器泄漏。
    if (externalSignal) {
      if (externalSignal.aborted) {
        controller.abort(externalSignal.reason);
      } else {
        externalSignal.addEventListener("abort", onExternalAbort, { once: true });
      }
    }

    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const { ifMatch: _ifMatch, ifNoneMatch: _ifNoneMatch, ...fetchInit } = init;
      const res = await fetch(url, {
        ...fetchInit,
        headers,
        // 显式禁止自动跟随重定向，防止 Authorization 凭据泄露。
        redirect: "error",
        signal: controller.signal,
      });

      const etag = res.headers.get("ETag") || "";

      if (res.status === 304) {
        return { data: null as any, etag, status: 304, headers: res.headers };
      }

      const text = await res.text();
      let body: any = null;
      if (text) {
        try {
          body = JSON.parse(text);
        } catch {
          body = text;
        }
      }

      if (!res.ok) {
        throw mapHttpError(res.status, body, res.headers);
      }

      return { data: body as T, etag, status: res.status, headers: res.headers };
    } finally {
      clearTimeout(timer);
      if (externalSignal) {
        externalSignal.removeEventListener("abort", onExternalAbort);
      }
    }
  }

  readonly bins = {
    list: async (params?: { tag?: string; favorite?: boolean; pinned?: boolean }): Promise<{ items: BinMeta[]; total: number }> => {
      const q = new URLSearchParams();
      if (params?.tag) q.set("tag", params.tag);
      if (params?.favorite !== undefined) q.set("favorite", String(params.favorite));
      if (params?.pinned !== undefined) q.set("pinned", String(params.pinned));
      const qs = q.toString();
      const res = await this.request<{ items: BinMeta[]; total: number }>(`/bins${qs ? `?${qs}` : ""}`);
      return res.data;
    },

    getById: async <T = unknown>(id: string, options?: { ifNoneMatch?: string }): Promise<BinRecord<T> | { modified: false; etag: string }> => {
      const res = await this.request<BinRecord<T>>(`/bins/${encodeSegment(id)}`, { ifNoneMatch: options?.ifNoneMatch });
      if (res.status === 304) return { modified: false, etag: res.etag };
      return res.data;
    },

    getBySlug: async <T = unknown>(slug: string, options?: { ifNoneMatch?: string }): Promise<BinRecord<T> | { modified: false; etag: string }> => {
      const res = await this.request<BinRecord<T>>(`/b/${encodeSegment(slug)}`, { ifNoneMatch: options?.ifNoneMatch });
      if (res.status === 304) return { modified: false, etag: res.etag };
      return res.data;
    },

    getPublishedById: async <T = unknown>(id: string, options?: { ifNoneMatch?: string }): Promise<BinRecord<T> | { modified: false; etag: string }> => {
      const res = await this.request<BinRecord<T>>(`/bins/${encodeSegment(id)}/published`, { ifNoneMatch: options?.ifNoneMatch });
      if (res.status === 304) return { modified: false, etag: res.etag };
      return res.data;
    },

    getPublishedBySlug: async <T = unknown>(slug: string, options?: { ifNoneMatch?: string }): Promise<BinRecord<T> | { modified: false; etag: string }> => {
      const res = await this.request<BinRecord<T>>(`/b/${encodeSegment(slug)}/published`, { ifNoneMatch: options?.ifNoneMatch });
      if (res.status === 304) return { modified: false, etag: res.etag };
      return res.data;
    },

    get: async <T = unknown>(idOrSlug: string, options?: { ifNoneMatch?: string }): Promise<BinRecord<T> | { modified: false; etag: string }> => {
      const encoded = encodeSegment(idOrSlug);
      const path = UUID_PATTERN.test(idOrSlug) ? `/bins/${encoded}` : `/b/${encoded}`;
      const res = await this.request<BinRecord<T>>(path, { ifNoneMatch: options?.ifNoneMatch });
      if (res.status === 304) {
        return { modified: false, etag: res.etag };
      }
      return res.data;
    },

    getPublished: async <T = unknown>(idOrSlug: string, options?: { ifNoneMatch?: string }): Promise<BinRecord<T> | { modified: false; etag: string }> => {
      const encoded = encodeSegment(idOrSlug);
      const path = UUID_PATTERN.test(idOrSlug) ? `/bins/${encoded}/published` : `/b/${encoded}/published`;
      const res = await this.request<BinRecord<T>>(path, { ifNoneMatch: options?.ifNoneMatch });
      if (res.status === 304) {
        return { modified: false, etag: res.etag };
      }
      return res.data;
    },

    create: async <T = unknown>(input: CreateBinInput<T>): Promise<BinRecord<T>> => {
      const res = await this.request<BinRecord<T>>("/bins", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(input),
      });
      return res.data;
    },

    update: async <T = unknown>(id: string, value: T, options: { etag: string; message?: string }): Promise<BinRecord<T>> => {
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (options.message) {
        headers["X-JSONBin-Message"] = encodeURIComponent(options.message);
      }
      const res = await this.request<BinRecord<T>>(`/bins/${encodeSegment(id)}`, {
        method: "PUT",
        headers,
        ifMatch: options.etag,
        body: JSON.stringify({ value }),
      });
      return res.data;
    },

    mergePatch: async <T = unknown>(id: string, patch: unknown, options: { etag: string }): Promise<BinRecord<T>> => {
      const res = await this.request<BinRecord<T>>(`/bins/${encodeSegment(id)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/merge-patch+json" },
        ifMatch: options.etag,
        body: JSON.stringify(patch),
      });
      return res.data;
    },

    jsonPatch: async <T = unknown>(id: string, patch: JsonPatchOperation[], options: { etag: string }): Promise<BinRecord<T>> => {
      const res = await this.request<BinRecord<T>>(`/bins/${encodeSegment(id)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json-patch+json" },
        ifMatch: options.etag,
        body: JSON.stringify(patch),
      });
      return res.data;
    },

    publish: async (id: string, options: { version?: number; etag: string }): Promise<BinRecord> => {
      const res = await this.request<BinRecord>(`/bins/${encodeSegment(id)}/publish`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        ifMatch: options.etag,
        body: JSON.stringify(options.version !== undefined ? { version: options.version } : {}),
      });
      return res.data;
    },

    rollback: async (id: string, options: { version: number; etag: string }): Promise<BinRecord> => {
      const res = await this.request<BinRecord>(`/bins/${encodeSegment(id)}/rollback`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        ifMatch: options.etag,
        body: JSON.stringify({ version: options.version }),
      });
      return res.data;
    },

    clone: async (id: string, options: { etag: string }): Promise<BinRecord> => {
      const res = await this.request<BinRecord>(`/bins/${encodeSegment(id)}/clone`, {
        method: "POST",
        ifMatch: options.etag,
      });
      return res.data;
    },

    delete: async (id: string, options?: { etag?: string }): Promise<{ ok: boolean }> => {
      const res = await this.request<{ ok: boolean }>(`/bins/${encodeSegment(id)}`, {
        method: "DELETE",
        ifMatch: options?.etag,
      });
      return res.data;
    },

    listVersions: async (id: string, options?: { limit?: number; before?: string }): Promise<BinVersionList> => {
      const q = new URLSearchParams();
      if (options?.limit !== undefined) q.set("limit", String(options.limit));
      if (options?.before !== undefined) q.set("before", options.before);
      const qs = q.toString();
      const res = await this.request<BinVersionList>(`/bins/${encodeSegment(id)}/versions${qs ? `?${qs}` : ""}`);
      return res.data;
    },

    getVersion: async <T = unknown>(id: string, version: number): Promise<BinVersionRecord<T>> => {
      const res = await this.request<BinVersionRecord<T>>(`/bins/${encodeSegment(id)}/versions/${encodeSegment(version)}`);
      return res.data;
    },
  };

  readonly search = {
    metadata: async (query: string, options?: { type?: "all" | "bin" | "collection" | "schema"; limit?: number; cursor?: string }): Promise<SearchMetadataResult> => {
      const q = new URLSearchParams({
        q: query,
        type: options?.type ?? "all",
        limit: String(options?.limit ?? 20),
      });
      if (options?.cursor) q.set("cursor", options.cursor);
      const res = await this.request<SearchMetadataResult>(`/search?${q.toString()}`);
      return res.data;
    },
    content: async (query: string, mode?: "keys" | "all") => {
      const q = new URLSearchParams({ q: query });
      if (mode) q.set("mode", mode);
      const res = await this.request<{ items: any[]; total: number }>(`/search/content?${q.toString()}`);
      return res.data;
    },
  };

  readonly collections = {
    list: async (): Promise<{ items: CollectionListItem[]; total: number }> => {
      const res = await this.request<{ items: CollectionListItem[]; total: number }>("/collections");
      return res.data;
    },
    get: async (id: string): Promise<CollectionRecord> => {
      const res = await this.request<CollectionRecord>(`/collections/${encodeSegment(id)}`);
      return res.data;
    },
    create: async (input: { name: string; description?: string }): Promise<CollectionRecord> => {
      const res = await this.request<CollectionRecord>("/collections", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(input),
      });
      return res.data;
    },
    update: async (id: string, input: { name?: string; description?: string }, options: { etag: string }): Promise<CollectionRecord> => {
      const res = await this.request<CollectionRecord>(`/collections/${encodeSegment(id)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        ifMatch: options.etag,
        body: JSON.stringify(input),
      });
      return res.data;
    },
    delete: async (id: string, options: { etag: string }): Promise<{ ok: boolean; detached: number }> => {
      const res = await this.request<{ ok: boolean; detached: number }>(`/collections/${encodeSegment(id)}`, {
        method: "DELETE",
        ifMatch: options.etag,
      });
      return res.data;
    },
  };

  readonly schemas = {
    list: async (): Promise<{ items: SchemaMeta[]; total: number }> => {
      const res = await this.request<{ items: SchemaMeta[]; total: number }>("/schemas");
      return res.data;
    },
    get: async (id: string): Promise<SchemaRecord> => {
      const res = await this.request<SchemaRecord>(`/schemas/${encodeSegment(id)}`);
      return res.data;
    },
    create: async (input: { name: string; description?: string; schema: JsonSchema }): Promise<SchemaRecord> => {
      const res = await this.request<SchemaRecord>("/schemas", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(input),
      });
      return res.data;
    },
    update: async (id: string, input: { name: string; description?: string; schema: JsonSchema }, options: { etag: string }): Promise<SchemaRecord> => {
      const res = await this.request<SchemaRecord>(`/schemas/${encodeSegment(id)}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        ifMatch: options.etag,
        body: JSON.stringify(input),
      });
      return res.data;
    },
    delete: async (id: string, options: { etag: string }): Promise<{ ok: boolean }> => {
      const res = await this.request<{ ok: boolean }>(`/schemas/${encodeSegment(id)}`, {
        method: "DELETE",
        ifMatch: options.etag,
      });
      return res.data;
    },
    validate: async (id: string, value: unknown): Promise<{ valid: boolean; issues?: any[]; revision: number }> => {
      const res = await this.request<{ valid: boolean; issues?: any[]; revision: number }>(`/schemas/${encodeSegment(id)}/validate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ value }),
      });
      return res.data;
    },
  };

  // API Key 管理接口仅允许管理员 Session 调用，当前客户端仅面向 Bearer API Key，故不予暴露。
  readonly trash = {
    list: async (): Promise<{ items: TrashEntry[]; total: number }> => {
      const res = await this.request<{ items: TrashEntry[]; total: number }>("/trash/bins");
      return res.data;
    },
    restore: async (id: string, options: { etag: string }): Promise<BinRecord> => {
      const res = await this.request<BinRecord>(`/trash/bins/${encodeSegment(id)}/restore`, {
        method: "POST",
        ifMatch: options.etag,
      });
      return res.data;
    },
    purge: async (id: string, options: { etag: string }): Promise<{ ok: boolean }> => {
      const res = await this.request<{ ok: boolean }>(`/trash/bins/${encodeSegment(id)}`, {
        method: "DELETE",
        ifMatch: options.etag,
      });
      return res.data;
    },
    /**
     * 仅永久清理调用方显式确认的快照列表。API 刻意不提供“一键清空全部”形式，
     * 每条记录都必须携带调用方确认过的回收站 ETag。
     */
    purgeMany: async (items: Array<{ id: string; etag: string }>): Promise<{ results: Array<{ id: string; status: number }> }> => {
      const res = await this.request<{ results: Array<{ id: string; status: number }> }>("/trash/bins/purge", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ items }),
      });
      return res.data;
    },
  };
}

export const JsonBin = JsonBinClient;
