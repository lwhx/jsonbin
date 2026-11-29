#!/usr/bin/env node
/**
 * JSONBin 官方独立 Model Context Protocol (MCP) Server。
 * 通过标准 JSONBin HTTP API（@jsonbin/client）向 AI 编程代理暴露受控工具能力。
 */

import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  JsonBinClient,
  JsonBinError,
  ValidationError,
  type JsonPatchOperation,
} from "../sdk/typescript/dist/index.js";
import pkg from "../package.json" with { type: "json" };

const SERVER_NAME = "jsonbin-mcp";
const SERVER_VERSION = pkg.version;
/** 本服务支持的协议版本；initialize 将回显受支持的请求版本。 */
const SUPPORTED_PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const DEFAULT_PROTOCOL_VERSION = "2025-06-18";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function getClient() {
  const url = process.env.JSONBIN_URL || "http://localhost:8787";
  const token = process.env.JSONBIN_TOKEN || "";
  return new JsonBinClient({
    baseUrl: url,
    token,
  });
}

/** 构造统一的参数校验失败异常（映射到 MCP 稳定错误码 validation_failed）。 */
function validationError(field: string, message: string): ValidationError {
  return new ValidationError("validation_failed", {
    error: "validation_failed",
    issues: [{ path: [field], message }],
  });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertUuid(value: unknown, field = "id"): string {
  if (typeof value !== "string" || !UUID_PATTERN.test(value)) {
    throw validationError(field, `${field} must be a valid UUID`);
  }
  return value;
}

function assertIdOrSlug(value: unknown, field = "idOrSlug"): string {
  if (typeof value !== "string") {
    throw validationError(field, `${field} must be a non-empty string`);
  }
  const trimmed = value.trim();
  if (
    !trimmed ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    trimmed.includes("..") ||
    trimmed.includes("?") ||
    trimmed.includes("#") ||
    /[\u0000-\u001f\u007f]/.test(trimmed)
  ) {
    throw validationError(field, `${field} contains invalid characters`);
  }
  return trimmed;
}

function assertNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw validationError(field, `${field} must be a non-empty string`);
  }
  return value;
}

function assertOptionalString(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    throw validationError(field, `${field} must be a string`);
  }
  return value;
}

function assertOptionalBoolean(value: unknown, field: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") {
    throw validationError(field, `${field} must be a boolean`);
  }
  return value;
}

function assertPositiveInteger(value: unknown, field: string, max?: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw validationError(field, `${field} must be a positive integer`);
  }
  if (max !== undefined && value > max) {
    throw validationError(field, `${field} must be <= ${max}`);
  }
  return value;
}

/**
 * 将错误映射为与 Worker 远端 MCP 传输层一致的稳定错误词表。
 * 非 JsonBinError 异常统一返回 server_error，避免泄露内部实现细节。
 */
export function normalizeErrorPayload(err: unknown): Record<string, unknown> {
  if (!(err instanceof JsonBinError)) {
    return { error: "server_error", message: "Operation failed" };
  }
  const codeAliases: Record<string, string> = {
    unauthorized: "authentication_failed",
    insufficient_scope: "permission_denied",
    rate_limit_exceeded: "rate_limited",
  };
  const statusCodes: Record<number, string> = {
    400: "validation_failed",
    401: "authentication_failed",
    403: "permission_denied",
    404: "not_found",
    409: "conflict",
    412: "etag_conflict",
    422: "validation_failed",
    423: "bin_locked",
    428: "precondition_required",
    429: "rate_limited",
  };
  const body = isPlainObject(err.data) ? err.data : {};
  const raw = typeof body.error === "string" ? body.error : "";
  const code = codeAliases[raw] || raw || statusCodes[err.statusCode] || "server_error";

  const payload: Record<string, unknown> = { error: code, statusCode: err.statusCode };
  if (Array.isArray(body.issues)) payload.issues = body.issues;
  if (Array.isArray(body.requiredScopes)) payload.requiredScopes = body.requiredScopes;
  return payload;
}

type ToolHandler = (args: Record<string, unknown>) => Promise<unknown>;

const tools: Record<
  string,
  {
    description: string;
    parameters: Record<string, unknown>;
    handler: ToolHandler;
  }
