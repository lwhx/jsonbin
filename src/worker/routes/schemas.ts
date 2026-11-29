import { auditRequest } from "../activity";
import { Hono } from "hono";
import { z } from "zod";
import { requireAccess } from "../middleware/auth";
import { readBoundedJson } from "../lib/system-http";
import { assertBytes, MAX_VALUE_BYTES, validateBusinessValue } from "../../shared/backup";
import { SystemError } from "../../shared/system";
import { createSchema, getSchema, listSchemas, updateSchema, deleteSchema } from "../storage/schemas";
import { SchemaError, validateSchemaValue, type JsonSchema } from "../validation/schema";

import { conditionalGet } from "../middleware/conditional";
const app = new Hono<{ Bindings: Env }>();
app.use("*", conditionalGet);
const SCHEMA_DEF_LIMIT = 128 * 1024;
const SCHEMA_VALIDATE_LIMIT = MAX_VALUE_BYTES + 64 * 1024;
const uuidParam = z.string().uuid();
const input = z.object({ name: z.string().trim().min(1).max(160), description: z.string().max(1000).optional(),
  schema: z.union([z.boolean(), z.record(z.string(), z.unknown())]) }).strict();
app.onError((error, c) => {
  if (error instanceof SystemError) return c.json({ error: error.code }, error.status as 400);
  if (error.message === "revision_limit_reached") return c.json({ error: "revision_limit_reached" }, 409);
  if (error instanceof SchemaError) return c.json({ error: error.message, issues: error.issues }, 422);
  if (error.message === "etag_conflict") return c.json({ error: "etag_conflict" }, 412);
  throw error;
});
async function parseBody(req: Request, limit: number) {
  try { return await readBoundedJson(req, limit); }
  catch (error) { if (error instanceof SystemError && error.status === 413) throw error; return null; }
}
app.get("/", requireAccess("schema:read"), async c => { const items = await listSchemas(c.env); return c.json({ items, total: items.length }); });
app.post("/", requireAccess("schema:write"), async c => {
  const parsed = input.safeParse(await parseBody(c.req.raw, SCHEMA_DEF_LIMIT));
  if (!parsed.success) return c.json({ error: "validation_failed", issues: parsed.error.issues }, 422);
  const record = await createSchema(c.env, { ...parsed.data, schema: parsed.data.schema as JsonSchema });
  c.header("ETag", record.etag); await auditRequest(c, "schema.created", record.meta.id); return c.json(record, 201);
});
app.get("/:id", requireAccess("schema:read"), async c => {
  if (!uuidParam.safeParse(c.req.param("id")).success) return c.json({ error: "not_found" }, 404);
  const record = await getSchema(c.env, c.req.param("id"));
  if (!record) return c.json({ error: "not_found" }, 404);
  c.header("ETag", record.etag); return c.json(record);
});
app.put("/:id", requireAccess("schema:write"), async c => {
  if (!uuidParam.safeParse(c.req.param("id")).success) return c.json({ error: "not_found" }, 404);
  const etag = c.req.header("If-Match"); if (!etag?.trim()) return c.json({ error: "precondition_required" }, 428);
  const parsed = input.safeParse(await parseBody(c.req.raw, SCHEMA_DEF_LIMIT));
  if (!parsed.success) return c.json({ error: "validation_failed", issues: parsed.error.issues }, 422);
  const record = await updateSchema(c.env, c.req.param("id"), { ...parsed.data, schema: parsed.data.schema as JsonSchema }, etag);
  if (!record) return c.json({ error: "not_found" }, 404);
  c.header("ETag", record.etag); await auditRequest(c, "schema.updated", record.meta.id); return c.json(record);
});
app.delete("/:id", requireAccess("schema:write"), async c => {
  if (!uuidParam.safeParse(c.req.param("id")).success) return c.json({ error: "not_found" }, 404);
  const etag = c.req.header("If-Match"); if (!etag?.trim()) return c.json({ error: "precondition_required" }, 428);
  if (!await deleteSchema(c.env, c.req.param("id"), etag)) return c.json({ error: "not_found" }, 404);
  await auditRequest(c, "schema.deleted", c.req.param("id")); return c.json({ ok: true });
});
app.post("/:id/validate", requireAccess("schema:read"), async c => {
  if (!uuidParam.safeParse(c.req.param("id")).success) return c.json({ error: "not_found" }, 404);
  const parsed = z.object({ value: z.unknown() }).strict().safeParse(await parseBody(c.req.raw, SCHEMA_VALIDATE_LIMIT));
  if (!parsed.success) return c.json({ error: "validation_failed", issues: parsed.error.issues }, 422);
  // 校验待测值的深度（<=64）与字节数（<=1 MiB），防止深层嵌套或超大载荷触发栈溢出/OOM
  validateBusinessValue(parsed.data.value);
  assertBytes(parsed.data.value, MAX_VALUE_BYTES);
  const record = await getSchema(c.env, c.req.param("id"));
  if (!record) return c.json({ error: "not_found" }, 404);
  return c.json({ ...validateSchemaValue(record.schema, parsed.data.value), revision: record.meta.currentRevision });
});
export default app;
