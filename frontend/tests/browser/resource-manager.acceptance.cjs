// 用独立 Chromium 上下文验收真实页面；仅拦截本机 API，不读写用户数据。
const assert = require('node:assert/strict');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');

async function main() {
  const origin = 'http://localhost:3148';
  const api = 'http://localhost:18148';
  const browser = await chromium.launch(process.env.CHROMIUM_EXECUTABLE ? { executablePath: process.env.CHROMIUM_EXECUTABLE } : {});
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 960 }, acceptDownloads: true });
    const page = await context.newPage();
    const dir = path => ({ path, name: path.split('/').at(-1), kind: 'directory' });
    const file = path => ({ ...dir(path), kind: 'file', size_bytes: 16, updated_at: '2025-01-01T00:00:00Z',
      source: 'resource_upload', content_type: 'application/octet-stream', revision: 'fixture-revision' });
    const source = '原 资料';
    const folder = '归档/二级';
    const files = ['item10.txt', 'item2.TXT', 'item.pdf'].map(name => file(`${source}/${name}`));
    const writes = [];
    await page.route(`${api}/**`, async route => {
      const request = route.request(), url = new URL(request.url());
      const headers = { 'access-control-allow-origin': origin, 'access-control-allow-credentials': 'true',
        'access-control-allow-headers': 'Content-Type,X-RAG-Request,X-CSRF-Token,X-Request-ID',
        'access-control-allow-methods': 'GET,POST,OPTIONS' };
      const json = (body, status = 200) => route.fulfill({ json: body, headers, status });
      if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
      if (url.pathname === '/auth/me') return json({ user: { id: 'resource-ui-fixture', name: '验收账号', email: 'fixture@example.invalid' }, csrf_token: 'fixture' });
      if (url.pathname === '/storage/allowances') return json({ used_bytes: 48, limit_bytes: 1024 });
      if (url.pathname === '/resources/browse') {
        const path = url.searchParams.get('path') || '', q = url.searchParams.get('q');
        const cursor = url.searchParams.get('cursor');
        const crumbs = [{ name: '我的资源', path: '' }, ...path.split('/').filter(Boolean).map((name, i) => ({ name, path: path.split('/').slice(0, i + 1).join('/') }))];
        if (q) return json({ items: files, breadcrumbs: crumbs, total: files.length, has_more: false });
        if (path === source && !cursor) return json({ mode: 'oss', items: [files[0]], has_more: true, next_cursor: 'fixture-page-2', breadcrumbs: crumbs });
        const items = path === source ? [files[1], dir(`${source}/子目录`), files[2]] : path === '归档' ? [dir(folder)] : path ? [] : [dir(source), dir('归档')];
        return json({ mode: 'oss', items, has_more: false, breadcrumbs: crumbs });
      }
      if (url.pathname === '/resources/operations/copy' || url.pathname === '/resources/operations/move') {
        const payload = request.postDataJSON(); writes.push(payload);
        if (writes.length === 1) return json({ detail: { conflicts: [{ path: `${folder}/item10.txt`, kind: 'file', revision: 'fixture-target', replaceable: true }] } }, 409);
        return json({ targets: payload.paths.map(path => `${payload.destination}/${path.split('/').at(-1)}`) });
      }
      if (url.pathname === '/resources/by-path/archive') {
        writes.push(request.postDataJSON());
        // 空 ZIP 的合法 EOCD；归档内容与计量由后端测试另行验证。
        return route.fulfill({ headers: { ...headers, 'content-type': 'application/zip', 'content-disposition': 'attachment; filename="fixture.zip"' }, body: Buffer.from('504b0506000000000000000000000000000000000000', 'hex') });
      }
      return json({});
    });
    const option = name => page.getByRole('option', { name, exact: true });
    const button = name => page.getByRole('button', { name, exact: true });
    const search = page.getByRole('searchbox', { name: '搜索资源' });
    const settled = () => page.locator('[aria-label="资源内容"][aria-busy="false"]').waitFor();
    await page.goto(`${origin}/resources?path=${encodeURIComponent(source)}&keep=1#top`);
    await option('子目录').waitFor();
    await settled();
    assert.deepEqual(await page.getByRole('option').evaluateAll(rows => rows.map(row => row.getAttribute('aria-label'))), ['子目录', 'item.pdf', 'item2.TXT', 'item10.txt']);
    await Promise.all([
      page.waitForResponse(response => response.url().includes('q=item')),
      search.fill('item'),
    ]);
    await page.locator('.resource-browser-summary').getByText(/搜索结果/).waitFor();
    await settled();
    await option('item10.txt').click({ button: 'right' });
    await page.getByRole('menuitem', { name: '打开所在文件夹' }).click();
    await option('子目录').waitFor();
    assert.equal(new URL(page.url()).searchParams.get('keep'), '1');
    assert.equal(new URL(page.url()).hash, '#top');
    await page.goBack();
    await page.waitForFunction(() => new URLSearchParams(location.search).get('q') === 'item');
    await settled();
    assert.equal(await search.inputValue(), 'item');
    await option('item10.txt').click();
    await button('继续多选').click();
    await option('item2.TXT').click();
    await option('item.pdf').click();
    await button('移动到…').click();
    const dialog = page.getByRole('dialog', { name: '移动到' });
    await dialog.getByRole('button', { name: '返回上级文件夹' }).click();
    await dialog.getByRole('button', { name: '归档', exact: true }).click();
    await dialog.getByRole('button', { name: '二级', exact: true }).click();
    await dialog.getByRole('button', { name: '移动到这里' }).click();
    await button('保留两份').click();
    await page.getByText('已移动 3 项', { exact: true }).waitFor();
    assert.equal(writes[1].destination, folder);
    assert.equal(writes[1].paths.length, 3);
    assert.equal(writes[1].expected[`${folder}/item10.txt`], 'fixture-target');
    assert.notEqual(writes[0].request_id, writes[1].request_id);
    await button('前往目标目录').click();
    await page.waitForFunction(path => new URLSearchParams(location.search).get('path') === path, folder);
    await page.goBack();
    await option('item10.txt').click();
    await option('item2.TXT').click({ modifiers: ['Control'] });
    const downloaded = page.waitForEvent('download');
    await button('下载').click();
    assert.match((await downloaded).suggestedFilename(), /\.zip$/);
    assert.deepEqual(new Set(writes[2].paths), new Set([files[0].path, files[1].path]));
    await page.setViewportSize({ width: 390, height: 844 });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), '手机宽度不得出现横向溢出');
    await button('复制到…').click();
    const copy = page.getByRole('dialog', { name: '复制到' });
    await copy.getByRole('button', { name: '复制到这里' }).waitFor();
    await page.keyboard.press('Escape');
    await copy.waitFor({ state: 'hidden' });
    await button('复制到…').click();
    await copy.getByRole('button', { name: '复制到这里' }).click();
    await page.getByText('已复制 2 项', { exact: true }).waitFor();
    assert.equal(writes[3].destination, source);
    assert.equal(writes[3].paths.length, 2);
    console.log('PASS 跨页排序、直达目录、搜索返回、多选移动冲突及复制、ZIP 下载与手机布局');
  } finally { await browser.close(); }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
