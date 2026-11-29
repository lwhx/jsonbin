import { auditRequest } from "../activity";
import { Hono } from "hono";
import { z } from "zod";
import { managementSession, readBoundedJson } from "../lib/system-http";
import { SystemError } from "../../shared/system";
import {
  WEBHOOK_EVENT_ACTIONS,
  WEBHOOK_EVENT_PATTERNS,
  isSelectableEvent,
  isSafeWebhookUrl,
  toPublicWebhook,
  createWebhook,
  deleteWebhook,
  dispatchWebhooks,
  getWebhook,
  listDeliveries,
  listWebhooks,
  updateWebhook,
} from "../storage/webhooks";

const app = new Hono<{ Bindings: Env; Variables: { user?: { id: string } } }>();
app.use("*", async (c, next) => { c.header("Cache-Control", "no-store"); await next(); });
app.use("*", managementSession);

const WEBHOOK_BODY_LIMIT = 64 * 1024;
const uuidParam = z.string().uuid();
const urlSchema = z.string().trim().url().max(2000).refine(value => /^https?:\/\//.test(value), "http(s) URL required");
const eventsSchema = z.array(z.string()).min(1).max(WEBHOOK_EVENT_PATTERNS.length + WEBHOOK_EVENT_ACTIONS.length)
  .refine(events => new Set(events).size === events.length && events.every(isSelectableEvent));

const createSchema = z.object({
  name: z.string().trim().min(1).max(160),
  url: urlSchema,
  secret: z.string().min(16).max(256),
  events: eventsSchema,
  active: z.boolean().optional(),
}).strict();

const updateSchema = z.object({
  name: z.string().trim().min(1).max(160).optional(),
  url: urlSchema.optional(),
  secret: z.string().min(16).max(256).optional(),
  events: eventsSchema.optional(),
  active: z.boolean().optional(),
}).strict().refine(value => Object.keys(value).length > 0);

app.onError((error, c) => {
  if (error instanceof SystemError) return c.json({ error: error.code }, error.status as 400);
  if (error.message === "etag_conflict") return c.json({ error: "etag_conflict" }, 412);
  if (error.message === "webhook_conflict") return c.json({ error: "webhook_conflict" }, 409);
  if (error.message === "unsafe_webhook_url") return c.json({ error: "validation_failed", issues: [{ path: ["url"], message: "Webhook URL 不安全或不允许访问内网/明文地址" }] }, 422);
  throw error;
});

app.get("/", async (c) => {
  const items = (await listWebhooks(c.env)).map(toPublicWebhook);
  return c.json({ items, total: items.length, eventPatterns: WEBHOOK_EVENT_PATTERNS, eventActions: WEBHOOK_EVENT_ACTIONS });
});

app.post("/", async (c) => {
  const raw = await readBoundedJson(c.req.raw, WEBHOOK_BODY_LIMIT).catch(error => {
    if (error instanceof SystemError && error.status === 413) throw error;
    return null;
  });
  const parsed = createSchema.safeParse(raw);
  if (!parsed.success) return c.json({ error: "validation_failed", issues: parsed.error.issues }, 422);
  if (!isSafeWebhookUrl(parsed.data.url, c.env)) {
    return c.json({ error: "validation_failed", issues: [{ path: ["url"], message: "Webhook URL 仅允许公网 HTTPS 地址" }] }, 422);
  }
  const webhook = await createWebhook(c.env, parsed.data);
  await auditRequest(c, "webhook.created", webhook.id);
  return c.json({ webhook: toPublicWebhook(webhook) }, 201);
});

app.get("/:id", async (c) => {
  if (!uuidParam.safeParse(c.req.param("id")).success) return c.json({ error: "not_found" }, 404);
  const record = await getWebhook(c.env, c.req.param("id"));
  if (!record) return c.json({ error: "not_found" }, 404);
  c.header("ETag", record.etag);
  return c.json({ webhook: toPublicWebhook(record.webhook) });
});

app.patch("/:id", async (c) => {
  if (!uuidParam.safeParse(c.req.param("id")).success) return c.json({ error: "not_found" }, 404);
  const etag = c.req.header("If-Match");
  if (!etag?.trim()) return c.json({ error: "precondition_required" }, 428);
  const raw = await readBoundedJson(c.req.raw, WEBHOOK_BODY_LIMIT).catch(error => {
    if (error instanceof SystemError && error.status === 413) throw error;
    return null;
  });
  const parsed = updateSchema.safeParse(raw);
  if (!parsed.success) return c.json({ error: "validation_failed", issues: parsed.error.issues }, 422);
  if (parsed.data.url !== undefined && !isSafeWebhookUrl(parsed.data.url, c.env)) {
    return c.json({ error: "validation_failed", issues: [{ path: ["url"], message: "Webhook URL 仅允许公网 HTTPS 地址" }] }, 422);
  }
  try {
    const webhook = await updateWebhook(c.env, c.req.param("id"), parsed.data, etag);
    if (!webhook) return c.json({ error: "not_found" }, 404);
    await auditRequest(c, "webhook.updated", webhook.id);
    const fresh = await getWebhook(c.env, webhook.id);
    if (fresh) c.header("ETag", fresh.etag);
    return c.json({ webhook: toPublicWebhook(webhook) });
  } catch (error) {
    if (error instanceof Error && error.message === "etag_conflict") return c.json({ error: "etag_conflict" }, 412);
    throw error;
  }
});

app.delete("/:id", async (c) => {
  if (!uuidParam.safeParse(c.req.param("id")).success) return c.json({ error: "not_found" }, 404);
  const etag = c.req.header("If-Match");
  if (!etag?.trim()) return c.json({ error: "precondition_required" }, 428);
  try {
    const deleted = await deleteWebhook(c.env, c.req.param("id"), etag);
    if (!deleted) return c.json({ error: "not_found" }, 404);
    await auditRequest(c, "webhook.deleted", c.req.param("id"));
    return c.json({ ok: true });
  } catch (error) {
    if (error instanceof Error && error.message === "etag_conflict") return c.json({ error: "etag_conflict" }, 412);
    throw error;
  }
});

app.get("/:id/deliveries", async (c) => {
  if (!uuidParam.safeParse(c.req.param("id")).success) return c.json({ error: "not_found" }, 404);
  const record = await getWebhook(c.env, c.req.param("id"));
  if (!record) return c.json({ error: "not_found" }, 404);
  const items = await listDeliveries(c.env, record.webhook.id);
  return c.json({ items, total: items.length });
});

/** Fire a synthetic webhook.test delivery so admins can verify receivers end to end. */
app.post("/:id/test", async (c) => {
  if (!uuidParam.safeParse(c.req.param("id")).success) return c.json({ error: "not_found" }, 404);
  const record = await getWebhook(c.env, c.req.param("id"));
  if (!record) return c.json({ error: "not_found" }, 404);
  await dispatchWebhooks(c.env, {
    action: "webhook.test",
    resourceId: record.webhook.id,
    actor: { type: "session", id: c.get("user")?.id ?? null },
    requestId: c.get("requestId"),
    test: { webhookId: record.webhook.id },
  });
  const [latest] = await listDeliveries(c.env, record.webhook.id, 1);
  return c.json({ delivery: latest ?? null });
});

export default app;
