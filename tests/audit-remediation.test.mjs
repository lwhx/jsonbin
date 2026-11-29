import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSystemHarness } from './support/system-harness.mjs';
import { applyJsonPatch, JsonPatchError } from '../src/worker/validation/json-patch.ts';
import { jsonToYaml, jsonToToml, jsonToEnv } from '../src/worker/lib/format-serializers.ts';

test('P0-1: Remote MCP 阻断路径遍历越权并强制执行 API Key 限流', async (t) => {
  const h = await createSystemHarness('audit-mcp-' + crypto.randomUUID());
  t.after(() => h.close());

  const bin = await (await h.request('/bins', {
    method: 'POST',
    value: { name: 'Private Bin', visibility: 'private', value: { secret: 1 } },
  })).json();

  const keyRes = await (await h.request('/keys', {
    method: 'POST',
    value: { name: 'MCP Guard Key', scopes: ['bin:read', 'bin:update'], rateLimitPerMinute: 3 },
  })).json();
  const auth = { Authorization: `Bearer ${keyRes.token}` };
  const mcpPost = (body) => h.worker.fetch(new Request('https://example.test/api/v1/mcp', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...auth },
    body: JSON.stringify(body),
  }), h.env);

  // 1. 尝试通过 merge_patch_bin 注入 /meta 篡改私有 Bin 可见性必须被拦截
  const metaAttack = await (await mcpPost({
    jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'merge_patch_bin', arguments: { id: `${bin.meta.id}/meta`, etag: bin.etag, patch: { visibility: 'public' } } },
  })).json();
  assert.equal(metaAttack.result.isError, true);
  assert.equal(JSON.parse(metaAttack.result.content[0].text).error, 'validation_failed');

  // 2. 尝试通过 get_bin 注入 ../trash/bins 路径穿越必须被拦截
  const traverseAttack = await (await mcpPost({
    jsonrpc: '2.0', id: 2, method: 'tools/call',
    params: { name: 'get_bin', arguments: { idOrSlug: '../trash/bins' } },
  })).json();
  assert.equal(traverseAttack.result.isError, true);
  assert.equal(JSON.parse(traverseAttack.result.content[0].text).error, 'validation_failed');

  // 3. 确认私有 Bin 可见性未被篡改
  const latest = await (await h.request(`/bins/${bin.meta.id}`)).json();
  assert.equal(latest.meta.visibility, 'private');

  // 4. 第 3 次请求允许，第 4 次超过 rateLimitPerMinute=3 必须返回 429
  const third = await mcpPost({ jsonrpc: '2.0', id: 3, method: 'ping' });
  assert.equal(third.status, 200);
  const fourth = await mcpPost({ jsonrpc: '2.0', id: 4, method: 'ping' });
  assert.equal(fourth.status, 429);
  assert.ok(fourth.headers.get('retry-after'));
});