> = {
  create_bin: {
    description: "Create a new bin with an initial JSON value (version 1).",
    parameters: {
      type: "object",
      required: ["name", "value"],
      properties: {
        name: { type: "string", description: "Bin name (1-160 chars)" },
        value: { description: "Initial JSON value" },
        slug: { type: "string", description: "Optional custom slug alias" },
        description: { type: "string", description: "Optional description" },
        tags: { type: "array", items: { type: "string" }, description: "Optional tags" },
        visibility: { type: "string", enum: ["private", "public"], description: "Optional visibility (default private)" },
        collectionId: { type: "string", description: "Optional collection UUID to create the bin in (collection-restricted keys can only create inside a granted collection)" },
      },
    },
    handler: async (args) => {
      const name = assertNonEmptyString(args.name, "name");
      if (args.value === undefined) {
        throw validationError("value", "value is required");
      }
      const input: {
        name: string;
        value: unknown;
        slug?: string;
        description?: string;
        tags?: string[];
        visibility?: "private" | "public";
        collectionId?: string;
      } = { name, value: args.value };

      if (args.slug !== undefined) input.slug = assertIdOrSlug(args.slug, "slug");
      if (args.description !== undefined) input.description = assertOptionalString(args.description, "description");
      if (args.tags !== undefined) {
        if (!Array.isArray(args.tags) || !args.tags.every((item) => typeof item === "string")) {
          throw validationError("tags", "tags must be an array of strings");
        }
        input.tags = args.tags;
      }
      if (args.visibility !== undefined) {
        if (args.visibility !== "private" && args.visibility !== "public") {
          throw validationError("visibility", "visibility must be 'private' or 'public'");
        }
        input.visibility = args.visibility;
      }
      if (args.collectionId !== undefined) {
        input.collectionId = assertUuid(args.collectionId, "collectionId");
      }

      return await getClient().bins.create(input);
    },
  },

  list_bins: {
    description: "List accessible bins with optional filtering by tag, favorite, or pinned status.",
    parameters: {
      type: "object",
      properties: {
        tag: { type: "string", description: "Filter bins by tag" },
        favorite: { type: "boolean", description: "Filter by favorite status" },
        pinned: { type: "boolean", description: "Filter by pinned status" },
      },
    },
    handler: async (args) => {
      const tag = assertOptionalString(args.tag, "tag");
      const favorite = assertOptionalBoolean(args.favorite, "favorite");
      const pinned = assertOptionalBoolean(args.pinned, "pinned");
      const res = await getClient().bins.list({ tag, favorite, pinned });
      return {
        total: res.total,
        bins: res.items.map((b) => ({
          id: b.id,
          name: b.name,
          slug: b.slug,
          tags: b.tags,
          currentVersion: b.currentVersion,
          publishedVersion: b.publishedVersion,
          locked: b.locked,
          updatedAt: b.updatedAt,
        })),
      };
    },
  },

  get_bin: {
    description: "Get metadata and current JSON content of a bin by ID or slug.",
    parameters: {
      type: "object",
      required: ["idOrSlug"],
      properties: {
        idOrSlug: { type: "string", description: "Bin UUID or slug" },
      },
    },
    handler: async (args) => {
      const idOrSlug = assertIdOrSlug(args.idOrSlug, "idOrSlug");
      const res = await getClient().bins.get(idOrSlug);
      if ("modified" in res && res.modified === false) {
        return { modified: false, etag: res.etag };
      }
      return res;
    },
  },

  get_published_bin: {
    description: "Get the production published version of a bin by ID or slug.",
    parameters: {
      type: "object",
      required: ["idOrSlug"],
      properties: {
        idOrSlug: { type: "string", description: "Bin UUID or slug" },
      },
    },
    handler: async (args) => {
      const idOrSlug = assertIdOrSlug(args.idOrSlug, "idOrSlug");
      return await getClient().bins.getPublished(idOrSlug);
    },
  },

  search_bins: {
    description: "Search bin names, descriptions, and metadata.",
    parameters: {
      type: "object",
      required: ["query"],
      properties: {
        query: { type: "string", description: "Search term" },
        limit: { type: "integer", description: "Maximum results (1-50, default 20)" },
      },
    },
    handler: async (args) => {
      const query = assertNonEmptyString(args.query, "query");
      const limit = args.limit !== undefined ? assertPositiveInteger(args.limit, "limit", 50) : undefined;
      return await getClient().search.metadata(query, { type: "bin", limit });
    },
  },

  list_bin_versions: {
    description: "List stored immutable historical versions of a bin.",
    parameters: {
      type: "object",
      required: ["id"],
      properties: {
        id: { type: "string", description: "Bin UUID" },
      },
    },
    handler: async (args) => {
      const id = assertUuid(args.id, "id");
      return await getClient().bins.listVersions(id);
    },
  },

  get_bin_version: {
    description: "Retrieve a specific immutable historical version of a bin.",
    parameters: {
      type: "object",
      required: ["id", "version"],
      properties: {
        id: { type: "string", description: "Bin UUID" },
        version: { type: "integer", description: "Historical version number" },
      },
    },
    handler: async (args) => {
      const id = assertUuid(args.id, "id");
      const version = assertPositiveInteger(args.version, "version");
      return await getClient().bins.getVersion(id, version);
    },
  },

  search_json: {
    description: "Search inside JSON keys or scalar values across bins with content search enabled.",
    parameters: {
      type: "object",
      required: ["query"],
      properties: {
        query: { type: "string", description: "Search term" },
        mode: { type: "string", enum: ["keys", "all"], description: "keys (keys only) or all (keys and values)" },
      },
    },
    handler: async (args) => {
      const query = assertNonEmptyString(args.query, "query");
      let mode: "keys" | "all" | undefined;
      if (args.mode !== undefined) {
        if (args.mode !== "keys" && args.mode !== "all") {
          throw validationError("mode", "mode must be 'keys' or 'all'");
        }
        mode = args.mode;
      }
      return await getClient().search.content(query, mode);
    },
  },

  update_bin: {
    description: "Full update of a bin's JSON content with CAS precondition check.",
    parameters: {
      type: "object",
      required: ["id", "value", "etag"],
      properties: {
        id: { type: "string", description: "Bin UUID" },
        value: { description: "New complete JSON value" },
        etag: { type: "string", description: "Expected ETag (for CAS lock)" },
        message: { type: "string", description: "Optional version change note" },
      },
    },
    handler: async (args) => {
      const id = assertUuid(args.id, "id");
      if (args.value === undefined) {
        throw validationError("value", "value is required");
      }
      const etag = assertNonEmptyString(args.etag, "etag");
      const message = assertOptionalString(args.message, "message");
      return await getClient().bins.update(id, args.value, { etag, message });
    },
  },

  merge_patch_bin: {
    description: "Incremental modification of a bin using RFC 7396 JSON Merge Patch.",
    parameters: {
      type: "object",
      required: ["id", "patch", "etag"],
      properties: {
        id: { type: "string", description: "Bin UUID" },
        patch: { type: "object", description: "RFC 7396 merge patch object" },
        etag: { type: "string", description: "Expected ETag" },
      },
    },
    handler: async (args) => {
      const id = assertUuid(args.id, "id");
      if (args.patch === undefined) {
        throw validationError("patch", "patch is required");
      }
      const etag = assertNonEmptyString(args.etag, "etag");
      return await getClient().bins.mergePatch(id, args.patch, { etag });
    },
  },

  json_patch_bin: {
    description: "Atomic structural modification of a bin using RFC 6902 JSON Patch (add, remove, replace, move, copy, test).",
    parameters: {
      type: "object",
      required: ["id", "operations", "etag"],
      properties: {
        id: { type: "string", description: "Bin UUID" },
        operations: {
          type: "array",
          description: "List of RFC 6902 operations",
          items: {
            type: "object",
            required: ["op", "path"],
            properties: {
              op: { type: "string", enum: ["add", "remove", "replace", "move", "copy", "test"] },
              path: { type: "string" },
              from: { type: "string" },
              value: {},
            },
          },
        },
        etag: { type: "string", description: "Expected ETag" },
      },
    },
    handler: async (args) => {
      const id = assertUuid(args.id, "id");
      if (!Array.isArray(args.operations)) {
        throw validationError("operations", "operations must be an array");
      }
      const etag = assertNonEmptyString(args.etag, "etag");
      return await getClient().bins.jsonPatch(id, args.operations as JsonPatchOperation[], { etag });
    },
  },

  publish_bin: {
    description: "Publish a bin version to the production release pointer.",
    parameters: {
      type: "object",
      required: ["id", "etag"],
      properties: {
        id: { type: "string", description: "Bin UUID" },
        version: { type: "integer", description: "Optional specific version to publish (defaults to latest)" },
        etag: { type: "string", description: "Expected ETag" },
      },
    },
    handler: async (args) => {
      const id = assertUuid(args.id, "id");
      const etag = assertNonEmptyString(args.etag, "etag");
      const version = args.version !== undefined ? assertPositiveInteger(args.version, "version") : undefined;
      return await getClient().bins.publish(id, { version, etag });
    },
  },

  rollback_bin: {
    description: "Rollback production release pointer to a previous version without appending history.",
    parameters: {
      type: "object",
      required: ["id", "version", "etag"],
      properties: {
        id: { type: "string", description: "Bin UUID" },
        version: { type: "integer", description: "Target historical version" },
        etag: { type: "string", description: "Expected ETag" },
      },
    },
    handler: async (args) => {
      const id = assertUuid(args.id, "id");
      const version = assertPositiveInteger(args.version, "version");
      const etag = assertNonEmptyString(args.etag, "etag");
      return await getClient().bins.rollback(id, { version, etag });
    },
  },

  clone_bin: {
    description: "Clone a bin snapshot into a new private bin with initial version 1.",
    parameters: {
      type: "object",
      required: ["id", "etag"],
      properties: {
        id: { type: "string", description: "Source bin UUID" },
        etag: { type: "string", description: "Expected ETag" },
      },
    },
    handler: async (args) => {
      const id = assertUuid(args.id, "id");
      const etag = assertNonEmptyString(args.etag, "etag");
      return await getClient().bins.clone(id, { etag });
    },
  },
};

