import { test, expect, type Page } from "@playwright/test";

test.beforeEach(async ({ page }) => {
  const login = await page.request.post("/api/v1/auth/login", {
    data: { username: "browser-test", password: process.env.JSONBIN_TEST_PASSWORD },
  });
  expect(login.status()).toBe(200);
});

async function create(page: Page) {
  const response = await page.request.post("/api/v1/bins", { data: { name: "浏览器验收", value: { initial: true } } });
  expect(response.status()).toBe(201);
  const record = await response.json();
  await page.goto(`/#/bins/${record.meta.id}`);
  await expect(page.getByRole("heading", { name: "浏览器验收", exact: true })).toBeVisible();
  return record;
}
async function edit(page: Page, text: string) {
  await expect(page.locator(".monaco-editor")).toBeVisible();
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.evaluate(value => navigator.clipboard.writeText(value), text);
  await page.getByRole("textbox", { name: "JSON 编辑器", exact: true }).focus();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.press("ControlOrMeta+v");
}

test("数据锁持久化、禁止编辑与删除，单独解锁后可继续保存", async ({ page }) => {
  const record = await create(page), path = `/api/v1/bins/${record.meta.id}`;
  await page.getByRole("tab", { name: "设置", exact: true }).click();
  await page.getByLabel("名称", { exact: true }).fill("未保存设置");
  await expect(page.getByRole("button", { name: "锁定数据仓", exact: true })).toBeDisabled();
  await page.getByLabel("名称", { exact: true }).fill("浏览器验收");
  await page.getByRole("button", { name: "锁定数据仓", exact: true }).click();
  await expect(page.locator(".detail-notice[role=status]")).toContainText("数据仓已锁定");
  const locked = await (await page.request.get(path)).json();
  expect(locked.meta.locked).toBe(true); expect(locked.meta.currentVersion).toBe(1);
  await expect(page.getByLabel("名称", { exact: true })).toBeDisabled();
  await expect(page.getByRole("button", { name: "删除数据仓", exact: true })).toBeDisabled();
  await page.reload();
  await expect(page.locator(".detail-badges")).toContainText("已锁定");
  await expect(page.getByRole("button", { name: "格式化", exact: true })).toBeDisabled();
  await expect(page.getByRole("button", { name: "保存 JSON", exact: true })).toBeDisabled();
  await page.getByRole("tab", { name: "设置", exact: true }).click();
  await page.getByRole("button", { name: "解除数据锁", exact: true }).click();
  await expect(page.locator(".detail-notice[role=status]")).toContainText("数据锁已解除");
  await expect(page.getByLabel("名称", { exact: true })).toBeEnabled();
  await expect(page.getByRole("button", { name: "删除数据仓", exact: true })).toBeEnabled();
  await page.getByRole("tab", { name: "编辑器", exact: true }).click();
  await edit(page, '{"unlocked":true}');
  await page.getByRole("button", { name: "保存 JSON", exact: true }).click();
  await expect(page.locator(".detail-notice[role=status]")).toContainText("保存成功");
  const saved = await (await page.request.get(path)).json();
  expect(saved.meta.currentVersion).toBe(2); expect(saved.value).toEqual({ unlocked: true });
});

test("公开设置开放匿名当前读取，切回私有立即收回，API 页提供局部更新说明", async ({ page, playwright }) => {
  const record = await create(page), path = `/api/v1/bins/${record.meta.id}`;
  const anonymous = await playwright.request.newContext({ baseURL: "http://127.0.0.1:5174", extraHTTPHeaders: { "CF-Connecting-IP": "203.0.113.34" } });
  try {
    expect((await anonymous.get(path)).status()).toBe(401);
    await page.getByRole("tab", { name: "设置", exact: true }).click();
    await page.getByLabel("可见性", { exact: true }).selectOption("public");
    await expect(page.getByRole("tabpanel")).toContainText("匿名读取当前 JSON 和元数据");
    await page.getByRole("button", { name: "保存设置", exact: true }).click();
    await expect(page.locator(".detail-notice[role=status]")).toContainText("设置保存成功");
    const response = await anonymous.get(path);
    expect(response.status()).toBe(200); expect(response.headers()["cache-control"]).toBe("no-store");
    expect((await response.json()).value).toEqual({ initial: true });
    expect((await (await anonymous.get(path + "/value/initial")).json()).value).toBe(true);
    expect((await anonymous.get(path + "/versions/1")).status()).toBe(401);
    expect((await anonymous.patch(path, { data: { initial: false }, headers: { "If-Match": record.etag } })).status()).toBe(401);
    await page.getByRole("tab", { name: "API", exact: true }).click();
    await expect(page.getByRole("tabpanel")).toContainText("此数据仓已公开");
    await expect(page.getByRole("tabpanel")).toContainText("application/merge-patch+json");
    await expect(page.getByRole("tabpanel")).toContainText("/value/settings/theme");
    await page.getByRole("tab", { name: "设置", exact: true }).click();
    await page.getByLabel("可见性", { exact: true }).selectOption("private");
    await page.getByRole("button", { name: "保存设置", exact: true }).click();
    await expect(page.locator(".detail-notice[role=status]")).toContainText("设置保存成功");
    expect((await anonymous.get(path)).status()).toBe(401);
    expect((await anonymous.get(path + "/value/initial")).status()).toBe(401);
    await page.reload();
    await expect(page.locator(".detail-badges")).toContainText("私有");
  } finally { await anonymous.dispose(); }
});

test("数据锁网络错误与过期 ETag 可重试，不会覆盖远端更新", async ({ page }) => {
  const record = await create(page), path = `/api/v1/bins/${record.meta.id}`;
  await page.getByRole("tab", { name: "设置", exact: true }).click();
  await page.route(`**${path}/meta`, route => route.abort("failed"));
  await page.getByRole("button", { name: "锁定数据仓", exact: true }).click();
  await expect(page.locator(".detail-error[role=alert]")).toContainText("无法连接");
  await expect(page.getByRole("button", { name: "锁定数据仓", exact: true })).toBeEnabled();
  await page.unroute(`**${path}/meta`);
  expect((await page.request.put(path, { headers: { "If-Match": record.etag }, data: { value: { remote: true } } })).status()).toBe(200);
  await page.getByRole("button", { name: "锁定数据仓", exact: true }).click();
  await expect(page.locator(".detail-error[role=alert]")).toContainText("数据已被其他请求修改");
  expect((await (await page.request.get(path)).json()).meta.locked).toBe(false);
  await page.getByRole("button", { name: "重新加载最新版本", exact: true }).click();
  await expect(page.locator(".detail-error[role=alert]")).not.toBeVisible();
  await page.getByRole("button", { name: "锁定数据仓", exact: true }).click();
  await expect(page.locator(".detail-notice[role=status]")).toContainText("数据仓已锁定");
  const current = await (await page.request.get(path)).json();
  expect(current.value).toEqual({ remote: true }); expect(current.meta.currentVersion).toBe(2);
});

