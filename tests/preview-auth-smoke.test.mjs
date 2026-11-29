import assert from 'node:assert/strict';
import { test } from 'node:test';
import { credentialedSmoke } from '../scripts/check-sec002-preview-auth.mjs';

test('SEC-002 authenticated smoke cannot reach production or use missing credentials', async () => {
  let requests = 0;
  const fetchImpl = async () => { requests++; throw Error('unexpected request'); };
  await assert.rejects(credentialedSmoke({ fetchImpl }), /SEC002_PREVIEW_ADMIN_PASSWORD/);
  await assert.rejects(credentialedSmoke({
    password: 'only-for-tests-1234567890', origin: 'https://js.gnn.im', fetchImpl,
  }), /origin_must_be_sec002_preview/);
  await assert.rejects(credentialedSmoke({
    username: 'production-admin', password: 'only-for-tests-1234567890', fetchImpl,
  }), /username_must_be_preview_admin/);
  assert.equal(requests, 0);
});

test('SEC-002 smoke detects missing Preview secrets without password guesses or writes', async () => {
  let requests = 0;
  const fetchImpl = async (_url, opt) => {
    requests++;
    assert.equal(opt.method, 'GET');
    return Response.json({ passwordEnabled: false });
  };
  await assert.rejects(credentialedSmoke({
    password: 'only-for-tests-1234567890', fetchImpl,
  }), /Set Preview-only ADMIN_PASSWORD and SESSION_SECRET/);
  assert.equal(requests, 1);
});

test('SEC-002 auth smoke 在多 Set-Cookie 响应头下精确提取 jb_session=', async () => {
  let seenCookie = '';
  const fetchImpl = async (url, opt = {}) => {
    const pathname = new URL(url).pathname;
    if (pathname === '/api/v1/auth/config') {
      return Response.json({ passwordEnabled: true });
    }
    if (pathname === '/api/v1/auth/login') {
      const headers = new Headers({ 'content-type': 'application/json' });
      headers.append('set-cookie', '__cf_bm=bot-cookie-value; Path=/; HttpOnly');
      headers.append('set-cookie', 'jb_session=session-token-xyz; Path=/; HttpOnly; Secure');
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers });
    }
    if (pathname === '/api/v1/bins' && opt.method === 'POST') {
      seenCookie = opt.headers?.Cookie || '';
      return new Response(JSON.stringify({ error: 'stop_early_for_test' }), { status: 500 });
    }
    return Response.json({ items: [] });
  };

  await assert.rejects(
    credentialedSmoke({ password: 'only-for-tests-1234567890', fetchImpl, skipMinuteWait: true }),
    /HTTP 500/,
  );
  assert.equal(seenCookie, 'jb_session=session-token-xyz');
});
