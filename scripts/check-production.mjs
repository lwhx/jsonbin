import { readFile } from 'node:fs/promises';

const version = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')).version;

function originOf(value) {
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || url.pathname !== '/') {
    throw new Error('origin_required');
  }
  return url.origin;
}

let failures = 0;
function check(name, valid, detail = '') {
  console.log(`${valid ? 'PASS' : 'FAIL'} ${name}${detail ? ` (${detail})` : ''}`);
  if (!valid) failures++;
}

async function safeRequest(request, path, options = {}) {
  try {
    return await request(path, options);
  } catch (error) {
    return { ok: false, status: 0, error: String(error?.message || error), headers: new Headers(), json: async () => null };
  }
}

try {
  const origin = originOf(process.argv[2] ?? process.env.JSONBIN_PRODUCTION_ORIGIN);
  const browserOrigin = originOf(process.env.JSONBIN_BROWSER_ORIGIN ?? origin);
  const request = (path, options = {}) => fetch(origin + path, { ...options, redirect: 'error', signal: AbortSignal.timeout(10_000) });

  // 按检查项安全解析 JSON，避免单个端点返回非 JSON（如 502 HTML）中断其余检查。
  const health = await safeRequest(request, '/api/v1/system/health');
  const info = health.status === 200 ? await health.json().catch(() => null) : null;
  check(
    'health service/version/bindings',
    health.status === 200 &&
      info?.ok === true &&
      info?.service === 'jsonbin' &&
      info?.version === version &&
      info?.storage?.r2 === true &&
      info?.storage?.kv === true &&
      info?.rateLimiterConfigured === true,
    health.status ? `HTTP ${health.status}${health.status === 200 && !info ? ', non-JSON body' : ''}` : 'request failed',
  );

  const authConfigResponse = await safeRequest(request, '/api/v1/auth/config');
  const authConfig = authConfigResponse.status === 200 ? await authConfigResponse.json().catch(() => null) : null;
  check(
    'at least one administrator auth provider configured',
    authConfigResponse.status === 200 &&
      (authConfig?.passwordEnabled === true || authConfig?.githubEnabled === true),
    authConfigResponse.status
      ? `HTTP ${authConfigResponse.status}${authConfigResponse.status === 200 && !authConfig ? ', non-JSON body' : ''}`
      : 'request failed',
  );

  check(
    'API security headers',
    health.status > 0 &&
      health.headers.get('cache-control') === 'no-store' &&
      health.headers.get('x-content-type-options') === 'nosniff' &&
      health.headers.get('x-frame-options') === 'DENY' &&
      Boolean(health.headers.get('content-security-policy')?.includes("default-src 'none'")) &&
      /^[\da-f-]{36}$/i.test(health.headers.get('x-request-id') ?? ''),
    health.status ? `HTTP ${health.status}` : 'request failed',
  );

  const html = await safeRequest(request, '/');
  const csp = html.headers.get('content-security-policy') ?? '';
  check(
    'HTML security headers',
    html.status === 200 &&
      Boolean(html.headers.get('content-type')?.includes('text/html')) &&
      html.headers.get('x-content-type-options') === 'nosniff' &&
      html.headers.get('x-frame-options') === 'DENY' &&
      html.headers.get('referrer-policy') === 'no-referrer' &&
      csp.includes("script-src 'self'") &&
      csp.includes("frame-ancestors 'none'") &&
      !csp.includes('unsafe-eval'),
    html.status ? `HTTP ${html.status}` : 'request failed',
  );

  const anonymous = await safeRequest(request, '/api/v1/bins');
  check(
    'anonymous private management rejected',
    anonymous.status === 401 && anonymous.headers.get('cache-control') === 'no-store',
    anonymous.status ? `HTTP ${anonymous.status}` : 'request failed',
  );

  for (const [name, value, allowed] of [
    ['browser origin', browserOrigin, true],
    ['foreign origin', 'https://cors-probe.invalid', false],
    ['opaque origin', 'null', false],
  ]) {
    const response = await safeRequest(request, '/api/v1/bins', {
      method: 'OPTIONS',
      headers: {
        Origin: value,
        'Access-Control-Request-Method': 'PATCH',
        'Access-Control-Request-Headers': 'Content-Type,Authorization,If-Match',
      },
    });
    check(
      `CORS ${name}`,
      response.status === 204 &&
        response.headers.get('access-control-allow-origin') === (allowed ? value : null) &&
        response.headers.get('cache-control') === 'no-store' &&
        /Origin/i.test(response.headers.get('vary') ?? '') &&
        (!allowed || response.headers.get('access-control-allow-credentials') === 'true'),
      response.status ? `HTTP ${response.status}` : 'request failed',
    );
  }
} catch {
  console.error('FAIL production probe could not complete; check the origin, connectivity and deployment');
  failures++;
}
if (failures) process.exitCode = 1;