test("删除确认限制键盘焦点，取消后恢复焦点，删除中保持弹窗", async ({ page }) => {
  const record = await create(page);
  const trigger = page.getByRole("button", { name: "删除数据仓", exact: true });
  await trigger.click();
  const dialog = page.getByRole("dialog", { name: "删除数据仓？" });
  const cancel = dialog.getByRole("button", { name: "取消", exact: true });
  const confirm = dialog.getByRole("button", { name: "确认删除", exact: true });
  await expect(cancel).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(confirm).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(cancel).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(confirm).toBeFocused();
  await page.getByRole("button", { name: "返回数据仓", exact: true }).evaluate(element => element.focus());
  await expect(cancel).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(dialog).not.toBeVisible();
  await expect(trigger).toBeFocused();
  await trigger.click();
  await cancel.click();
  await expect(trigger).toBeFocused();

  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route(`**/api/v1/bins/${record.meta.id}`, async route => {
    if (route.request().method() !== "DELETE") { await route.continue(); return; }
    await gate;
    await route.fulfill({ status: 500, contentType: "application/json", body: '{"error":"internal_server_error"}' });
  });
  try {
    await trigger.click();
    await confirm.click();
    await expect(dialog.getByRole("button", { name: "正在删除…" })).toBeDisabled();
    await expect(dialog).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(dialog).toBeFocused();
    await page.keyboard.press("Shift+Tab");
    await expect(dialog).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeVisible();
  } finally { release(); }
  await expect(dialog).not.toBeVisible();
  await expect(trigger).toBeFocused();
  await expect(page.locator(".detail-error[role=alert]")).toBeVisible();
  await page.unroute(`**/api/v1/bins/${record.meta.id}`);
  expect((await page.request.delete(`/api/v1/bins/${record.meta.id}`)).status()).toBe(200);
});

