// 历史文件名保留：平台安装与安装导航已随平台目录下线；本脚本改为工作区路径详情 / UUID 详情导航验收。
// 运行（对已登录的隔离账号 session）：
//   npx --yes --package @playwright/cli playwright-cli -s=<session> run-code --filename frontend/tests/browser/skill-install-navigation.acceptance.js
// API 默认 http://localhost:8169，可用 RAG_ACCEPTANCE_API 覆盖；只清理本轮唯一命名的夹具。
async (page) => {
  const assert = (ok, message) => { if (!ok) throw new Error(message); };
  const web = new URL(page.url()).origin;
  assert(/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(web), '只允许本地隔离预览');
  const api = globalThis.process?.env?.RAG_ACCEPTANCE_API ?? 'http://localhost:8169';
  const session = await (await page.request.get(`${api}/auth/me`)).json();
  assert(session.user?.email, '需要已登录的本地验收账号');
  const headers = { 'X-RAG-Request': '1', 'X-CSRF-Token': session.csrf_token };
  const stamp = Date.now();
  const name = `导航验收-${stamp}`;
  const body = `---\nname: ${name}\ndescription: 仅本轮导航验收\n---\n\n# 导航验收\n\n只验证路径详情与 UUID 详情。\n`;
  let directory = '';
  const cleanup = async () => {
    if (!directory) return;
    const preview = await page.request.post(`${api}/resources/operations/delete-preview`, { headers, data: { paths: [directory] } });
    if (!preview.ok()) return;
    const { confirmation } = await preview.json();
    await page.request.post(`${api}/resources/operations/delete`, { headers, data: { paths: [directory], confirmation, request_id: crypto.randomUUID() } });
  };
  const button = label => page.getByRole('button', { name: label, exact: true });
  const link = label => page.getByRole('link', { name: label, exact: true });
  const results = [];
  try {
    const created = await page.request.post(`${api}/agent/skills/import`, {
      headers, multipart: { file: { name: 'SKILL.md', mimeType: 'text/markdown', buffer: Buffer.from(body) } },
    });
    assert(created.ok(), `导入夹具失败：${created.status()}`);
    directory = (await created.json()).directory;
    const manifestPath = `${directory}/SKILL.md`;
    const resolved = await page.request.get(`${api}/agent/skills/by-path?path=${encodeURIComponent(manifestPath)}`, { headers });
    assert(resolved.ok(), 'by-path 应能解析真实清单');
    const uuid = (await resolved.json()).id;
    assert(uuid, 'by-path 必须返回真实 UUID');
    results.push('by-path 返回真实 UUID 与正文');

    const returnTo = `/extensions?q=${encodeURIComponent(name)}`;
    const detailUrl = `${web}/extensions/skills/workspace?path=${encodeURIComponent(manifestPath)}&returnTo=${encodeURIComponent(returnTo)}`;
    await page.goto(detailUrl);
    await page.getByRole('heading', { name, exact: true }).first().waitFor();
    const back = link('返回 Skill 仓库');
    assert(await back.getAttribute('href') === returnTo, '详情应携带并复用列表 returnTo');
    assert(await back.evaluate(element => getComputedStyle(element).textDecorationLine === 'none'), '返回链接不应有下划线');
    await back.click();
    await page.waitForURL(url => url.pathname === '/extensions');
    assert(await page.getByLabel('搜索 Skill', { exact: true }).inputValue() === name, '返回后应恢复列表搜索');
    results.push('路径详情深链与返回恢复列表筛选');

    await page.goto(`${web}/extensions/skills/${uuid}?returnTo=%2Fextensions`);
    await page.getByRole('heading', { name, exact: true }).first().waitFor();
    await button('编辑 Skill').click();
    assert((await page.getByRole('textbox', { name: 'Skill 内容' }).inputValue()).includes('路径详情与 UUID 详情'), 'UUID 详情链接应继续可用');
    results.push('既有 UUID 详情链接继续可读可编辑');

    await page.goto(`${web}/extensions/skills/workspace?path=${encodeURIComponent(manifestPath)}&action=edit&returnTo=%2Fextensions`);
    await page.getByRole('textbox', { name: 'Skill 内容' }).waitFor();
    results.push('路径详情支持 action=edit 直接进入编辑');

    await page.goto(`${web}/extensions/skills/workspace`);
    await page.getByText('链接缺少 Skill 路径，请返回列表重新打开。', { exact: true }).waitFor();
    results.push('缺少路径时给出可操作的错误状态');

    await page.goto(`${web}/extensions/skills/workspace?path=${encodeURIComponent(`.skills/不存在-${stamp}/SKILL.md`)}`);
    await page.getByText('Skill 不存在或已被移动，请返回列表重新打开。', { exact: true }).waitFor();
    await link('返回 Skill 仓库').click();
    await page.waitForURL(url => url.pathname === '/extensions');
    results.push('不存在路径显示 404 错误并可返回');

    await page.goto(`${web}/extensions/skills/workspace?path=${encodeURIComponent(manifestPath)}&returnTo=${encodeURIComponent('https://example.test/extensions')}`);
    await page.getByRole('heading', { name, exact: true }).first().waitFor();
    assert(await link('返回 Skill 仓库').getAttribute('href') === '/extensions', '外部 returnTo 必须回落到列表');
    results.push('外部 returnTo 不会把详情页带出站内');

    await page.goto(`${web}/extensions/skills/workspace?path=${encodeURIComponent(manifestPath)}&action=edit&returnTo=%2Fextensions`);
    await page.getByRole('textbox', { name: 'Skill 内容' }).waitFor();
    await page.getByRole('textbox', { name: 'Skill 内容' }).fill('未保存导航保护');
    await link('返回 Skill 仓库').click();
    await page.getByText('有尚未保存的修改，要放弃并离开吗？', { exact: true }).waitFor();
    await button('继续编辑').click();
    assert(await page.getByRole('textbox', { name: 'Skill 内容' }).inputValue() === '未保存导航保护', '继续编辑应保留草稿');
    await link('返回 Skill 仓库').click();
    await button('放弃修改').click();
    await page.waitForURL(url => url.pathname === '/extensions');
    results.push('路径详情的未保存离开保护保持');

    for (const width of [700, 390]) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(detailUrl);
      await page.getByRole('heading', { name, exact: true }).first().waitFor();
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), `${width}px 不应横向溢出`);
      assert(await page.getByRole('button', { name: '编辑 Skill', exact: true }).isVisible(), `${width}px 应保留编辑入口`);
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    results.push('700px/390px 路径详情布局可用且无横向溢出');
    return { results, uuid, directory };
  } finally {
    await cleanup();
  }
}
