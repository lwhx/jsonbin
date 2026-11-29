export type JsonBinOptions = {
  baseUrl: string;
  token?: string;
  timeoutMs?: number;
};

/** JSON Schema 定义支持标准对象 Schema 与布尔 Schema（true/false）。 */
export type JsonSchema = boolean | Record<string, unknown>;

export type HistoryPolicy = {
  mode: "all" | "count" | "time" | "both";
  maxVersions: number | null;
  maxAgeDays: number | null;
  graceHours: number;
  protectCurrent: true;
  protectPublished: true;
  protectPinned: true;
  skipLocked: true;
};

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
  publishedVersion?: number | null;
  publishedAt?: string | null;
  contentSearchMode?: "off" | "keys" | "all";
  historyPolicy?: HistoryPolicy;
  versionPins?: number[];
  size: number;
  locked: boolean;
  schemaLocked: boolean;
  createdAt: string;
  updatedAt: string;
  expiresAt: string | null;
};

export type BinRecord<T = unknown> = {
  meta: BinMeta;
  value: T;
  etag: string;
};

/** getVersion 返回的扁平版本对象（不包裹 meta/value）。 */
export type BinVersionRecord<T = unknown> = {
  id: string;
  version: number;
  createdAt: string;
  size: number;
  value: T;
  etag: string;
};

export type BinVersionSummary = {
  version: number;
  createdAt: string;
  size: number;
  message?: string;
};

export type BinVersionList = {
  items: BinVersionSummary[];
  currentVersion: number;
  total: number;
  nextCursor?: string | null;
};

/** 元数据搜索使用游标分页，无 total 字段；无下一页时 nextCursor 为 null。 */
export type SearchMetadataResult = {
  items: Array<Record<string, unknown> & { id: string; type: string }>;
  nextCursor: string | null;
  source: "kv" | "r2";
};

/** 回收站中的 Bin 快照：恢复与彻底删除均需提供其精确 ETag。 */
export type TrashEntry = {
  meta: BinMeta & { deletedAt: string };
  etag: string;
  status: "deleted" | "expired" | "purging";
};

export type CreateBinInput<T = unknown> = {
  name: string;
  value: T;
  slug?: string | null;
  tags?: string[];
  favorite?: boolean;
  pinned?: boolean;
  description?: string;
  visibility?: "private" | "public";
  collectionId?: string | null;
  schemaId?: string | null;
  schemaRevision?: number | null;
  schemaLocked?: boolean;
  expiresAt?: string | null;
};

export type JsonPatchOperation =
  | { op: "add"; path: string; value: unknown }
  | { op: "remove"; path: string }
  | { op: "replace"; path: string; value: unknown }
  | { op: "move"; from: string; path: string }
  | { op: "copy"; from: string; path: string }
  | { op: "test"; path: string; value: unknown };

export type CollectionMeta = {
  id: string;
  name: string;
  description: string;
  slug: string;
  createdAt: string;
  updatedAt: string;
  status: "active" | "deleting" | "deleted";
};

export type CollectionListItem = CollectionMeta & {
  binCount: number;
};

export type CollectionRecord = {
  meta: CollectionMeta;
  etag: string;
  binCount?: number;
};

export type SchemaMeta = {
  id: string;
  name: string;
  description: string;
  currentRevision: number;
  createdAt: string;
  updatedAt: string;
  status: "active" | "deleted";
};

export type SchemaRecord = {
  meta: SchemaMeta;
  schema: JsonSchema;
  etag: string;
};
