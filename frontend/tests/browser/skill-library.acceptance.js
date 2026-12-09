// 本地隔离预览验收：工作区 Skill 单一列表、路径详情、编辑/定位/删除预检、导入与错误状态。
// 运行（对已登录的隔离账号 session）：
//   npx --yes --package @playwright/cli playwright-cli -s=<session> run-code --filename frontend/tests/browser/skill-library.acceptance.js
// API 默认 http://localhost:8169，可用 RAG_ACCEPTANCE_API 覆盖；页面 host 必须是 localhost/127.0.0.1。
// 脚本只创建并清理自己唯一命名的 Skill，不触碰平台目录、MCP 或真实数据。
// 若本地 harness 只 mock 了挂载工作区、没有预签名上传，可设 RAG_ACCEPTANCE_SKIP_UPLOAD=1 跳过界面导入一步；
// 其余用例仍用真实 API 的 /agent/skills/import 验证列表与详情。真实预览必须运行完整步骤。
async (page) => {
  const assert = (ok, message) => { if (!ok) throw new Error(message); };
  const web = new URL(page.url()).origin;
  assert(/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(web), '只允许本地隔离预览');
  const api = globalThis.process?.env?.RAG_ACCEPTANCE_API ?? 'http://localhost:8169';
  const session = await (await page.request.get(`${api}/auth/me`)).json();
  assert(session.user?.email, '需要已登录的本地验收账号');
  const headers = { 'X-RAG-Request': '1', 'X-CSRF-Token': session.csrf_token };
  const stamp = Date.now();
  const nameA = `资料归纳验收-${stamp}`;
  const nameB = `行动项验收-${stamp}`;
  const brokenFolder = `坏清单验收-${stamp}`;
  const nameC = `导入验收-${stamp}`;
  const manifest = (title, description) => `---\nname: ${title}\ndescription: ${description}\n---\n\n# ${title}\n\n读取同目录资料后整理；不得猜补。\n`;
  const imported = [];
  const cleanup = async () => {
    const list = await page.request.get(`${api}/agent/skills`, { headers }).then(response => response.ok() ? response.json() : []).catch(() => []);
    const existing = imported.map(item => item.directory).filter((directory, index, all) => directory && all.indexOf(directory) === index
      && list.some(item => item.directory === directory));
    if (!existing.length) return;
    const preview = await page.request.post(`${api}/resources/operations/delete-preview`, { headers, data: { paths: existing } });
    if (!preview.ok()) return;
    const { confirmation } = await preview.json();
    await page.request.post(`${api}/resources/operations/delete`, {
      headers, data: { paths: existing, confirmation, request_id: crypto.randomUUID() },
    });
  };
  const importSkill = async (title, description, body) => {
    const response = await page.request.post(`${api}/agent/skills/import`, {
      headers,
      multipart: { file: { name: 'SKILL.md', mimeType: 'text/markdown', buffer: Buffer.from(body ?? manifest(title, description)) } },
    });
    assert(response.ok(), `导入夹具失败：${response.status()} ${await response.text()}`);
    const value = await response.json();
    imported.push({ directory: value.directory, name: title });
    return value;
  };
  const button = label => page.getByRole('button', { name: label, exact: true });
  const link = label => page.getByRole('link', { name: label, exact: true });
  const menu = async label => { await button(`${label} 的更多操作`).click(); };
  const menuItem = label => page.getByRole('menuitem', { name: label, exact: true });
  const search = value => page.getByLabel('搜索 Skill', { exact: true }).fill(value);
  const empty = () => page.getByText('没有符合条件的 Skill', { exact: true }).waitFor();
  const deleteFromDetail = async () => {
    await page.getByRole('dialog').filter({ hasText: /个文件/ }).waitFor();
    await button('确认删除').click();
    await page.waitForURL(url => url.pathname === '/extensions');
  };
  const results = [];
  const requests = [];
  page.on('request', request => requests.push(request.url()));
  let firstOpenByPath = 0;
  let firstOpenUuidDetailReads = 0;
  try {
    await page.goto(`${web}/extensions`);
    const list = await (await page.request.get(`${api}/agent/skills`, { headers })).json();
    assert(Array.isArray(list), '列表接口必须返回数组');
    for (const name of [nameA, nameB]) {
      if (!list.some(item => item.name === name)) await importSkill(name, `${name} 用途`);
    }
    if (!list.some(item => item.name === brokenFolder)) {
      await importSkill(brokenFolder, '', `---\nname: [无法解析的 YAML\ndescription: 坏清单验收\n---\n\n# 坏清单\n`);
    }
    results.push('夹具：两个正常清单 + 一个损坏清单');

    await page.reload();
    await page.getByLabel('搜索 Skill', { exact: true }).waitFor();
    assert(await page.getByRole('radio', { name: '已安装', exact: true }).count() === 0, 'Skill 列表不应再有安装状态筛选');
    assert(await page.getByRole('radio', { name: '未安装', exact: true }).count() === 0, 'Skill 列表不应再有安装状态筛选');
    results.push('Skills 页签没有平台安装状态筛选');

    await search(nameA);
    await button(nameA).waitFor();
    assert((await page.getByRole('list', { name: 'Skills' }).innerText()).includes('.skills/'), '列表应显示真实清单目录');
    assert(requests.every(url => !url.includes('/agent/skills/platform')), '不应再请求平台目录接口');

    requests.length = 0;
    await button(nameA).click();
    await page.getByRole('heading', { name: nameA, exact: true }).first().waitFor();
    assert(new URL(page.url()).pathname === '/extensions/skills/workspace', '列表应以路径打开工作区详情');
    assert(new URL(page.url()).searchParams.get('path')?.endsWith('/SKILL.md'), '详情 URL 应携带真实清单路径');
    firstOpenByPath = requests.filter(url => url.includes('/agent/skills/by-path')).length;
    firstOpenUuidDetailReads = requests.filter(url => /\/agent\/skills\/[0-9a-f]{8}-[0-9a-f-]{27,}(?:$|\?)/.test(url)).length;
    assert(firstOpenByPath === 1, '首开只应解析一次清单路径');
    assert(firstOpenUuidDetailReads === 0, '首开不应再按 UUID 重复读取详情');
    results.push('一次 by-path 打开详情，没有重复 UUID 详情读取');

    await button('编辑 Skill').click();
    const editor = page.getByRole('textbox', { name: 'Skill 内容' });
    const original = await editor.inputValue();
    await editor.fill(`${original}\n补充：先列冲突，再列缺口。`);
    await button('保存').click();
    await page.getByRole('status').filter({ hasText: '已保存' }).waitFor();
    await page.reload();
    await page.getByRole('heading', { name: nameA, exact: true }).first().waitFor();
    await button('编辑 Skill').click();
    assert((await page.getByRole('textbox', { name: 'Skill 内容' }).inputValue()).includes('先列冲突'), '保存后应读回真实修订');
    results.push('按路径打开后沿用 UUID 编辑并读回真实修订');

    await link('返回我的 Skills').click();
    await page.waitForURL(url => url.pathname === '/extensions');
    await search(nameA);
    await menu(nameA);
    await menuItem('在我的资源中查看').click();
    await page.waitForURL(url => url.pathname === '/resources');
    assert(new URL(page.url()).searchParams.get('path')?.startsWith('.skills/'), '资源定位应指向 Skill 目录');
    await page.getByRole('option', { name: 'SKILL.md', exact: true }).waitFor();
    results.push('列表菜单可定位到工作区真实目录');

    await page.goto(`${web}/extensions`);
    await search(nameA);
    await menu(nameA);
    await menuItem('编辑 Skill').click();
    await page.getByRole('textbox', { name: 'Skill 内容' }).waitFor();
    await page.getByRole('textbox', { name: 'Skill 内容' }).fill('未保存的草稿');
    await link('返回我的 Skills').click();
    await page.getByText('有尚未保存的修改，要放弃并离开吗？', { exact: true }).waitFor();
    await button('继续编辑').click();
    assert(await page.getByRole('textbox', { name: 'Skill 内容' }).inputValue() === '未保存的草稿', '继续编辑应保留草稿');
    await link('返回我的 Skills').click();
    await button('放弃修改').click();
    await page.waitForURL(url => url.pathname === '/extensions');
    results.push('未保存修改继续/放弃离开保护保持');

    await page.setViewportSize({ width: 390, height: 900 });
    await search(nameA);
    await button(nameA).click();
    await page.getByRole('heading', { name: nameA, exact: true }).first().waitFor();
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), '手机宽度不应横向溢出');
    assert(await link('返回我的 Skills').evaluate(element => getComputedStyle(element).textDecorationLine === 'none'), '返回链接不应有下划线');
    await page.setViewportSize({ width: 1440, height: 900 });
    results.push('390px 详情无横向溢出，导航链接保持无下划线');

    await page.goto(`${web}/extensions`);
    await search('skill');
    const brokenRow = page.getByRole('button', { name: /^skill(?: \(\d+\))?$/ });
    await brokenRow.waitFor();
    assert((await page.getByRole('list', { name: 'Skills' }).innerText()).includes('需要修复'), '损坏清单应提示需要修复');
    await brokenRow.click();
    await page.getByText(/清单格式无效，请编辑 SKILL\.md 修复开头的名称和简介/).first().waitFor();
    await button('删除').click();
    await page.getByRole('dialog').getByRole('button', { name: '取消', exact: true }).click();
    await button('删除').click();
    await deleteFromDetail();
    results.push('损坏清单可打开并显示修复提示，删除需二次确认');

    await search(nameB);
    await menu(nameB);
    await menuItem('删除 Skill').click();
    await deleteFromDetail();
    await search(nameB);
    await empty();
    results.push('菜单删除走预检确认并在列表中移除');

    if (globalThis.process?.env?.RAG_ACCEPTANCE_SKIP_UPLOAD === '1') {
      results.push('跳过界面导入：本地 harness 未提供预签名上传');
    } else {
      await page.goto(`${web}/extensions`);
      await link('添加 Skill').click();
      await page.locator('input[type=file][accept=".md,.zip"]').setInputFiles({
        name: '导入验收.md', mimeType: 'text/markdown', buffer: Buffer.from(manifest(nameC, '通过界面导入的工作区 Skill')),
      });
      await button('导入所选 1 个 Skill').click();
      await page.getByRole('status').filter({ hasText: '已导入 1 个资源文件' }).waitFor();
      const locateHref = await page.getByRole('link', { name: '在我的资源中查看', exact: true }).getAttribute('href');
      const importedPath = new URL(locateHref, web).searchParams.get('path');
      assert(importedPath, '导入后应给出真实目录');
      imported.push({ directory: importedPath, name: nameC });
      await link('返回我的 Skills').click();
      await page.waitForURL(url => url.pathname === '/extensions');
      await search(nameC);
      await button(nameC).waitFor();
      results.push('界面导入的 Skill 出现在同一工作区列表');
    }

    await search('不存在的 Skill 名称');
    await empty();
    await button('清除筛选').click();
    await page.getByRole('list', { name: 'Skills' }).waitFor();
    results.push('搜索无匹配显示空态并可清除筛选');

    await page.route('**/agent/skills', route => route.abort());
    await page.reload();
    await page.getByRole('alert').filter({ hasText: '无法加载 Skill 列表' }).waitFor();
    await page.unroute('**/agent/skills');
    await button('重试').click();
    await page.getByRole('list', { name: 'Skills' }).waitFor();
    results.push('列表加载失败显示错误与重试，恢复后回到结果');

    await page.getByRole('tab', { name: 'MCP', exact: true }).click();
    await page.getByLabel('搜索 MCP', { exact: true }).waitFor();
    assert(await page.getByRole('radio', { name: '已启用', exact: true }).count() === 1, 'MCP 启停筛选应保留');
    await page.getByRole('tab', { name: 'Skills', exact: true }).click();
    results.push('MCP 页签布局与启停筛选未受影响');

    for (const name of globalThis.process?.env?.RAG_ACCEPTANCE_SKIP_UPLOAD === '1' ? [nameA] : [nameA, nameC]) {
      await page.goto(`${web}/extensions`);
      await search(name);
      await menu(name);
      await menuItem('删除 Skill').click();
      await deleteFromDetail();
    }
    await page.goto(`${web}/extensions`);
    await search(stamp.toString());
    await empty();
    results.push('本轮夹具全部通过删除确认清理');
    return { results, firstOpenByPath, firstOpenUuidDetailReads, importedDirectories: imported.map(item => item.directory) };
  } finally {
    await page.unroute('**/agent/skills').catch(() => undefined);
    await cleanup();
  }
}
