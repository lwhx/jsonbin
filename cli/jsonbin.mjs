#!/usr/bin/env node
/**
 * JSONBin CLI — 面向 /api/v1 HTTP API 的零依赖命令行客户端。
 *
 * 配置（命令行选项覆盖环境变量）：
 *   --url <origin>    或 JSONBIN_URL    例如 https://js.gnn.im
 *   --token <token>   或 JSONBIN_TOKEN  API Key（jb_live_...，推荐通过环境变量传入）
 *   --slug            将 <target> 按 slug 别名解析而非 UUID
 *
 * 命令：
 *   whoami                              验证当前凭据
 *   list [--limit N]                    列出数据仓
 *   pull <target> [--published] [-o f]  拉取当前或已发布 JSON
 *   push <file> [--target t] [--name n] [--create] [--force]
 *                                       创建或条件更新数据仓
 *   diff <file> <target>                深度对比本地与远端 JSON
 *   publish <target> [--version n]      发布当前或指定版本
 */
import { readFile, writeFile } from "node:fs/promises";
import { parseArgs as nodeParseArgs } from "node:util";

const USAGE = `用法: jsonbin <command> [options]

命令:
  whoami                                验证实例与令牌
  list [--limit N]                      列出数据仓
  pull <id|slug> [--published] [-o 文件]  拉取当前或已发布 JSON
  push <文件> [--target id|slug] [--name 名称] [--create] [--force]
                                        创建或条件更新数据仓
  diff <文件> <id|slug>                 对比本地与远端 JSON（有差异退出码 1）
  publish <id|slug> [--version N]       发布版本

通用选项:
  --url <origin>      实例地址（或 JSONBIN_URL）
  --token <token>     API Key（不推荐明文传参，请优先设置 JSONBIN_TOKEN 环境变量）
  --slug              目标按 slug 别名解析
  --help, -h          显示本帮助`;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

class CliError extends Error {
  code;
  constructor(message, code = 2) { super(message); this.code = code; }
}
function fail(message, code = 2) {
  throw new CliError(message, code);
}

/** 使用 Node 原生 util.parseArgs 显式区分布尔选项与带值选项，避免吞并位置参数。 */
function parseArgs(argv) {
  try {
    const { values, positionals } = nodeParseArgs({
      args: argv,
      allowPositionals: true,
      strict: true,
      options: {
        help: { type: "boolean", short: "h" },
        slug: { type: "boolean" },
        published: { type: "boolean" },
        create: { type: "boolean" },
        force: { type: "boolean" },
        url: { type: "string" },
        token: { type: "string" },
        limit: { type: "string" },
        output: { type: "string", short: "o" },
        target: { type: "string" },
        name: { type: "string" },
        version: { type: "string" },
      },
    });
    return { positional: positionals, flags: values };
  } catch (error) {
    fail(`参数解析失败: ${error?.message ?? error}`);
  }
}

/** 校验并规范化实例 Origin，仅允许无凭据/查询/路径后缀的 http 或 https 地址。 */
function normalizeOrigin(rawOrigin) {
  let parsed;
  try {
    parsed = new URL(rawOrigin);
  } catch {
    fail(`无效的实例地址: ${rawOrigin}（需为规范的 http:// 或 https:// origin）`);
  }
  if (
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash ||
    (parsed.pathname !== "/" && parsed.pathname !== "")
  ) {
    fail(`无效的实例地址: ${rawOrigin}（仅接受不含凭据与路径的 http:// 或 https:// origin）`);
  }
  return parsed.origin;
}

/** 严格校验正整数选项（用于 --limit 与 --version），防止空值或非法值误发错误请求。 */
function parsePositiveInteger(raw, flagName) {
  if (raw === undefined) return undefined;
  const trimmed = String(raw).trim();
  if (!/^[1-9]\d*$/.test(trimmed)) {
    fail(`选项 ${flagName} 必须是正整数，收到: ${raw}`);
  }
  const num = Number(trimmed);
  if (!Number.isSafeInteger(num) || num < 1) {
    fail(`选项 ${flagName} 超出安全整数范围: ${raw}`);
  }
  return num;
}