export type JsonRpcId = string | number | null;
export type JsonRpcMessage = { jsonrpc: "2.0"; id: JsonRpcId; result?: unknown; error?: unknown } | null;

/** JSON-RPC 2.0 请求 id 只能是 string、number 或 null。 */
function isRequestId(id: unknown): id is JsonRpcId {
  return typeof id === "string" || typeof id === "number" || id === null;
}

function invalidRequest(id: JsonRpcId, detail?: string): NonNullable<JsonRpcMessage> {
  return { jsonrpc: "2.0", id, error: { code: -32600, message: detail ? `Invalid Request: ${detail}` : "Invalid Request" } };
}

/**
 * 处理单条 JSON-RPC 2.0 消息并执行严格信封校验：
 * 错误的 jsonrpc 版本或非标量 id 一律返回 Invalid Request，绝不执行。
 * 仅结构合法且缺少 id 的消息视为通知（按规范不返回响应）。
 */
export async function dispatchMessage(msg: unknown): Promise<JsonRpcMessage> {
  if (!isPlainObject(msg)) return invalidRequest(null, "not a message object");
  const { jsonrpc, id, method, params } = msg;

  if (jsonrpc !== "2.0") return invalidRequest(isRequestId(id) ? id : null, 'jsonrpc must be exactly "2.0"');
  if (id !== undefined && !isRequestId(id)) return invalidRequest(null, "id must be a string, number or null");
  if (typeof method !== "string" || !method) return invalidRequest(id === undefined ? null : id, "method must be a non-empty string");
  // 结构合法且无 id 的消息是通知：按 JSON-RPC 2.0 / MCP 规范静默忽略。
  if (id === undefined) return null;

  if (method === "initialize") {
    const requested = isPlainObject(params) ? params.protocolVersion : undefined;
    const protocolVersion =
      typeof requested === "string" && SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
        ? requested
        : DEFAULT_PROTOCOL_VERSION;
    return {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
      },
    };
  }

  if (method === "tools/list") {
    const toolList = Object.entries(tools).map(([name, def]) => ({
      name,
      description: def.description,
      inputSchema: def.parameters,
    }));
    return {
      jsonrpc: "2.0",
      id,
      result: { tools: toolList },
    };
  }

  if (method === "tools/call") {
    if (!isPlainObject(params)) return invalidRequest(id, "params must be an object");
    const toolName = params.name;
    const toolArgs = params.arguments === undefined ? {} : params.arguments;
    if (typeof toolName !== "string" || !toolName) {
      return invalidRequest(id, "params.name must be a tool name");
    }
    if (!isPlainObject(toolArgs)) {
      return invalidRequest(id, "params.arguments must be an object");
    }
    // 仅查找 tools 自有属性，避免原型链方法（如 toString/constructor）被命中。
    if (!Object.hasOwn(tools, toolName)) {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: JSON.stringify({ error: "unknown_tool", tool: toolName }) }],
          isError: true,
        },
      };
    }

    const tool = tools[toolName];
    try {
      const output = await tool.handler(toolArgs);
      return {
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: JSON.stringify(output, null, 2) }],
        },
      };
    } catch (err: unknown) {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: JSON.stringify(normalizeErrorPayload(err)) }],
          isError: true,
        },
      };
    }
  }

  if (method === "ping") {
    return { jsonrpc: "2.0", id, result: {} };
  }

  return {
    jsonrpc: "2.0",
    id,
    error: { code: -32601, message: "Method not found" },
  };
}

