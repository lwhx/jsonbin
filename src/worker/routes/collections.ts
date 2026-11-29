import { auditRequest } from "../activity";
import { Hono, type MiddlewareHandler } from "hono";
import { z } from "zod";
import { requireAccess } from "../middleware/auth";
import { readBoundedJson } from "../lib/system-http";
import { SystemError } from "../../shared/system";
import { createCollection, deleteCollection, getCollection, listCollectionBins, listCollections, updateCollection } from "../storage/collections";
import { checkResourceAccess, type ApiKey } from "../storage/keys";

type Variables = {
  apiKey?: ApiKey;
};

import { conditionalGet } from "../middleware/conditional";
const app = new Hono<{ Bindings: Env; Variables: Variables }>();
app.use("*", conditionalGet);
const COLLECTION_BODY_LIMIT = 64 * 1024;
const uuidParam = z.string().uuid();
const createSchema = z.object({ name: z.string().trim().min(1).max(160), description: z.string().max(1000).optional() }).strict();
const updateSchema = createSchema.partial().refine(input => Object.keys(input).length > 0);
app.onError((error, c) => {
  if (error instanceof SystemError) return c.json({ error: error.code }, error.status as 400);
  if (error.message === "etag_conflict") return c.json({ error: "etag_conflict" }, 412);
  if (error.message === "collection_deleting" || error.message === "collection_delete_conflict") return c.json({ error: error.message }, 409);
  throw error;
});
async function readMetaBody(req: Request) {
  try { return await readBoundedJson(req, COLLECTION_BODY_LIMIT); }
  catch (error) { if (error instanceof SystemError && error.status === 413) throw error; return null; }
}

const checkCollectionAccess: MiddlewareHandler<{ Bindings: Env; Variables: Variables }> = async (c, next) => {
  const key = c.get("apiKey");
  if (!key || key.resourceAccess?.mode !== "restricted") return next();

  const id = c.req.param("id");
  if (!id) return next();

  if (!checkResourceAccess(key, { type: "collection", id })) {
    return c.json({ error: "resource_forbidden" }, 403);
  }
  await next();
};

app.get("/", requireAccess("collection:read"), async c => {
  let items = await listCollections(c.env);
  const key = c.get("apiKey");
  if (key && key.resourceAccess?.mode === "restricted") {
    items = items.filter(item => checkResourceAccess(key, { type: "collection", id: item.id }));
  }
  return c.json({ items, total: items.length });
});
app.post("/", requireAccess("collection:write"), async c => {
  const key = c.get("apiKey");
  if (key && key.resourceAccess?.mode === "restricted") {
    return c.json({ error: "resource_forbidden" }, 403);
  }
  const parsed = createSchema.safeParse(await readMetaBody(c.req.raw));
  if (!parsed.success) return c.json({ error: "validation_failed", issues: parsed.error.issues }, 422);
  const record = await createCollection(c.env, parsed.data); c.header("ETag", record.etag);
  await auditRequest(c, "collection.created", record.meta.id); return c.json(record, 201);
});
app.get("/:id/bins", requireAccess(["collection:read", "bin:read"]), checkCollectionAccess, async c => {
  if (!uuidParam.safeParse(c.req.param("id")).success) return c.json({ error: "not_found" }, 404);
  let items = await listCollectionBins(c.env, c.req.param("id"));
  if (!items) return c.json({ error: "not_found" }, 404);
  const key = c.get("apiKey");
  if (key && key.resourceAccess?.mode === "restricted") {
    items = items.filter(item => checkResourceAccess(key, { type: "bin", id: item.id, collectionId: item.collectionId }));
  }
  return c.json({ items, total: items.length });
});
app.get("/:id", requireAccess("collection:read"), checkCollectionAccess, async c => {
  if (!uuidParam.safeParse(c.req.param("id")).success) return c.json({ error: "not_found" }, 404);
  const record = await getCollection(c.env, c.req.param("id"));
  if (!record) return c.json({ error: "not_found" }, 404);
  let members = await listCollectionBins(c.env, record.meta.id);
  const key = c.get("apiKey");
  if (key && key.resourceAccess?.mode === "restricted" && members) {
    members = members.filter(item => checkResourceAccess(key, { type: "bin", id: item.id, collectionId: item.collectionId }));
  }
  c.header("ETag", record.etag);
  return c.json({ ...record, binCount: members?.length ?? 0 });
});
app.patch("/:id", requireAccess("collection:write"), checkCollectionAccess, async c => {
  if (!uuidParam.safeParse(c.req.param("id")).success) return c.json({ error: "not_found" }, 404);
  const parsed = updateSchema.safeParse(await readMetaBody(c.req.raw));
  if (!parsed.success) return c.json({ error: "validation_failed", issues: parsed.error.issues }, 422);
  const etag = c.req.header("If-Match");
  if (!etag?.trim()) return c.json({ error: "precondition_required" }, 428);
  const record = await updateCollection(c.env, c.req.param("id"), parsed.data, etag);
  if (!record) return c.json({ error: "not_found" }, 404);
  c.header("ETag", record.etag); await auditRequest(c, "collection.updated", record.meta.id); return c.json(record);
});
app.delete("/:id", requireAccess("collection:write"), checkCollectionAccess, async c => {
  if (!uuidParam.safeParse(c.req.param("id")).success) return c.json({ error: "not_found" }, 404);
  const etag = c.req.header("If-Match");
  if (!etag?.trim()) return c.json({ error: "precondition_required" }, 428);
  const result = await deleteCollection(c.env, c.req.param("id"), etag);
  if (!result) return c.json({ error: "not_found" }, 404);
  if (!result.alreadyDeleted) await auditRequest(c, "collection.deleted", c.req.param("id"));
  return c.json({ ok: result.ok, detached: result.detached });
});
export default app;