/** 从本地文件路径推导默认数据仓名称，避免 .env 等隐藏文件去扩展名后变成空串。 */
function defaultNameFromFile(file) {
  const base = file.split(/[\\/]/).pop() ?? "";
  const dotIndex = base.lastIndexOf(".");
  const stripped = dotIndex > 0 ? base.slice(0, dotIndex) : base;
  return stripped || base || "untitled";
}

function configuration(flags) {
  const rawOrigin = (flags.url ?? process.env.JSONBIN_URL ?? "").trim().replace(/\/+$/, "");
  const token = flags.token ?? process.env.JSONBIN_TOKEN ?? "";
  if (!rawOrigin) fail("缺少实例地址：使用 --url 或设置 JSONBIN_URL");
  if (!token) fail("缺少 API Key：设置 JSONBIN_TOKEN 环境变量（或使用 --token）");
  if (flags.token !== undefined) {
    process.stderr.write("jsonbin: 提示：通过 --token 传入凭据可能暴露在进程列表中，建议改用 JSONBIN_TOKEN 环境变量。\n");
  }
  const origin = normalizeOrigin(rawOrigin);
  return { origin, token, slug: Boolean(flags.slug) };
}

async function api(origin, token, path, init = {}) {
  let response;
  try {
    response = await fetch(`${origin}/api/v1${path}`, {
      ...init,
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
      headers: { Authorization: `Bearer ${token}`, ...(init.body ? { "Content-Type": "application/json" } : {}), ...init.headers },
    });
  } catch (error) {
    fail(`无法连接 ${origin}: ${error.message}`);
  }
  return response;
}

async function readJson(response, context) {
  const text = await response.text();
  let body = null;
  if (text) {
    try { body = JSON.parse(text); }
    catch { fail(`${context}: 响应不是有效 JSON（HTTP ${response.status}）`); }
  }
  if (!response.ok) {
    const detail = body && typeof body === "object" && "error" in body ? `: ${body.error}` : "";
    fail(`${context} 失败 (HTTP ${response.status})${detail}`, response.status === 412 ? 1 : 2);
  }
  return body;
}