test("详情页支持编辑、保存、刷新和元数据修改", async ({ page }) => {
  const record = await create(page);
  await edit(page, '{"saved":true}');
  await page.getByRole("button", { name: "保存 JSON", exact: true }).click();
  await expect(page.locator(".detail-notice[role=status]")).toContainText("保存成功");
  await page.reload();
  await expect(page.getByRole("heading", { name: "浏览器验收", exact: true })).toBeVisible();
  const stored = await (await page.request.get(`/api/v1/bins/${record.meta.id}`)).json();
  expect(stored.value).toEqual({ saved: true }); expect(stored.meta.currentVersion).toBe(2);
  await page.getByRole("tab", { name: "设置", exact: true }).click();
  await page.getByLabel("名称", { exact: true }).fill("已改名");
  await page.getByLabel("描述", { exact: true }).fill("详情页设置");
  await page.getByLabel("可见性", { exact: true }).selectOption("public");
  await page.getByRole("button", { name: "保存设置", exact: true }).click();
  await expect(page.getByRole("heading", { name: "已改名", exact: true })).toBeVisible();
  expect((await (await page.request.get(`/api/v1/bins/${record.meta.id}`)).json()).meta.currentVersion).toBe(2);
  await page.getByRole("button", { name: "删除数据仓", exact: true }).click();
  await page.getByRole("button", { name: "确认删除", exact: true }).click();
  await expect(page).toHaveURL(/#\/bins$/);
  expect((await page.request.get(`/api/v1/bins/${record.meta.id}`)).status()).toBe(404);
});

test("非法 JSON 和旧 ETag 不会静默覆盖内容", async ({ page }) => {
  const record = await create(page);
  await edit(page, "{bad");
  await expect(page.getByRole("button", { name: "保存 JSON", exact: true })).toBeDisabled();
  await expect(page.locator(".detail-error[role=alert]")).toContainText("JSON 语法");
  await edit(page, '{"local":true}');
  const response = await page.request.put(`/api/v1/bins/${record.meta.id}`, {
    headers: { "If-Match": record.etag }, data: { value: { remote: true } },
  });
  expect(response.status()).toBe(200);
  await page.getByRole("button", { name: "保存 JSON", exact: true }).click();
  await expect(page.locator(".detail-error[role=alert]")).toContainText("其他请求修改");
  await expect(page.getByText("未保存", { exact: true })).toBeVisible();
  expect((await (await page.request.get(`/api/v1/bins/${record.meta.id}`)).json()).value).toEqual({ remote: true });
  await page.getByRole("button", { name: "返回数据仓", exact: true }).click();
  await page.getByRole("dialog", { name: "放弃未保存的修改？", exact: true }).getByRole("button", { name: "继续编辑", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(record.meta.id));
});

test("列表创建后能打开详情，手机和深色界面可用", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/#/bins");
  await page.getByRole("button", { name: "新建数据仓", exact: true }).first().click();
  await page.getByLabel("名称", { exact: true }).fill("移动端数据仓");
  await page.getByRole("button", { name: "新建数据仓", exact: true }).last().click();
  await expect(page.getByRole("heading", { name: "移动端数据仓", exact: true, level: 1 })).toBeVisible();
  await expect(page).toHaveURL(/#\/bins\/[^/]+$/);
  await page.getByRole("button", { name: "切换明暗主题" }).click();
  await expect(page.locator("html")).toHaveClass(/dark/);
  await expect(page.getByRole("button", { name: "保存 JSON", exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test("锁定、网络中断和登录过期时保留草稿", async ({ page }) => {
  const record = await create(page);
  await edit(page, '{"draft":true}');
  const url = `**/api/v1/bins/${record.meta.id}`;
  await page.route(url, async route => {
    if (route.request().method() === "PUT") await route.fulfill({ status: 423, contentType: "application/json", body: '{"error":"bin_locked"}' });
    else await route.continue();
  });
  await page.getByRole("button", { name: "保存 JSON", exact: true }).click();
  await expect(page.locator(".detail-error[role=alert]")).toContainText("已锁定");
  await page.unroute(url);
  await page.route(url, async route => {
    if (route.request().method() === "PUT") await route.abort("connectionfailed"); else await route.continue();
  });
  await page.getByRole("button", { name: "保存 JSON", exact: true }).click();
  await expect(page.locator(".detail-error[role=alert]")).toContainText("无法连接");
  await page.unroute(url);
  await page.request.post("/api/v1/auth/logout");
  await page.getByRole("button", { name: "保存 JSON", exact: true }).click();
  await expect(page.locator(".detail-error[role=alert]")).toContainText("登录已过期");
  await expect(page.getByText("未保存", { exact: true })).toBeVisible();
  await expect(page.locator(".monaco-editor .view-lines")).toContainText("draft");
});

test("格式化、复制、键盘打开卡片与前进后退", async ({ page }) => {
  const record = await create(page);
  await edit(page, '{"format":true}');
  await page.getByRole("button", { name: "格式化", exact: true }).click();
  await expect(page.locator(".monaco-editor .view-lines")).toContainText("format");
  await page.getByRole("button", { name: "保存 JSON", exact: true }).click();
  await expect(page.locator(".detail-notice[role=status]")).toContainText("保存成功");
  await page.getByRole("button", { name: "复制 Bin ID", exact: true }).click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(record.meta.id);
  await page.getByRole("button", { name: "复制 API 地址", exact: true }).click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toContain(`/api/v1/bins/${record.meta.id}`);
  await page.getByRole("button", { name: "返回数据仓", exact: true }).click();
  const card = page.getByRole("button", { name: "打开数据仓 浏览器验收", exact: true }).filter({ hasText: record.meta.id });
  await card.focus(); await page.keyboard.press("Enter");
  await expect(page).toHaveURL(new RegExp(record.meta.id));
  await page.goBack(); await expect(page).toHaveURL(/#\/bins$/);
  await page.goForward(); await expect(page.getByRole("heading", { name: "浏览器验收", exact: true })).toBeVisible();
});

test("登录过期后网络重连不会丢弃未保存内容", async ({ page }) => {
  await page.clock.install();
  await create(page);
  await edit(page, '{"draft":true}');
  await page.request.post("/api/v1/auth/logout");
  await page.evaluate(() => window.dispatchEvent(new Event("offline")));
  await page.clock.fastForward(16_000);
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect(page.getByText("未保存", { exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: "浏览器验收", exact: true })).toBeVisible();
  // Wait for any reconnect request to settle, then verify that the editor survived.
  await page.getByRole("button", { name: "保存 JSON", exact: true }).click();
  await expect(page.locator(".detail-error[role=alert]")).toContainText("登录已过期");
  await expect(page.locator(".monaco-editor .view-lines")).toContainText("draft");
});

test("旧读取请求不能覆盖保存成功后的元数据", async ({ page }) => {
  await page.clock.install();
  const record = await create(page);
  await page.getByRole("tab", { name: "设置", exact: true }).click();
  let release!: () => void;
  let intercepted!: () => void;
  const pending = new Promise<void>(resolve => { intercepted = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route(`**/api/v1/bins/${record.meta.id}`, async route => {
    if (route.request().method() !== "GET") { await route.continue(); return; }
    intercepted(); await gate;
    await route.fulfill({ status: 200, contentType: "application/json", headers: { ETag: record.etag }, body: JSON.stringify(record) }).catch(() => {});
  });
  await page.evaluate(() => window.dispatchEvent(new Event("offline")));
  await page.clock.fastForward(16_000);
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await pending;
  await page.getByLabel("名称", { exact: true }).fill("已保存的新名称");
  await page.getByRole("button", { name: "保存设置", exact: true }).click();
  await expect(page.getByRole("heading", { name: "已保存的新名称", exact: true })).toBeVisible();
  release();
  // Let a completed/aborted delayed response settle before checking the rendered baseline.
  await page.waitForTimeout(250);
  await expect(page.getByRole("heading", { name: "已保存的新名称", exact: true })).toBeVisible();
  await expect(page.getByLabel("名称", { exact: true })).toHaveValue("已保存的新名称");
});

test("离开页面后完成的删除不能带走另一数据仓的草稿", async ({ page }) => {
  const first = await create(page);
  const second = await (await page.request.post("/api/v1/bins", { data: { name: "第二数据仓", value: {} } })).json();
  let release!: () => void;
  let intercepted!: () => void;
  const pending = new Promise<void>(resolve => { intercepted = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route(`**/api/v1/bins/${first.meta.id}`, async route => {
    if (route.request().method() !== "DELETE") { await route.continue(); return; }
    intercepted(); await gate; await route.continue();
  });
  await page.getByRole("button", { name: "删除数据仓", exact: true }).click();
  await page.getByRole("button", { name: "确认删除", exact: true }).click();
  await pending;
  await page.evaluate(id => { location.hash = '#/bins/' + id; }, second.meta.id);
  await page.getByRole("dialog", { name: "放弃未保存的修改？", exact: true }).getByRole("button", { name: "放弃并离开", exact: true }).click();
  await expect(page.getByRole("heading", { name: "第二数据仓", exact: true })).toBeVisible();
  await page.getByRole("tab", { name: "设置", exact: true }).click();
  await page.getByLabel("名称", { exact: true }).fill("保留第二份草稿");
  const deleted = page.waitForResponse(response => response.url().endsWith(first.meta.id) && response.request().method() === "DELETE");
  release(); await deleted;
  await page.waitForTimeout(250);
  await expect(page).toHaveURL(new RegExp(second.meta.id));
  await expect(page.getByLabel("名称", { exact: true })).toHaveValue("保留第二份草稿");
  await expect(page.getByText("未保存", { exact: true })).toBeVisible();
});

test("历史版本支持查看、任意两版 Diff 和追加式恢复", async ({ page }) => {
  const first = await create(page);
  const path = `/api/v1/bins/${first.meta.id}`;
  const secondResponse = await page.request.put(path, { headers: { "If-Match": first.etag }, data: { value: { changed: "second", added: true } } });
  expect(secondResponse.status()).toBe(200);
  const second = await secondResponse.json();
  expect((await page.request.put(path, { headers: { "If-Match": second.etag }, data: { value: 0 } })).status()).toBe(200);
  await page.reload();
  await page.getByRole("tab", { name: "历史版本", exact: true }).click();
  await expect(page.getByText("共 3 个版本 · 当前 v3", { exact: true })).toBeVisible();
  const table = page.getByRole("table", { name: "已保存的版本" });
  await expect(table.getByRole("row")).toHaveCount(4);
  await expect(table).toContainText("B");
  await page.getByLabel("原始版本", { exact: true }).selectOption("1");
  await page.getByLabel("对比版本", { exact: true }).selectOption("2");
  await page.getByText("查看 v1 的 JSON 内容", { exact: true }).click();
  await expect(page.getByLabel("历史版本内容", { exact: true })).toContainText('"initial": true');
  await expect(page.locator(".monaco-diff-editor")).toBeVisible();
  await expect(page.locator(".monaco-diff-editor .view-lines")).toContainText(["initial", "changed"]);
  await expect(page.locator(".monaco-diff-editor .line-delete, .monaco-diff-editor .char-delete").first()).toBeVisible();
  await expect(page.locator(".monaco-diff-editor .line-insert, .monaco-diff-editor .char-insert").first()).toBeVisible();
  await page.getByLabel("原始版本", { exact: true }).selectOption("3");
  await expect(page.getByLabel("历史版本内容", { exact: true })).toHaveText("0");
  await page.getByLabel("原始版本", { exact: true }).selectOption("1");
  await page.getByLabel("对比版本", { exact: true }).selectOption("current");
  await page.getByRole("button", { name: "恢复 v1", exact: true }).click();
  await page.getByRole("dialog", { name: "恢复历史版本 v1？", exact: true }).getByRole("button", { name: "恢复版本", exact: true }).click();
  await expect(page.locator(".detail-notice[role=status]")).toContainText("生成新版本 v4");
  await expect(page.getByText("共 4 个版本 · 当前 v4", { exact: true })).toBeVisible();
  const restored = await (await page.request.get(path)).json();
  expect(restored.meta.currentVersion).toBe(4); expect(restored.value).toEqual(first.value);
  expect((await (await page.request.get(path + '/versions/1')).json()).value).toEqual(first.value);
  expect((await (await page.request.get(path + '/versions/2')).json()).value).toEqual(second.value);
  await page.reload();
  await page.getByRole("tab", { name: "历史版本", exact: true }).click();
  await expect(page.getByText("共 4 个版本 · 当前 v4", { exact: true })).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: "切换明暗主题" }).click();
  await expect(page.locator("html")).toHaveClass(/dark/);
  await expect(page.locator(".monaco-diff-editor")).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  expect((await page.request.delete(path)).status()).toBe(200);
});

test("恢复取消和并发冲突保留草稿，确认后恢复为新版本", async ({ page }) => {
  const first = await create(page);
  const path = `/api/v1/bins/${first.meta.id}`;
  await edit(page, '{"draft":true}');
  await page.getByRole("tab", { name: "历史版本", exact: true }).click();
  const restore = page.getByRole("button", { name: "恢复 v1", exact: true });
  await expect(restore).toBeEnabled();
  await restore.click();
  const cancelRestoreDialog = page.getByRole("dialog", { name: "恢复历史版本 v1？", exact: true });
  await expect(cancelRestoreDialog).toContainText("未保存");
  await cancelRestoreDialog.getByRole("button", { name: "取消", exact: true }).click();
  expect((await (await page.request.get(path + '/versions')).json()).total).toBe(1);
  const remote = await page.request.put(path, { headers: { "If-Match": first.etag }, data: { value: { remote: true } } });
  expect(remote.status()).toBe(200);
  await restore.click();
  await page.getByRole("dialog", { name: "恢复历史版本 v1？", exact: true }).getByRole("button", { name: "恢复版本", exact: true }).click();
  await expect(page.locator(".detail-error[role=alert]")).toContainText("其他请求修改");
  await expect(page.getByText("未保存", { exact: true })).toBeVisible();
  await page.getByRole("tab", { name: "编辑器", exact: true }).click();
  await expect(page.locator(".monaco-editor .view-lines")).toContainText("draft");
  expect((await (await page.request.get(path)).json()).value).toEqual({ remote: true });
  await page.getByRole("button", { name: "重新加载", exact: true }).click();
  await page.getByRole("dialog", { name: "重新加载数据仓？", exact: true }).getByRole("button", { name: "重新加载", exact: true }).click();
  await expect(page.getByText("未保存", { exact: true })).not.toBeVisible();
  await edit(page, '{"discard":true}');
  await page.getByRole("tab", { name: "历史版本", exact: true }).click();
  await restore.click();
  const restoreDialog = page.getByRole("dialog", { name: "恢复历史版本 v1？", exact: true });
  await expect(restoreDialog).toContainText("未保存");
  await restoreDialog.getByRole("button", { name: "恢复版本", exact: true }).click();
  await expect(page.locator(".detail-notice[role=status]")).toContainText("生成新版本 v3");
  await expect(page.getByText("未保存", { exact: true })).not.toBeVisible();
  await page.getByRole("tab", { name: "编辑器", exact: true }).click();
  await expect(page.locator(".monaco-editor .view-lines")).toContainText("initial");
  expect((await page.request.delete(path)).status()).toBe(200);
});

test("历史加载可重试，恢复网络失败、锁定和登录过期不丢弃草稿", async ({ page }) => {
  const first = await create(page);
  const path = `/api/v1/bins/${first.meta.id}`;
  await edit(page, '{"draft":true}');
  // Match the list endpoint by pathname, including pagination query parameters,
  // without intercepting version content or management endpoints.
  const historyListUrl = (url: URL) => url.pathname === `${path}/versions`;
  const abortedRequests: URL[] = [];
  await page.route(historyListUrl, route => {
    abortedRequests.push(new URL(route.request().url()));
    return route.abort("connectionfailed");
  });
  await page.getByRole("tab", { name: "历史版本", exact: true }).click();
  await expect(page.getByRole("tabpanel", { name: "历史版本" }).getByRole("alert")).toContainText("无法连接");
  expect(abortedRequests.length).toBeGreaterThan(0);
  expect(abortedRequests[0].searchParams.get("limit")).toBe("20");
  await page.unroute(historyListUrl);
  const [retried] = await Promise.all([
    page.waitForResponse(response => historyListUrl(new URL(response.url())) && response.ok()),
    page.getByRole("button", { name: "重试版本历史", exact: true }).click(),
  ]);
  expect(new URL(retried.url()).searchParams.get("limit")).toBe("20");
  const restore = page.getByRole("button", { name: "恢复 v1", exact: true });
  await expect(restore).toBeEnabled();
  const restoreUrl = `**${path}/versions/1/restore`;
  await page.route(restoreUrl, route => route.abort("connectionfailed"));
  await restore.click(); await page.getByRole("dialog", { name: "恢复历史版本 v1？", exact: true }).getByRole("button", { name: "恢复版本", exact: true }).click();
  await expect(page.locator(".detail-error[role=alert]")).toContainText("无法连接");
  await page.unroute(restoreUrl);
  await page.route(restoreUrl, route => route.fulfill({ status: 423, contentType: "application/json", body: '{"error":"bin_locked"}' }));
  await restore.click(); await page.getByRole("dialog", { name: "恢复历史版本 v1？", exact: true }).getByRole("button", { name: "恢复版本", exact: true }).click();
  await expect(page.locator(".detail-error[role=alert]")).toContainText("已锁定");
  await page.unroute(restoreUrl);
  await page.request.post("/api/v1/auth/logout");
  await restore.click(); await page.getByRole("dialog", { name: "恢复历史版本 v1？", exact: true }).getByRole("button", { name: "恢复版本", exact: true }).click();
  await expect(page.locator(".detail-error[role=alert]")).toContainText("登录已过期");
  await expect(page.getByText("未保存", { exact: true })).toBeVisible();
  await page.getByRole("tab", { name: "编辑器", exact: true }).click();
  await expect(page.locator(".monaco-editor .view-lines")).toContainText("draft");
});


test("表单编辑可以新增字段并与 JSON 编辑器双向同步", async ({ page }) => {
  const record = await create(page);
  await page.getByRole("tab", { name: "表单编辑", exact: true }).click();
  const panel = page.getByRole("tabpanel", { name: "表单编辑" });
  await expect(panel.getByLabel("字段 1 键", { exact: true })).toHaveValue("initial");
  await page.getByRole("button", { name: "添加字段", exact: true }).click();
  await panel.getByLabel("字段 2 键", { exact: true }).fill("hello");
  await panel.getByLabel("hello 文本值", { exact: true }).fill("666world");
  await page.getByRole("button", { name: "保存 JSON", exact: true }).click();
  await expect(page.locator(".detail-notice[role=status]")).toContainText("保存成功");

  const saved = await (await page.request.get(`/api/v1/bins/${record.meta.id}`)).json();
  expect(saved.value).toEqual({ initial: true, hello: "666world" });
  expect(saved.meta.currentVersion).toBe(2);
  const savedValue = panel.getByLabel("hello 文本值", { exact: true });
  await savedValue.fill("临时修改");
  await savedValue.fill("666world");
  await expect(page.getByText("未保存", { exact: true })).not.toBeVisible();

  await page.getByRole("tab", { name: "编辑器", exact: true }).click();
  await expect(page.locator(".monaco-editor .view-lines")).toContainText("hello");
  await edit(page, '{"fromCode":"同步"}');
  await page.getByRole("tab", { name: "表单编辑", exact: true }).click();
  await expect(panel.getByLabel(/字段 \d+ 键/)).toHaveCount(1);
  await expect(panel.getByLabel("字段 1 键", { exact: true })).toHaveValue("fromCode");
  await expect(panel.getByLabel("fromCode 文本值", { exact: true })).toHaveValue("同步");
});

test("表单编辑无效状态下 Ctrl+S 不保存旧草稿（F22）", async ({ page }) => {
  const record = await create(page);
  await page.getByRole("tab", { name: "表单编辑", exact: true }).click();
  const panel = page.getByRole("tabpanel", { name: "表单编辑" });
  // 先提交一个有效修改（进入草稿），再制造重复键的无效表单输入。
  await panel.getByLabel("字段 1 键", { exact: true }).fill("renamed");
  await panel.getByRole("button", { name: "添加字段", exact: true }).click();
  await panel.getByLabel("字段 2 键", { exact: true }).fill("renamed");
  await expect(page.getByRole("button", { name: "保存 JSON", exact: true })).toBeDisabled();
  // 快捷键与函数入口必须消费同一规则：服务器状态是硬校验（成功时才
  // 会出现 notice 元素，被拦截时它根本不存在，故不做反向文本断言）。
  await page.keyboard.press("ControlOrMeta+s");
  const saved = await (await page.request.get(`/api/v1/bins/${record.meta.id}`)).json();
  expect(saved.value).toEqual({ initial: true });
  expect(saved.meta.currentVersion).toBe(1);
  // 修正重复键后恢复正常保存路径。
  await panel.getByLabel("字段 2 键", { exact: true }).fill("unique");
  await panel.getByLabel("unique 文本值", { exact: true }).fill("ok");
  await page.getByRole("button", { name: "保存 JSON", exact: true }).click();
  await expect(page.locator(".detail-notice[role=status]")).toContainText("保存成功");
  const after = await (await page.request.get(`/api/v1/bins/${record.meta.id}`)).json();
  expect(after.value).toEqual({ renamed: true, unique: "ok" });
});

test("代码编辑器草稿在访问过表单后仍参与离页和 beforeunload 保护", async ({ page }) => {
  await create(page);
  await page.getByRole("tab", { name: "表单编辑", exact: true }).click();
  await page.getByRole("tab", { name: "编辑器", exact: true }).click();
  await edit(page, '{"codeDraft":"保留"}');
  await expect(page.getByText("未保存", { exact: true })).toBeVisible();
  expect(await page.evaluate(() => {
    const event = new Event("beforeunload", { cancelable: true });
    return { dispatched: window.dispatchEvent(event), prevented: event.defaultPrevented };
  })).toEqual({ dispatched: false, prevented: true });
  await page.getByRole("button", { name: "返回数据仓", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "放弃未保存的修改？", exact: true })).toBeVisible();
});

test("表单编辑支持类型选择、删除字段和批量添加，并拒绝重复键", async ({ page }) => {
  const record = await create(page);
  const panel = page.getByRole("tabpanel", { name: "表单编辑" });
  await page.getByRole("tab", { name: "表单编辑", exact: true }).click();

  await page.getByRole("button", { name: "添加字段", exact: true }).click();
  await panel.getByLabel("字段 2 键", { exact: true }).fill("count");
  await panel.getByLabel("count 类型", { exact: true }).selectOption("number");
  await panel.getByLabel("count 数字值", { exact: true }).fill("28");

  await page.getByRole("button", { name: "添加字段", exact: true }).click();
  await panel.getByLabel("字段 3 键", { exact: true }).fill("enabled");
  await panel.getByLabel("enabled 类型", { exact: true }).selectOption("boolean");
  await panel.getByLabel("enabled 布尔值", { exact: true }).selectOption("false");

  await page.getByRole("button", { name: "添加字段", exact: true }).click();
  await panel.getByLabel("字段 4 键", { exact: true }).fill("remark");
  await panel.getByLabel("remark 类型", { exact: true }).selectOption("null");

  await page.getByRole("button", { name: "批量添加", exact: true }).click();
  await panel.getByLabel("批量数据").fill("name=张三\n地方\tdf");
  await panel.getByRole("button", { name: "添加到表单", exact: true }).click();
  await expect(panel.getByLabel(/字段 \d+ 键/)).toHaveCount(6);

  await page.getByRole("button", { name: "批量添加", exact: true }).click();
  await panel.getByLabel("批量数据").fill("initial=重复");
  await panel.getByRole("button", { name: "添加到表单", exact: true }).click();
  await expect(panel.getByRole("alert")).toContainText("重复");

  await panel.getByRole("button", { name: "删除 remark", exact: true }).click();
  await page.getByRole("button", { name: "保存 JSON", exact: true }).click();
  await expect(page.locator(".detail-notice[role=status]")).toContainText("保存成功");
  const saved = await (await page.request.get(`/api/v1/bins/${record.meta.id}`)).json();
  expect(saved.value).toEqual({ initial: true, count: 28, enabled: false, name: "张三", 地方: "df" });
});

test("表单数组支持混合类型和递归对象数组", async ({ page }) => {
  const response = await page.request.post("/api/v1/bins", { data: { name: "递归表单", value: { prices: [] } } });
  expect(response.status()).toBe(201);
  const record = await response.json();
  await page.goto(`/#/bins/${record.meta.id}`);
  await page.getByRole("tab", { name: "表单编辑", exact: true }).click();
  const panel = page.getByRole("tabpanel", { name: "表单编辑" });
  await panel.getByRole("button", { name: "展开 prices" }).click();

  for (const type of ["number", "string", "boolean", "null", "object", "array"] as const) {
    await panel.getByRole("button", { name: "添加 prices 数组项" }).click();
    await panel.getByLabel(/prices 数组第 \d+ 项 类型/).last().selectOption(type);
  }
  await panel.getByLabel("prices 数组第 1 项 数字值").fill("19.9");
  await panel.getByLabel("prices 数组第 2 项 文本值").fill("会员价");
  await panel.getByLabel("prices 数组第 3 项 布尔值").selectOption("false");
  await panel.getByRole("button", { name: "展开 prices 数组第 5 项" }).click();
  await panel.getByRole("button", { name: "添加 prices 数组第 5 项 对象字段" }).click();
  await panel.getByLabel("prices 数组第 5 项 字段 1 键").fill("currency");
  await panel.getByLabel("prices 数组第 5 项 currency 文本值").fill("CNY");
  await panel.getByRole("button", { name: "展开 prices 数组第 6 项" }).click();
  await panel.getByRole("button", { name: "添加 prices 数组第 6 项 数组项" }).click();
  await panel.getByLabel("prices 数组第 6 项 数组第 1 项 类型").selectOption("number");
  await panel.getByLabel("prices 数组第 6 项 数组第 1 项 数字值").fill("1");

  await page.getByRole("button", { name: "保存 JSON", exact: true }).click();
  await expect(page.locator(".detail-notice[role=status]")).toContainText("保存成功");
  const saved = await (await page.request.get(`/api/v1/bins/${record.meta.id}`)).json();
  expect(saved.value).toEqual({ prices: [19.9, "会员价", false, null, { currency: "CNY" }, [1]] });
});

test("表单数组排序删除并与 JSON 编辑器双向同步", async ({ page }) => {
  const response = await page.request.post("/api/v1/bins", { data: { name: "数组同步", value: { items: ["a", "b", "c"] } } });
  const record = await response.json();
  await page.goto(`/#/bins/${record.meta.id}`);
  await page.getByRole("tab", { name: "表单编辑", exact: true }).click();
  const panel = page.getByRole("tabpanel", { name: "表单编辑" });
  await panel.getByRole("button", { name: "展开 items" }).click();
  await panel.getByRole("button", { name: "上移 items 数组第 3 项" }).click();
  await panel.getByRole("button", { name: "上移 items 数组第 2 项" }).click();
  await panel.getByRole("button", { name: "删除 items 数组第 2 项" }).click();
  await page.getByRole("tab", { name: "编辑器", exact: true }).click();
  await expect(page.locator(".monaco-editor .view-lines")).toContainText('"c"');
  await expect(page.locator(".monaco-editor .view-lines")).toContainText('"b"');
  await edit(page, '{"nested":{"values":[1,true]}}');
  await page.getByRole("tab", { name: "表单编辑", exact: true }).click();
  await panel.getByRole("button", { name: "展开 nested" }).click();
  await panel.getByRole("button", { name: "展开 nested values" }).click();
  await expect(panel.getByLabel("nested values 数组第 1 项 数字值")).toHaveValue("1");
});

test("表单编辑只处理根对象，数据锁定后保持只读", async ({ page }) => {
  const record = await create(page);
  await edit(page, '["a","b"]');
  await page.getByRole("tab", { name: "表单编辑", exact: true }).click();
  const panel = page.getByRole("tabpanel", { name: "表单编辑" });
  await expect(panel).toContainText("仅支持根对象");
  await panel.getByRole("button", { name: "返回编辑器", exact: true }).click();

  await edit(page, '{"lockedField":"value"}');
  await page.getByRole("button", { name: "保存 JSON", exact: true }).click();
  await expect(page.locator(".detail-notice[role=status]")).toContainText("保存成功");
  await page.getByRole("tab", { name: "设置", exact: true }).click();
  await page.getByRole("button", { name: "锁定数据仓", exact: true }).click();
  await expect(page.locator(".detail-notice[role=status]")).toContainText("数据仓已锁定");

  await page.getByRole("tab", { name: "表单编辑", exact: true }).click();
  await expect(panel.getByRole("status")).toContainText("只读：数据仓已锁定");
  const lockedKey = panel.getByLabel("字段 1 键", { exact: true });
  const lockedValue = panel.getByLabel("lockedField 文本值", { exact: true });
  await expect(lockedKey).toHaveAttribute("readonly", "");
  await expect(lockedValue).toHaveAttribute("readonly", "");
  await lockedKey.focus();
  await expect(lockedKey).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(lockedValue).toBeFocused();
  await expect(panel.getByRole("button", { name: "添加字段", exact: true })).toBeDisabled();
  await expect(panel.getByRole("button", { name: "删除 lockedField", exact: true })).toBeDisabled();
  expect((await page.request.get(`/api/v1/bins/${record.meta.id}`)).status()).toBe(200);
});

test("非法表单草稿参与页面 dirty 和 Tab 放弃保护", async ({ page }) => {
  await create(page);
  await page.getByRole("tab", { name: "表单编辑", exact: true }).click();
  const panel = page.getByRole("tabpanel", { name: "表单编辑" });
  await panel.getByRole("button", { name: "添加字段", exact: true }).click();
  const duplicate = panel.getByLabel("字段 2 键", { exact: true });
  await duplicate.fill("initial");
  await expect(duplicate).toHaveAttribute("aria-invalid", "true");
  await expect(page.getByText("未保存", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "保存 JSON", exact: true })).toBeDisabled();

  await page.getByRole("tab", { name: "编辑器", exact: true }).click();
  const tabDialog = page.getByRole("dialog", { name: "放弃无效的表单修改？", exact: true });
  await tabDialog.getByRole("button", { name: "继续修正", exact: true }).click();
  await expect(page.getByRole("tab", { name: "表单编辑", exact: true })).toHaveAttribute("aria-selected", "true");
  await expect(duplicate).toHaveValue("initial");
  await expect(duplicate).toBeFocused();

  await page.getByRole("button", { name: "重新加载", exact: true }).click();
  await page.getByRole("dialog", { name: "重新加载数据仓？", exact: true }).getByRole("button", { name: "继续编辑", exact: true }).click();
  await expect(duplicate).toHaveValue("initial");
  await page.getByRole("button", { name: "返回数据仓", exact: true }).click();
  await page.getByRole("dialog", { name: "放弃未保存的修改？", exact: true }).getByRole("button", { name: "继续编辑", exact: true }).click();
  await expect(duplicate).toHaveValue("initial");
  await page.getByRole("button", { name: "退出登录", exact: true }).click();
  await page.getByRole("dialog", { name: "退出登录？", exact: true }).getByRole("button", { name: "继续编辑", exact: true }).click();
  await expect(duplicate).toHaveValue("initial");

  await page.getByRole("tab", { name: "编辑器", exact: true }).click();
  await page.getByRole("dialog", { name: "放弃无效的表单修改？", exact: true }).getByRole("button", { name: "放弃并切换", exact: true }).click();
  await expect(page.getByRole("tab", { name: "编辑器", exact: true })).toHaveAttribute("aria-selected", "true");
  await page.getByRole("tab", { name: "表单编辑", exact: true }).click();
  await expect(panel.getByLabel("字段 2 键", { exact: true })).toHaveValue("");
});

test("表单新增删除管理焦点且错误与字段关联", async ({ page }) => {
  const response = await page.request.post("/api/v1/bins", { data: { name: "焦点表单", value: { first: "a", second: "b", list: ["x"] } } });
  const record = await response.json();
  await page.goto(`/#/bins/${record.meta.id}`);
  await page.getByRole("tab", { name: "表单编辑", exact: true }).click();
  const panel = page.getByRole("tabpanel", { name: "表单编辑" });

  await panel.getByRole("button", { name: "添加字段", exact: true }).click();
  const added = panel.getByLabel("字段 4 键", { exact: true });
  await expect(added).toBeFocused();
  await added.fill("first");
  await expect(added).toHaveAttribute("aria-invalid", "true");
  const keyErrorId = await added.getAttribute("aria-errormessage");
  expect(keyErrorId).toBeTruthy();
  await expect(page.locator(`#${keyErrorId}`)).toBeVisible();
  await added.fill("third");
  await expect(added).not.toHaveAttribute("aria-invalid", "true");

  await panel.getByRole("button", { name: "删除 second", exact: true }).click();
  await expect(panel.getByLabel("字段 2 键", { exact: true })).toBeFocused();
  await panel.getByRole("button", { name: "删除 third", exact: true }).click();
  await expect(panel.getByLabel("字段 2 键", { exact: true })).toBeFocused();

  await panel.getByRole("button", { name: "展开 list", exact: true }).click();
  await panel.getByRole("button", { name: "添加 list 数组项", exact: true }).click();
  await expect(panel.getByLabel("list 数组第 2 项 类型", { exact: true })).toBeFocused();
  await panel.getByRole("button", { name: "删除 list 数组第 2 项", exact: true }).click();
  await expect(panel.getByLabel("list 数组第 1 项 类型", { exact: true })).toBeFocused();
  await panel.getByRole("button", { name: "删除 list 数组第 1 项", exact: true }).click();
  await expect(panel.getByRole("button", { name: "添加 list 数组项", exact: true })).toBeFocused();

  await panel.getByRole("button", { name: "删除 list", exact: true }).click();
  await expect(panel.getByLabel("字段 1 键", { exact: true })).toBeFocused();
  await panel.getByRole("button", { name: "删除 first", exact: true }).click();
  await expect(panel.getByRole("button", { name: "添加字段", exact: true })).toBeFocused();
  await panel.getByRole("button", { name: "添加字段", exact: true }).click();
  await panel.getByLabel("字段 1 键", { exact: true }).fill("first");

  await panel.getByLabel("first 类型", { exact: true }).selectOption("number");
  const number = panel.getByLabel("first 数字值", { exact: true });
  await number.fill("01");
  await expect(number).toHaveAttribute("aria-invalid", "true");
  const numberErrorId = await number.getAttribute("aria-errormessage");
  expect(numberErrorId).toBeTruthy();
  await expect(page.locator(`#${numberErrorId}`)).toContainText("JSON 数字");
  await number.fill("1");
  await expect(number).not.toHaveAttribute("aria-invalid", "true");
});

test("批量添加保留原始文本、失败不部分提交并恢复焦点", async ({ page }) => {
  await create(page);
  await page.getByRole("tab", { name: "表单编辑", exact: true }).click();
  const panel = page.getByRole("tabpanel", { name: "表单编辑" });
  const batch = panel.getByRole("button", { name: "批量添加", exact: true });
  await batch.click();
  const textarea = panel.getByLabel("批量数据", { exact: true });
  await expect(textarea).toBeFocused();
  await textarea.fill("will-not-apply=ok\ninitial=duplicate");
  await panel.getByRole("button", { name: "添加到表单", exact: true }).click();
  await expect(panel.getByRole("alert")).toContainText("重复");
  await expect(panel.getByLabel(/字段 \d+ 键/)).toHaveCount(1);
  await expect(textarea).toBeFocused();
  await textarea.fill("space=  保留两端空格  \nequals=a=b\n padded key =value\n地方\tdf");
  await expect(panel.getByRole("table", { name: "批量添加原始键值预览", exact: true })).toContainText(" padded key ");
  await expect(panel.getByRole("table", { name: "批量添加原始键值预览", exact: true })).toContainText("  保留两端空格  ");
  await panel.getByRole("button", { name: "添加到表单", exact: true }).click();
  await expect(batch).toBeFocused();
  await expect(panel.getByLabel(/字段 \d+ 键/)).toHaveCount(5);

  await batch.click();
  await expect(textarea).toBeFocused();
  await panel.getByRole("button", { name: "取消", exact: true }).click();
  await expect(batch).toBeFocused();
  await page.getByRole("button", { name: "保存 JSON", exact: true }).click();
  await expect(page.locator(".detail-notice[role=status]")).toContainText("保存成功");
  const recordId = page.url().split("/").at(-1)!;
  const saved = await (await page.request.get(`/api/v1/bins/${recordId}`)).json();
  expect(saved.value).toEqual({ initial: true, space: "  保留两端空格  ", equals: "a=b", " padded key ": "value", 地方: "df" });
});

test("表单保留特殊键并阻止独立回车字符串的有损编辑", async ({ page }) => {
  const carriageValue = `a${String.fromCharCode(13)}b${String.fromCharCode(13)}c`;
  const value = Object.fromEntries([
    ["__proto__", "safe"], ["constructor", 1], ["prototype", false], ["", "empty"], ["carriage", carriageValue],
  ]);
  const response = await page.request.post("/api/v1/bins", { data: { name: "无损表单", value } });
  const record = await response.json();
  await page.goto(`/#/bins/${record.meta.id}`);
  await page.getByRole("tab", { name: "表单编辑", exact: true }).click();
  const panel = page.getByRole("tabpanel", { name: "表单编辑" });
  await expect(panel.getByLabel("字段 1 键", { exact: true })).toHaveValue("__proto__");
  await expect(panel.getByLabel("字段 4 键", { exact: true })).toHaveValue("");
  const carriage = panel.getByLabel("carriage 文本值", { exact: true });
  await expect(carriage).toHaveAttribute("tabindex", "0");
  await expect(panel).toContainText("包含回车符");
  await page.getByRole("tab", { name: "编辑器", exact: true }).click();
  await page.getByRole("tab", { name: "表单编辑", exact: true }).click();
  expect(await carriage.evaluate(element => element.textContent)).toBe(carriageValue);
  const saved = await (await page.request.get(`/api/v1/bins/${record.meta.id}`)).json();
  expect(saved.value).toEqual(value);
});

test("表单阻止仅含 CRLF 的字符串被浏览器有损编辑", async ({ page }) => {
  const crlfValue = `first${String.fromCharCode(13, 10)}second`;
  const response = await page.request.post("/api/v1/bins", {
    data: { name: "CRLF 无损表单", value: { crlf: crlfValue } },
  });
  const record = await response.json();
  await page.goto(`/#/bins/${record.meta.id}`);
  await page.getByRole("tab", { name: "表单编辑", exact: true }).click();
  const panel = page.getByRole("tabpanel", { name: "表单编辑" });
  const crlf = panel.getByLabel("crlf 文本值", { exact: true });

  await crlf.press("End");
  await crlf.pressSequentially("!");

  await expect(crlf).toHaveAttribute("tabindex", "0");
  await expect(panel).toContainText("请使用代码编辑器修改");
  expect(await crlf.evaluate(element => element.textContent)).toBe(crlfValue);
  const saved = await (await page.request.get(`/api/v1/bins/${record.meta.id}`)).json();
  expect(saved.value).toEqual({ crlf: crlfValue });
});

test("表单拒绝会改变值的超安全数字和负零", async ({ page }) => {
  await create(page);
  await page.getByRole("tab", { name: "表单编辑", exact: true }).click();
  const panel = page.getByRole("tabpanel", { name: "表单编辑" });
  await panel.getByLabel("initial 类型", { exact: true }).selectOption("number");
  const number = panel.getByLabel("initial 数字值", { exact: true });
  for (const raw of ["9007199254740993.0", "9007199254740993e0", "1.0000000000000001", "-0", "-0.0"]) {
    await number.fill(raw);
    await expect(number).toHaveAttribute("aria-invalid", "true");
    await expect(page.getByRole("button", { name: "保存 JSON", exact: true })).toBeDisabled();
  }
});

test("表单保存忙碌态不冒充数据锁", async ({ page }) => {
  const record = await create(page);
  await page.getByRole("tab", { name: "表单编辑", exact: true }).click();
  const panel = page.getByRole("tabpanel", { name: "表单编辑" });
  await panel.getByLabel("initial 类型", { exact: true }).selectOption("string");
  await panel.getByLabel("initial 文本值", { exact: true }).fill("saving");
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route(`**/api/v1/bins/${record.meta.id}`, async route => {
    if (route.request().method() !== "PUT") return route.continue();
    await gate;
    return route.continue();
  });
  await page.getByRole("button", { name: "保存 JSON", exact: true }).click();
  await expect(page.getByRole("button", { name: "正在保存…", exact: true })).toBeVisible();
  await expect(panel).not.toContainText("只读：数据仓已锁定");
  release();
  await expect(page.locator(".detail-notice[role=status]")).toContainText("保存成功");
});

test("表单八层边界保留完整值并引导使用代码编辑器", async ({ page }) => {
  let nested: unknown = "leaf";
  for (let depth = 10; depth >= 1; depth--) nested = { [`level${depth}`]: nested };
  const response = await page.request.post("/api/v1/bins", { data: { name: "深层表单", value: nested } });
  const record = await response.json();
  await page.goto(`/#/bins/${record.meta.id}`);
  await page.getByRole("tab", { name: "表单编辑", exact: true }).click();
  const panel = page.getByRole("tabpanel", { name: "表单编辑" });
  for (let depth = 1; depth <= 9; depth++) {
    await panel.getByRole("button", { name: new RegExp(`展开 .*level${depth}$`) }).click();
  }
  await expect(panel).toContainText("请使用 JSON 编辑器处理更深层级");
  expect((await (await page.request.get(`/api/v1/bins/${record.meta.id}`)).json()).value).toEqual(nested);
});

test("自动刷新不会覆盖合法或非法表单草稿", async ({ page, context }) => {
  const record = await create(page);
  const path = `/api/v1/bins/${record.meta.id}`;
  await page.getByRole("tab", { name: "表单编辑", exact: true }).click();
  const panel = page.getByRole("tabpanel", { name: "表单编辑" });
  await panel.getByLabel("initial 类型", { exact: true }).selectOption("string");
  await panel.getByLabel("initial 文本值", { exact: true }).fill("合法草稿");
  const saved = await (await page.request.get(path)).json();
  await page.request.put(path, { headers: { "If-Match": saved.etag }, data: { value: { server: "refresh" } } });
  await expect(panel.getByLabel("initial 文本值", { exact: true }).first()).toHaveValue("合法草稿");
  await panel.getByRole("button", { name: "添加字段", exact: true }).click();
  await panel.getByLabel("字段 2 键", { exact: true }).fill("initial");
  await context.setOffline(true);
  await page.waitForTimeout(15_100);
  const refreshed = page.waitForResponse(response => response.url().endsWith(path) && response.request().method() === "GET");
  await context.setOffline(false);
  await refreshed;
  await expect(panel.getByLabel("initial 文本值", { exact: true }).first()).toHaveValue("合法草稿");
  await expect(panel.getByLabel("字段 2 键", { exact: true })).toHaveValue("initial");
});

test("表单在 720px 和真实 200% 缩放下操作控件不被裁切", async ({ page }) => {
  const response = await page.request.post("/api/v1/bins", { data: { name: "窄屏表单", value: { longField: { nested: ["a", "b", "c"] } } } });
  const record = await response.json();
  await page.setViewportSize({ width: 720, height: 900 });
  await page.goto(`/#/bins/${record.meta.id}`);
  await page.getByRole("tab", { name: "表单编辑", exact: true }).click();
  const panel = page.getByRole("tabpanel", { name: "表单编辑" });
  await panel.getByRole("button", { name: "展开 longField", exact: true }).click();
  await panel.getByRole("button", { name: "展开 longField nested", exact: true }).click();
  await page.evaluate(() => { document.documentElement.style.zoom = "2"; });
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  const clipped = await panel.locator("button").evaluateAll((buttons, root) => {
    const panelRect = (root as HTMLElement).getBoundingClientRect();
    return buttons.filter(button => {
      const rect = button.getBoundingClientRect();
      return rect.left < panelRect.left - 1 || rect.right > panelRect.right + 1;
    }).map(button => button.getAttribute("aria-label") || button.textContent);
  }, await panel.elementHandle());
  expect(clipped).toEqual([]);
  expect(await page.evaluate(() => {
    const panel = document.querySelector<HTMLElement>('[role="tabpanel"][aria-label="表单编辑"]')!;
    return panel.scrollWidth <= panel.clientWidth;
  })).toBe(true);
});

test('取消浏览器返回时恢复原历史位置且不跳过列表页', async ({ page }) => {
  const record = await create(page);
  await page.goto('/#/bins');
  await page.getByRole('button', { name: `打开数据仓 ${record.meta.name}` }).filter({ hasText: record.meta.id }).click();
  await page.getByRole('tab', { name: '设置', exact: true }).click();
  await page.getByLabel('名称', { exact: true }).fill('修改草稿');

  await page.goBack();
  const dialog = page.getByRole('dialog', { name: '放弃未保存的修改？', exact: true });
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: '继续编辑', exact: true }).click();
  await expect(page).toHaveURL(new RegExp(record.meta.id));

  await page.goBack();
  await dialog.getByRole('button', { name: '放弃并离开', exact: true }).click();
  await expect(page).toHaveURL(/#\/bins$/);
});

test('详情页标签支持 WAI-ARIA 键盘切换和无障碍关联', async ({ page }) => {
  const record = await create(page);
  await page.goto(`/#/bins/${record.meta.id}`);
  const tabList = page.getByRole('tablist', { name: '数据仓详情' });
  const formTab = tabList.getByRole('tab', { name: '表单编辑', exact: true });
  const editorTab = tabList.getByRole('tab', { name: '编辑器', exact: true });

  await formTab.focus();
  await expect(formTab).toHaveAttribute('aria-selected', 'true');
  await expect(formTab).toHaveAttribute('tabindex', '0');
  await expect(editorTab).toHaveAttribute('tabindex', '-1');

  await page.keyboard.press('ArrowRight');
  await expect(editorTab).toHaveAttribute('aria-selected', 'true');
  await expect(editorTab).toBeFocused();

  await page.keyboard.press('End');
  const settingsTab = tabList.getByRole('tab', { name: '设置', exact: true });
  await expect(settingsTab).toHaveAttribute('aria-selected', 'true');
  await expect(settingsTab).toBeFocused();

  await page.keyboard.press('Home');
  await expect(formTab).toHaveAttribute('aria-selected', 'true');
  await expect(formTab).toBeFocused();
});
