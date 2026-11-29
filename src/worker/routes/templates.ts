import { auditRequest } from "../activity";
import { Hono } from "hono";
import { z } from "zod";
import { managementSession, readBoundedJson } from "../lib/system-http";
import { MAX_VALUE_BYTES } from "../../shared/backup";
import { SystemError } from "../../shared/system";
import {
  createTemplate,
  deleteTemplate,
  getTemplate,
  listTemplates,
  updateTemplate,
} from "../storage/templates";
import { createBin } from "../storage/bins";
import { SchemaError } from "../validation/schema";

import { conditionalGet } from "../middleware/conditional";
const app = new Hono<{ Bindings: Env }>();
app.use("*", conditionalGet);
app.use("*", async (c, next) => {
  c.header("Cache-Control", "no-store");
  await next();
});
app.onError((error, c) => {
  if (error instanceof SystemError) return c.json({ error: error.code }, error.status as 400);
  if (error instanceof SchemaError) {
    const status = error.message === "schema_unavailable" ? 409 : 422;
    return c.json({ error: error.message, issues: error.issues }, status);
  }
  if (error.message === "collection_unavailable") return c.json({ error: "collection_unavailable" }, 409);
  if (error.message === "not_found") return c.json({ error: "not_found" }, 404);
  if (error.message === "etag_conflict") return c.json({ error: "etag_conflict" }, 412);
  throw error;
});

const TEMPLATE_WRITE_LIMIT = MAX_VALUE_BYTES + 64 * 1024;
const TEMPLATE_META_LIMIT = 64 * 1024;
const uuidParam = z.string().uuid();

const createSchema = z
  .object({
    name: z.string().trim().min(1).max(160),
    description: z.string().max(1000).optional(),
    tags: z.array(z.string().trim().min(1).max(32)).max(20).optional(),
    value: z.unknown(),
    schemaId: z.string().uuid().nullable().optional(),
    schemaRevision: z.number().int().positive().nullable().optional(),
  })
  .strict();

const updateSchema = z
  .object({
    name: z.string().trim().min(1).max(160).optional(),
    description: z.string().max(1000).optional(),
    tags: z.array(z.string().trim().min(1).max(32)).max(20).optional(),
    value: z.unknown().optional(),
    schemaId: z.string().uuid().nullable().optional(),
  })
  .strict()
  .refine((input) => Object.keys(input).length > 0);

const createBinFromTemplateSchema = z.object({
  name: z.string().trim().min(1).max(160).optional(),
  collectionId: z.string().uuid().nullable().optional(),
}).strict();

async function parseBody(req: Request, limit: number) {
  try {
    return await readBoundedJson(req, limit);
  } catch (error) {
    if (error instanceof SystemError && error.status === 413) throw error;
    return null;
  }
}

app.get("/", managementSession, async (c) => {
  const items = await listTemplates(c.env);
  return c.json({ items, total: items.length });
});

app.post("/", managementSession, async (c) => {
  const parsed = createSchema.safeParse(await parseBody(c.req.raw, TEMPLATE_WRITE_LIMIT));
  if (!parsed.success) {
    return c.json({ error: "validation_failed", issues: parsed.error.issues }, 422);
  }

  const record = await createTemplate(c.env, parsed.data);
  c.header("ETag", record.etag);
  await auditRequest(c, "template.created", record.meta.id);
  return c.json(record, 201);
});

app.get("/:id", managementSession, async (c) => {
  if (!uuidParam.safeParse(c.req.param("id")).success) return c.json({ error: "not_found" }, 404);
  const record = await getTemplate(c.env, c.req.param("id"));
  if (!record) return c.json({ error: "not_found" }, 404);
  c.header("ETag", record.etag);
  return c.json(record);
});

app.patch("/:id", managementSession, async (c) => {
  if (!uuidParam.safeParse(c.req.param("id")).success) return c.json({ error: "not_found" }, 404);
  const parsed = updateSchema.safeParse(await parseBody(c.req.raw, TEMPLATE_WRITE_LIMIT));
  if (!parsed.success) {
    return c.json({ error: "validation_failed", issues: parsed.error.issues }, 422);
  }

  const ifMatch = c.req.header("If-Match");
  if (!ifMatch?.trim()) return c.json({ error: "precondition_required" }, 428);

  const record = await updateTemplate(c.env, c.req.param("id"), parsed.data, ifMatch);
  c.header("ETag", record.etag);
  await auditRequest(c, "template.updated", record.meta.id);
  return c.json(record);
});

app.delete("/:id", managementSession, async (c) => {
  if (!uuidParam.safeParse(c.req.param("id")).success) return c.json({ error: "not_found" }, 404);
  const ifMatch = c.req.header("If-Match");
  if (!ifMatch?.trim()) return c.json({ error: "precondition_required" }, 428);

  const result = await deleteTemplate(c.env, c.req.param("id"), ifMatch);
  await auditRequest(c, "template.deleted", c.req.param("id"));
  return c.json(result);
});

app.post("/:id/create-bin", managementSession, async (c) => {
  if (!uuidParam.safeParse(c.req.param("id")).success) return c.json({ error: "not_found" }, 404);
  const template = await getTemplate(c.env, c.req.param("id"));
  if (!template) return c.json({ error: "not_found" }, 404);

  const rawBody = await parseBody(c.req.raw, TEMPLATE_META_LIMIT);
  const parsed = createBinFromTemplateSchema.safeParse(rawBody === null ? {} : rawBody);
  if (!parsed.success) return c.json({ error: "validation_failed", issues: parsed.error.issues }, 422);
  const name = parsed.data.name || `${template.meta.name} - 副本`.slice(0, 160);
  const collectionId = parsed.data.collectionId ?? null;

  const bin = await createBin(c.env, {
    name,
    value: template.value,
    tags: [...template.meta.tags],
    collectionId,
    schemaId: template.meta.schemaId,
    // Bind the revision the template captured, not the schema's latest.
    schemaRevision: template.meta.schemaRevision,
  });
  c.header("ETag", bin.etag);
  c.header("X-JSONBin-Version", String(bin.meta.currentVersion));
  await auditRequest(c, "bin.created", bin.meta.id);
  return c.json(bin, 201);
});

export default app;