async function resolveTarget(config, target, { published = false } = {}) {
  const bySlug = config.slug || !UUID_PATTERN.test(target);
  const base = bySlug ? `/b/${encodeURIComponent(target)}` : `/bins/${encodeURIComponent(target)}`;
  const response = await api(config.origin, config.token, published ? `${base}/published` : base);
  const body = await readJson(response, "读取数据仓");
  const meta = body.meta ?? body;
  const etag = (response.headers.get("etag") ?? body.etag ?? "").replace(/"/g, "");
  if (!meta.id || !etag) fail("无法解析数据仓元数据");
  return { id: meta.id, etag, value: "value" in body ? body.value : body, path: base };
}

async function readLocalFile(file) {
  let text;
  try { text = await readFile(file, "utf8"); }
  catch (error) { fail(`无法读取文件 ${file}: ${error.message}`); }
  try { return JSON.parse(text); }
  catch (error) { fail(`${file} 不是有效 JSON: ${error.message}`); }
}

function diffValues(local, remote, path = "", out = []) {
  if (JSON.stringify(local) === JSON.stringify(remote)) return out;
  const localObject = local !== null && typeof local === "object";
  const remoteObject = remote !== null && typeof remote === "object";
  if (localObject && remoteObject && !Array.isArray(local) === !Array.isArray(remote)) {
    const keys = new Set([...Object.keys(local), ...Object.keys(remote)]);
    for (const key of keys) {
      diffValues(local?.[key], remote?.[key], path ? `${path}.${key}` : key, out);
    }
    return out;
  }
  const brief = value => {
    const text = JSON.stringify(value);
    return text === undefined ? "undefined" : text.length > 60 ? `${text.slice(0, 57)}…` : text;
  };
  if (remote === undefined) out.push(`+ ${path} = ${brief(local)}`);
  else if (local === undefined) out.push(`- ${path} = ${brief(remote)}`);
  else out.push(`~ ${path}: ${brief(remote)} → ${brief(local)}`);
  return out;
}

async function main() {
  const { positional, flags } = parseArgs(process.argv.slice(2));
  if (flags.help || !positional.length) { console.log(USAGE); return; }
  const [command, ...rest] = positional;
  const config = configuration(flags);

  if (command === "whoami") {
    const response = await api(config.origin, config.token, "/bins");
    await readJson(response, "验证凭据");
    console.log(`已连接 ${config.origin}，令牌有效。`);
    return;
  }

  if (command === "list") {
    const limit = parsePositiveInteger(flags.limit, "--limit") ?? 50;
    const response = await api(config.origin, config.token, "/bins");
    const body = await readJson(response, "列出数据仓");
    const items = body.items.slice(0, limit);
    if (!items.length) { console.log("（没有数据仓）"); return; }
    for (const item of items) {
      console.log(`${item.id}  v${String(item.currentVersion).padStart(3)}  ${item.updatedAt.slice(0, 19).replace("T", " ")}  ${item.name}`);
    }
    console.log(`\n共 ${body.total} 个（显示 ${items.length} 个）`);
    return;
  }

  if (command === "pull") {
    const target = rest[0];
    if (!target) fail("用法: jsonbin pull <id|slug> [--published] [-o 文件]");
    const { value } = await resolveTarget(config, target, { published: flags.published === true });
    const text = JSON.stringify(value, null, 2) + "\n";
    if (typeof flags.output === "string") { await writeFile(flags.output, text, "utf8"); console.log(`已写入 ${flags.output}`); }
    else process.stdout.write(text);
    return;
  }

  if (command === "push") {
    const file = rest[0];
    if (!file) fail("用法: jsonbin push <文件> [--target id|slug] [--name 名称] [--create] [--force]");
    const value = await readLocalFile(file);
    const name = typeof flags.name === "string" ? flags.name : defaultNameFromFile(file);

    if (flags.create || !flags.target) {
      const response = await api(config.origin, config.token, "/bins", { method: "POST", body: JSON.stringify({ name, value }) });
      const body = await readJson(response, "创建数据仓");
      console.log(`已创建 ${body.meta.id}（v1，名称“${body.meta.name}”）`);
      return;
    }

    const target = await resolveTarget(config, flags.target);
    let etag = target.etag;
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await api(config.origin, config.token, `/bins/${encodeURIComponent(target.id)}`, {
        method: "PUT", headers: { "If-Match": etag }, body: JSON.stringify({ value }),
      });
      if (response.status === 412 && attempt === 0 && flags.force === true) {
        const fresh = await resolveTarget(config, flags.target);
        etag = fresh.etag;
        continue;
      }
      const body = await readJson(response, "更新数据仓");
      console.log(`已更新 ${target.id} → v${body.meta.currentVersion}`);
      return;
    }
    fail("并发冲突：远端持续变化，--force 重试仍失败", 1);
  }

  if (command === "diff") {
    const [file, target] = rest;
    if (!file || !target) fail("用法: jsonbin diff <文件> <id|slug>");
    const local = await readLocalFile(file);
    const { value: remote } = await resolveTarget(config, target);
    const changes = diffValues(local, remote);
    if (!changes.length) { console.log("本地与远端一致。"); return; }
    console.log(`发现 ${changes.length} 处差异（+ 本地新增 / - 远端独有 / ~ 修改）:`);
    for (const line of changes.slice(0, 200)) console.log(line);
    if (changes.length > 200) console.log(`…以及另外 ${changes.length - 200} 处`);
    process.exitCode = 1;
    return;
  }

  if (command === "publish") {
    const target = rest[0];
    if (!target) fail("用法: jsonbin publish <id|slug> [--version N]");
    const version = parsePositiveInteger(flags.version, "--version");
    const current = await resolveTarget(config, target);
    const response = await api(config.origin, config.token, `/bins/${encodeURIComponent(current.id)}/publish`, {
      method: "POST", headers: { "If-Match": current.etag }, body: JSON.stringify(version !== undefined ? { version } : {}),
    });
    const body = await readJson(response, "发布版本");
    console.log(`已发布 ${current.id} 的 v${body.meta.publishedVersion}（当前 v${body.meta.currentVersion}）`);
    return;
  }

  fail(`未知命令: ${command}\n\n${USAGE}`);
}

main().catch(error => {
  if (error instanceof CliError) {
    process.stderr.write(`jsonbin: ${error.message}\n`);
    process.exitCode = error.code;
    return;
  }
  process.stderr.write(`jsonbin: ${error?.stack ?? error}\n`);
  process.exitCode = 2;
});