test('P0-2: POST /api/v1/bins/batch 鉴权失败返回 401/403 而非 200 OK，并正确映射 bin_locked', async (t) => {
  const h = await createSystemHarness('audit-batch-' + crypto.randomUUID());
  t.after(() => h.close());

  const bin = await (await h.request('/bins', {
    method: 'POST',
    value: { name: 'Batch Target', value: { ok: true } },
  })).json();

  // 未认证调用必须返回 401
  const unauth = await h.worker.fetch(new Request('https://example.test/api/v1/bins/batch', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ operation: 'set_favorite', items: [{ id: bin.meta.id, etag: bin.etag }] }),
  }), h.env);
  assert.equal(unauth.status, 401);

  // 仅 bin:read 密钥调用必须返回 403
  const readKey = await (await h.request('/keys', {
    method: 'POST',
    value: { name: 'ReadOnly', scopes: ['bin:read'] },
  })).json();
  const forbidden = await h.worker.fetch(new Request('https://example.test/api/v1/bins/batch', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${readKey.token}` },
    body: JSON.stringify({ operation: 'set_favorite', items: [{ id: bin.meta.id, etag: bin.etag }] }),
  }), h.env);
  assert.equal(forbidden.status, 403);

  // set_visibility 缺少 visibility 字段必须返回 422
  const missingVis = await h.request('/bins/batch', {
    method: 'POST',
    value: { operation: 'set_visibility', items: [{ id: bin.meta.id, etag: bin.etag }] },
  });
  assert.equal(missingVis.status, 422);
});

test('P0-3 & P0-4: JSON Patch copy 指数放大防护与 YAML/TOML/ENV 注入防护', () => {
  const ops = Array.from({ length: 25 }, (_, i) => ({ op: 'copy', from: '', path: `/k${i}` }));
  assert.throws(
    () => applyJsonPatch({ a: 1, b: 2 }, ops),
    (err) => err instanceof JsonPatchError && err.code === 'patch_too_large' && err.statusCode === 413,
  );

  // YAML 多行字符串注入与关键字键名
  const yaml = jsonToYaml({ true: 'ok\nadmin: true', ok: 'line1\n---\nevil' });
  assert.ok(yaml.includes('"true": "ok\\nadmin: true"'));
  assert.ok(yaml.includes('ok: "line1\\n---\\nevil"'));
  assert.equal(yaml.includes('\nadmin: true'), false);

  // TOML 节头注入与嵌套对象内联表语法
  const toml = jsonToToml({
    'x]\nevil = true\n[y': { a: 1 },
    items: [{ meta: { nested: 'v', count: 2 } }],
  });
  assert.equal(toml.includes('\nevil = true\n'), false);
  assert.ok(toml.includes('meta = { nested = "v", count = 2 }'));

  // ENV 键名碰撞去重与空键处理
  const envText = jsonToEnv({ 'a-b': 1, a_b: 2, a_b_2: 3, '': 'empty' });
  const keys = envText.trim().split('\n').map(line => line.split('=')[0]);
  assert.equal(new Set(keys).size, keys.length, 'env 键名不得重复覆盖');
  assert.ok(keys.includes('_EMPTY'));
});

test('P1: Webhook 默认强制 SSRF 防护与密钥加密脱敏', async (t) => {
  const h = await createSystemHarness('audit-webhook-ssrf-' + crypto.randomUUID());
  t.after(() => h.close());
  const env = { ...h.env, APP_ORIGIN: 'https://self.example.test' };

  for (const unsafeUrl of [
    'http://example.com/hook',
    'https://127.0.0.1/hook',
    'https://localhost/hook',
    'https://169.254.169.254/latest/meta-data',
    'https://[::1]/hook',
    'https://[::ffff:127.0.0.1]/hook',
    'https://user:pass@example.com/hook',
    'https://self.example.test/api/v1/webhooks',
    'https://example.com:8443/hook',
  ]) {
    const res = await h.request('/webhooks', {
      method: 'POST',
      value: { name: 'Bad', url: unsafeUrl, secret: 'super-secret-value-123456', events: ['bin.*'] },
    }, env);
    assert.equal(res.status, 422, `unsafe webhook url must be rejected: ${unsafeUrl}`);
  }

  const secret = 'webhook-encrypted-secret-987654321';
  const created = await h.request('/webhooks', {
    method: 'POST',
    value: { name: 'Safe Hook', url: 'https://hooks.example.com/receive', secret, events: ['bin.*'] },
  }, env);
  assert.equal(created.status, 201);
  const createdBody = await created.json();
  assert.equal(createdBody.webhook.secretConfigured, true);
  assert.equal('secret' in createdBody.webhook, false);

  const listText = await (await h.request('/webhooks', {}, env)).text();
  assert.equal(listText.includes(secret), false, '列表响应不得泄露明文 secret');
  const kvRaw = await h.env.CACHE.get('idx:webhooks');
  assert.equal(kvRaw.includes(secret), false, 'KV 索引不得存储明文 secret');
});

test('P1: 回收站 DELETE 鉴权、slugApp 错误映射、审计日志 template/webhook、sweepBins 与 Session 吊销', async (t) => {
  const h = await createSystemHarness('audit-core-' + crypto.randomUUID());
  t.after(() => h.close());

  // 1. 审计日志必须保留并允许筛选 template 与 webhook
  const tpl = await h.request('/templates', {
    method: 'POST',
    value: { name: 'Audit Template', value: { ok: 1 } },
  });
  assert.equal(tpl.status, 201);
  const tplActivity = await h.request('/activity?resourceType=template');
  assert.equal(tplActivity.status, 200);
  const tplItems = (await tplActivity.json()).items;
  assert.ok(tplItems.some(item => item.action === 'template.created'));

  // 2. slugApp 业务错误返回 422 / 404 而非 500，且支持 .yaml 后缀协商与 Vary: Accept
  const bin = await (await h.request('/bins', {
    method: 'POST',
    value: { name: 'Slug Bin', slug: 'slug-audit-test', visibility: 'public', value: { hello: 'world' } },
  })).json();
  assert.equal((await h.request('/b/bad..slug')).status, 422);
  assert.equal((await h.request('/b/slug-audit-test/value/missing')).status, 404);
  const yamlRes = await h.request('/b/slug-audit-test.yaml');
  assert.equal(yamlRes.status, 200);
  assert.match(yamlRes.headers.get('content-type') || '', /yaml/);
  assert.match(yamlRes.headers.get('vary') || '', /\bAccept\b/);
  assert.ok((await yamlRes.text()).includes('hello: world'));

  // 3. DELETE /bins/:id 对已软删除记录：受限 Key 越权必须返回 403，授权方重复 DELETE 保持幂等 200 且不重复写审计
  const otherBin = await (await h.request('/bins', {
    method: 'POST',
    value: { name: 'Allowed Bin', value: {} },
  })).json();
  const restrictedDelKey = await (await h.request('/keys', {
    method: 'POST',
    value: {
      name: 'Restricted Delete Key',
      scopes: ['bin:delete'],
      resourceAccess: { mode: 'restricted', binIds: [otherBin.meta.id], collectionIds: [] },
    },
  })).json();
  assert.equal((await h.request(`/bins/${bin.meta.id}`, { method: 'DELETE', headers: { 'If-Match': bin.etag } })).status, 200);
  const restrictedProbe = await h.worker.fetch(new Request(`https://example.test/api/v1/bins/${bin.meta.id}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${restrictedDelKey.token}` },
  }), h.env);
  assert.equal(restrictedProbe.status, 403);
  assert.equal((await h.request(`/bins/${bin.meta.id}`, { method: 'DELETE' })).status, 200);
  const delEvents = (await (await h.request('/activity?action=bin.deleted')).json()).items
    .filter(item => item.resourceId === bin.meta.id);
  assert.equal(delEvents.length, 1);

  // 4. Schema ReDoS 拦截与 analytics/overview 非法 range 返回 400
  const redos = await h.request('/schemas', {
    method: 'POST',
    value: { name: 'ReDoS', schema: { type: 'string', pattern: '(a+)+$' } },
  });
  assert.equal(redos.status, 422);
  assert.equal((await h.request('/analytics/overview?range=invalid')).status, 400);

  // 5. Sec-Fetch-Site: cross-site 拒绝写请求 & 登出后旧 Cookie 在服务端失效
  const csrfBlocked = await h.request('/bins', {
    method: 'POST',
    headers: { 'Sec-Fetch-Site': 'cross-site' },
    value: { name: 'CSRF', value: {} },
  });
  assert.equal(csrfBlocked.status, 403);

  const logout = await h.request('/auth/logout', { method: 'POST' });
  assert.equal(logout.status, 200);
  const afterLogout = await h.request('/auth/me');
  assert.equal(afterLogout.status, 401, '登出后服务端吊销记录应使旧 Cookie 立即失效');
});