/** 单行与批量请求上限，防止内存无限增长。 */
const MAX_LINE_BYTES = 10 * 1024 * 1024;
const MAX_BATCH_ITEMS = 100;

async function handleRawLine(
  line: string,
  writeOut: (obj: unknown) => void,
  maxLineBytes: number,
): Promise<void> {
  const trimmed = line.trim();
  if (!trimmed) return;
  if (Buffer.byteLength(line, "utf8") > maxLineBytes) {
    writeOut({ jsonrpc: "2.0", id: null, error: { code: -32700, message: `Parse error: line exceeds ${maxLineBytes} bytes` } });
    return;
  }

  let msg: unknown;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    writeOut({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
    return;
  }

  if (Array.isArray(msg)) {
    if (msg.length === 0) {
      writeOut(invalidRequest(null, "empty batch"));
      return;
    }
    if (msg.length > MAX_BATCH_ITEMS) {
      writeOut(invalidRequest(null, `batch exceeds ${MAX_BATCH_ITEMS} items`));
      return;
    }
    const responses = (await Promise.all(msg.map((item) => dispatchMessage(item)))).filter(
      (item): item is NonNullable<JsonRpcMessage> => item !== null,
    );
    if (responses.length > 0) {
      writeOut(responses.length === 1 && msg.length === 1 ? responses[0] : responses);
    }
    return;
  }

  // 通知不返回任何响应。
  const response = await dispatchMessage(msg);
  if (response) writeOut(response);
}

/**
 * 标准 JSON-RPC 2.0 stdio 读取循环：
 * 1. 通过串行队列处理每行请求，避免并发重入与未捕获 rejection；
 * 2. 超长行立即报错并进入丢弃模式直至下一个换行符，避免截断分片被二次误解析；
 * 3. 监听 end 事件，刷新不含末尾换行符的尾行。
 */
function runStdioServer(
  input: NodeReadableStream = process.stdin,
  output: NodeWritableStream = process.stdout,
  options: { maxLineBytes?: number } = {},
): Promise<void> {
  const maxLineBytes = options.maxLineBytes ?? MAX_LINE_BYTES;
  let buffer = "";
  let discardingOversized = false;
  let chain: Promise<void> = Promise.resolve();

  const writeOut = (obj: unknown) => {
    output.write(JSON.stringify(obj) + "\n");
  };

  const enqueue = (task: () => Promise<void> | void) => {
    chain = chain
      .then(() => task())
      .catch(() => {
        writeOut({ jsonrpc: "2.0", id: null, error: { code: -32603, message: "Internal error" } });
      });
  };

  const emitOversizedError = () => {
    enqueue(() => {
      writeOut({ jsonrpc: "2.0", id: null, error: { code: -32700, message: `Parse error: line exceeds ${maxLineBytes} bytes` } });
    });
  };

  input.setEncoding("utf-8");

  return new Promise<void>((resolve) => {
    input.on("data", (chunk: string) => {
      let remaining = chunk;

      if (discardingOversized) {
        const newlineIndex = remaining.indexOf("\n");
        if (newlineIndex === -1) {
          return;
        }
        remaining = remaining.slice(newlineIndex + 1);
        discardingOversized = false;
      }

      buffer += remaining;
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";

      for (const line of lines) {
        enqueue(() => handleRawLine(line, writeOut, maxLineBytes));
      }

      if (Buffer.byteLength(buffer, "utf8") > maxLineBytes) {
        emitOversizedError();
        buffer = "";
        discardingOversized = true;
      }
    });

    input.on("end", () => {
      if (!discardingOversized && buffer.trim().length > 0) {
        const trailing = buffer;
        enqueue(() => handleRawLine(trailing, writeOut, maxLineBytes));
      }
      buffer = "";
      discardingOversized = false;
      chain.finally(resolve);
    });

    input.on("error", () => {
      chain.finally(resolve);
    });
  });
}

function isMainEntry(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    const resolvedEntry = realpathSync(entry);
    const resolvedSelf = realpathSync(fileURLToPath(import.meta.url));
    return process.platform === "win32"
      ? resolvedEntry.toLowerCase() === resolvedSelf.toLowerCase()
      : resolvedEntry === resolvedSelf;
  } catch {
    return false;
  }
}

if (isMainEntry()) {
  void runStdioServer();
}

export { tools, runStdioServer };
