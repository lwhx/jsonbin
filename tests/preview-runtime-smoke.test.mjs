import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { runPreviewSmoke, previewOrigin, SEC002_PREVIEW_ORIGIN } from '../scripts/check-sec002-preview.mjs';

const requestId = 'f550edb6-75ee-4cbb-98d7-2fb6ed87d450';
function mockService({ kv = false, passwordEnabled = false, denyCORS = false, limiterBound = true } = {}) {
  const requests = [];
  const transport = async (url, init) => {
    const u = new URL(url);
    requests.push({ path: u.pathname, method: init.method, headers: init.headers });
    assert.equal(u.origin, SEC002_PREVIEW_ORIGIN);
    assert.ok(['GET', 'OPTIONS'].includes(init.method), 'never write to Preview');
    assert.equal(init.redirect, 'error', 'do not follow redirects');
    const headers = {
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'x-frame-options': 'DENY',
      'content-security-policy': "default-src 'none'",
      'x-request-id': requestId,
      'content-type': 'application/json',
    };
    if (init.method === 'OPTIONS') {
      if (!denyCORS && init.headers.Origin === SEC002_PREVIEW_ORIGIN) {
        headers['access-control-allow-origin'] = SEC002_PREVIEW_ORIGIN;
        headers['access-control-allow-credentials'] = 'true';
      }
      return new Response(null, { status: 204, headers });
    }
    if (u.pathname === '/api/v1/system/health') {
      return Response.json({ ok: true, service: 'jsonbin', version: '3.2.0',
        storage: { r2: true, kv }, rateLimiterConfigured: limiterBound }, { headers });
    }
    if (u.pathname === '/api/v1/auth/config') {
      return Response.json({ passwordEnabled, githubEnabled: false }, { headers });
    }
    if (u.pathname === '/api/v1/openapi.json') {
      return Response.json({ openapi: '3.1.0' }, { headers });
    }
    return Response.json({ error: 'unauthorized' }, { status: 401, headers });
  };
  return { requests, transport };
}

test('SEC-002 preview probe allows only the approved test hostname', () => {
  assert.equal(previewOrigin(SEC002_PREVIEW_ORIGIN), SEC002_PREVIEW_ORIGIN);
  for (const target of ['https://example.com', 'https://js.gnn.im',
    'https://jsonbin.whuil1213.workers.dev', SEC002_PREVIEW_ORIGIN + '/api/v1/bins',
    SEC002_PREVIEW_ORIGIN + '/?other=1']) {
    assert.throws(() => previewOrigin(target), /origin_must_be_sec002_preview/);
  }
});

test('SEC-002 preview smoke is non-mutating and checks isolated bindings, auth and CORS', async () => {
  const { transport, requests } = mockService();
  const report = await runPreviewSmoke({ fetchImpl: transport });
  assert.equal(report.ok, true, JSON.stringify(report.checks));
  assert.equal(report.coverage, 'read-only-public-and-anonymous');
  assert.equal(report.checks.filter(x => !x.passed).length, 0);
  assert.equal(report.warnings.length, 1);
  assert.ok(requests.every(x => x.method === 'GET' || x.method === 'OPTIONS'));
  assert.ok(requests.some(x => x.headers.Authorization === 'Bearer invalid-sec002-smoke-token'));
});

test('SEC-002 preview smoke fails on an absent limiter, unsafe inherited production KV or bad CORS', async () => {
  const missingLimiter = await runPreviewSmoke({ fetchImpl: mockService({ limiterBound: false }).transport });
  assert.equal(missingLimiter.ok, false);
  assert.ok(missingLimiter.checks.some(x => x.name === 'Preview limiter binding present' && !x.passed));
  const kv = await runPreviewSmoke({ fetchImpl: mockService({ kv: true }).transport });
  assert.equal(kv.ok, false);
  assert.ok(kv.checks.some(x => x.name === 'No production KV on Preview' && !x.passed));
  const cors = await runPreviewSmoke({ fetchImpl: mockService({ denyCORS: true }).transport });
  assert.equal(cors.ok, false);
  assert.ok(cors.checks.some(x => x.name === 'Only application Origin receives CORS credentials' && !x.passed));
});

test('SEC-002 preview smoke confirms password readiness without displaying credentials', async () => {
  const r = await runPreviewSmoke({ fetchImpl: mockService({ passwordEnabled: true }).transport });
  assert.equal(r.ok, true);
  assert.equal(r.warnings.length, 0);
});

test('usage-staging-smoke 支持从任意工作目录解析 jsonc，check-production 对非 JSON 响应不中断', async () => {
  // 1. 从临时目录运行 usage-staging-smoke.mjs --check 仍能正确定位并解析 wrangler JSONC 配置
  const stagingScript = resolve('scripts', 'usage-staging-smoke.mjs');
  const stagingResult = await new Promise(done => {
    const child = spawn(process.execPath, [stagingScript, '--check'], { cwd: tmpdir(), stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', c => stdout += c);
    child.stderr.on('data', c => stderr += c);
    child.on('exit', code => done({ code, stdout, stderr }));
  });
  assert.equal(stagingResult.code, 0, stagingResult.stderr);
  assert.match(stagingResult.stdout, /isolation verified/);

  // 2. check-production.mjs 在 /api/v1/system/health 返回 502 HTML 时按项报告状态码而不中断后续检查
  const server = createServer((req, res) => {
    if (req.url === '/api/v1/system/health') {
      res.writeHead(502, { 'Content-Type': 'text/html' });
      res.end('<html>Bad Gateway</html>');
      return;
    }
    if (req.url === '/api/v1/auth/config') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ passwordEnabled: true, githubEnabled: false }));
      return;
    }
    res.writeHead(401, { 'Cache-Control': 'no-store' });
    res.end();
  });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  const addr = server.address();
  const origin = `http://127.0.0.1:${addr.port}`;
  try {
    const prodScript = resolve('scripts', 'check-production.mjs');
    const prodResult = await new Promise(done => {
      const child = spawn(process.execPath, [prodScript, origin], { stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = '', stderr = '';
      child.stdout.on('data', c => stdout += c);
      child.stderr.on('data', c => stderr += c);
      child.on('exit', code => done({ code, stdout, stderr }));
    });
    assert.equal(prodResult.code, 1);
    assert.match(prodResult.stdout, /FAIL health service\/version\/bindings \(HTTP 502\)/);
    assert.match(prodResult.stdout, /PASS at least one administrator auth provider configured/);
    assert.match(prodResult.stdout, /PASS anonymous private management rejected/);
  } finally {
    await new Promise(done => server.close(done));
  }
});