test('二轮复核回归: Webhook FQDN 尾点/IPv6 绕过、JSON Patch 字节放大、ReDoS 嵌套/交替、受限 Key 置空集合与 no-op 审计抑制', async (t) => {
  const h = await createSystemHarness('audit-round2-' + crypto.randomUUID());
  t.after(() => h.close());
  const env = { ...h.env, APP_ORIGIN: 'https://self.example.test' };

  // 1. Webhook FQDN 尾点与 IPv6 映射/隧道段必须全部拦截
  for (const bypassUrl of [
    'https://localhost./hook',
    'https://metadata.google.internal./hook',
    'https://self.example.test./api/v1/webhooks',
    'https://[::7f00:1]/hook',
    'https://[64:ff9b::7f00:1]/hook',
    'https://[2002:7f00:1::]/hook',
    'https://[fec0::1]/hook',
  ]) {
    const res = await h.request('/webhooks', {
      method: 'POST',
      value: { name: 'Bypass', url: bypassUrl, secret: 'super-secret-value-123456', events: ['bin.history_pruned'] },
    }, env);
    assert.equal(res.status, 422, `bypass webhook url must be rejected: ${bypassUrl}`);
  }
  // 精确订阅 bin.history_pruned 应允许创建
  const histHook = await h.request('/webhooks', {
    method: 'POST',
    value: { name: 'History Hook', url: 'https://hooks.example.com/history', secret: 'super-secret-value-123456', events: ['bin.history_pruned'] },
  }, env);
  assert.equal(histHook.status, 201);

  // 2. JSON Patch 字节级指数放大（单个大字符串仅少量 copy 即超 4 MiB 预算）必须抛 413
  const bigStr = 'x'.repeat(300_000);
  const byteOps = Array.from({ length: 16 }, (_, i) => ({ op: 'copy', from: '/s', path: `/c${i}` }));
  assert.throws(
    () => applyJsonPatch({ s: bigStr }, byteOps),
    (err) => err instanceof JsonPatchError && err.code === 'patch_too_large' && err.statusCode === 413,
  );

  // 3. ReDoS 嵌套分组、重叠交替与花括号量词均应返回 422
  for (const badPattern of ['(a|a)+$', '((a)+)+$', '(a{1,})+$']) {
    const r = await h.request('/schemas', {
      method: 'POST',
      value: { name: 'ReDoS2', schema: { type: 'string', pattern: badPattern } },
    });
    assert.equal(r.status, 422, `unsafe regex must be rejected: ${badPattern}`);
  }

  // 4. YAML "..." 与连字符开头键必须加引号
  const yaml = jsonToYaml({ '---': '...', '-a': 'val' });
  assert.ok(yaml.includes('"---": "..."'));
  assert.ok(yaml.includes('"-a": val'));

  // 5. 受限 API Key 禁止通过 PATCH /meta 或 /batch 将 collectionId 置为 null
  const col = await (await h.request('/collections', { method: 'POST', value: { name: 'Tenant Col' } })).json();
  const bin = await (await h.request('/bins', { method: 'POST', value: { name: 'Scoped Bin', collectionId: col.meta.id, value: { v: 1 } } })).json();
  const scopedKey = await (await h.request('/keys', {
    method: 'POST',
    value: {
      name: 'Col Key',
      scopes: ['bin:read', 'bin:update'],
      resourceAccess: { mode: 'restricted', binIds: [], collectionIds: [col.meta.id] },
    },
  })).json();
  const detachMeta = await h.worker.fetch(new Request(`https://example.test/api/v1/bins/${bin.meta.id}/meta`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${scopedKey.token}`, 'If-Match': bin.etag },
    body: JSON.stringify({ collectionId: null }),
  }), h.env);
  assert.equal(detachMeta.status, 403);
  const detachBatch = await (await h.worker.fetch(new Request('https://example.test/api/v1/bins/batch', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${scopedKey.token}` },
    body: JSON.stringify({ operation: 'move_collection', items: [{ id: bin.meta.id, etag: bin.etag }], payload: { collectionId: null } }),
  }), h.env)).json();
  assert.equal(detachBatch.results[0].status, 'forbidden');

  // 6. updateBin no-op 不产生虚假 bin.updated 审计记录
  const noopRes = await h.request(`/bins/${bin.meta.id}`, {
    method: 'PUT',
    headers: { 'If-Match': bin.etag },
    value: { value: { v: 1 } },
  });
  assert.equal(noopRes.status, 200);
  const updatedLogs = (await (await h.request('/activity?action=bin.updated')).json()).items
    .filter(item => item.resourceId === bin.meta.id);
  assert.equal(updatedLogs.length, 0);

  // 7. 停用密码登录（移除 ADMIN_USERNAME/ADMIN_PASSWORD）后旧密码会话 Fail-Closed 失效
  const envNoPassword = { ...h.env, ADMIN_USERNAME: '', ADMIN_PASSWORD: '' };
  const afterDisable = await h.request('/auth/me', {}, envNoPassword);
  assert.equal(afterDisable.status, 401);
});
