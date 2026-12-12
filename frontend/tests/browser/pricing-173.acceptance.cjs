// #173 定价管理真实浏览器验收：使用隔离夹具后端，不触碰真实价格或数据库。
//
// 覆盖：基准价只维护一份、多供应商别名共用、覆盖倍率不相乘、
// 改默认倍率只影响继承模型、清空覆盖恢复继承、保存前预览输入/输出生效价。
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || "playwright");

const origin = process.env.APP_ORIGIN || "http://127.0.0.1:3173";
const shots = process.env.SHOT_DIR || path.join(__dirname, "..", "..", "..", "output", "playwright", "pricing-173");

async function main() {
  fs.mkdirSync(shots, { recursive: true });
  // 本机已安装的 Chromium 与 playwright 包版本可能不同，允许显式指定可执行文件。
  const browser = await chromium.launch(process.env.CHROMIUM_EXECUTABLE
    ? { executablePath: process.env.CHROMIUM_EXECUTABLE } : {});
  const results = [];
  const record = (name, detail) => { results.push({ name, ...detail }); console.log(`✔ ${name}`, detail && JSON.stringify(detail)); };
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(String(error && error.message || error)));
    page.on("console", (message) => { if (message.type() === "error") errors.push(message.text()); });

    await page.goto(`${origin}/admin/pricing`, { waitUntil: "networkidle" });
    await page.waitForSelector(".pricing-board", { timeout: 15000 });

    // 1. 同一模型被两家供应商的不同上游别名共用同一份基准价。
    const modelList = page.locator(".pricing-model-list button");
    assert.equal(await modelList.count(), 3, "应列出三个共享模型");
    const modelOneText = await modelList.nth(0).innerText();
    record("模型列表展示共用供应商数", { text: modelOneText });
    assert.match(modelOneText, /被 2 个供应商使用/, "模型一应由两家供应商共用");

    // 基准价只有一份：选中模型一，读取输入/输出基准价。
    await modelList.nth(0).click();
    await page.waitForSelector(".pricing-editor-panel .policy-table");
    const baseValues = await page.locator(".pricing-editor-panel .policy-table input[type=number]").evaluateAll(
      (nodes) => nodes.map((node) => node.value));
    record("模型一基准价（每单位用量 + 输入/缓存/输出）", { baseValues });
    assert.deepEqual(baseValues, ["1000", "100", "1000", "20", "1000", "400"],
      "基准价应是唯一一份：输入 100、缓存 20、输出 400");

    // 2. 供应商切换只改倍率，不改基准价。
    const connectionButtons = page.locator(".pricing-connection-picker button");
    assert.equal(await connectionButtons.count(), 2, "应列出两个供应商");
    await connectionButtons.nth(1).click();
    // 输入框在 useEffect 中同步所选供应商，等它真的等于 0.8 再断言。
    await page.waitForFunction(() => {
      const input = document.querySelector("#pricing-connection-multiplier");
      return input && input.value === "0.8";
    }, { timeout: 10000 });
    const defaultMultiplier = await page.locator("#pricing-connection-multiplier").inputValue();
    record("供应商 B 默认倍率", { defaultMultiplier });
    assert.equal(defaultMultiplier, "0.8");

    // 3. 映射表：继承默认 vs 覆盖倍率，生效价数值正确（覆盖不相乘）。
    await page.waitForSelector(".pricing-mapping-row");
    const rows = page.locator(".pricing-mapping-row");
    const rowCount = await rows.count();
    assert.equal(rowCount, 2, "供应商 B 下应有两条映射");
    const tableText = await page.locator(".pricing-mapping-table").innerText();
    record("供应商 B 映射表", { tableText });
    // 模型一继承 0.8：输入 80 / 输出 320。
    assert.match(tableText, /80/, "继承倍率后输入生效价应为 80");
    assert.match(tableText, /320/, "继承倍率后输出生效价应为 320");
    // 模型二覆盖 1.2：输入 300 / 输出 1200，而不是 ×0.8 的 240 / 960。
    assert.match(tableText, /300/, "覆盖 1.2 后输入生效价应为 300");
    assert.match(tableText, /1200/, "覆盖 1.2 后输出生效价应为 1200");
    assert.doesNotMatch(tableText, /240/, "覆盖倍率不得与默认倍率相乘");
    assert.doesNotMatch(tableText, /960/, "覆盖倍率不得与默认倍率相乘");
    assert.match(tableText, /覆盖倍率/, "应标明模型二使用覆盖倍率");
    assert.match(tableText, /继承默认/, "应标明模型一继承默认倍率");

    // 4. 保存前预览：改默认倍率后预览输入/输出生效价。
    const multiplierInput = page.locator("#pricing-connection-multiplier");
    await multiplierInput.fill("0.5");
    const preview = page.locator(".pricing-preview").first();
    await preview.waitFor({ timeout: 15000 });
    await page.waitForFunction(() => {
      const node = document.querySelector(".pricing-preview dd");
      return node && node.textContent && !node.textContent.includes("待配置");
    }, { timeout: 15000 }).catch(() => {});
    const previewText = await preview.innerText();
    record("改默认倍率为 0.5 后的预览", { previewText });
    assert.match(previewText, /50/, "预览输入生效价应为 50");
    assert.match(previewText, /200/, "预览输出生效价应为 200");
    assert.match(previewText, /0\.5×/, "预览应显示实际倍率 0.5×");

    // 取消这次改动，避免影响后续断言。
    await multiplierInput.fill("0.8");
    await page.waitForTimeout(600);

    // 4b. 改默认倍率不影响已设置覆盖倍率的模型：先记录模型二的生效价。
    const overriddenRow = page.locator(".pricing-mapping-row").filter({ hasText: "模型二" });
    const beforeDefaultChange = await overriddenRow.innerText();
    record("改默认倍率前模型二（覆盖 1.2）", { beforeDefaultChange });
    assert.match(beforeDefaultChange, /300/, "覆盖 1.2 的输入生效价应为 300");
    assert.match(beforeDefaultChange, /1200/, "覆盖 1.2 的输出生效价应为 1200");

    // 默认倍率改为 0.5 并保存，继承者变价、覆盖者不变。
    await page.locator("#pricing-connection-multiplier").fill("0.5");
    await page.getByRole("button", { name: "保存默认倍率" }).click();
    await page.waitForSelector(".billing-notice", { timeout: 15000 });
    await page.waitForTimeout(800);
    const afterDefaultChange = await overriddenRow.innerText();
    record("默认倍率改为 0.5 后模型二（覆盖 1.2）", { afterDefaultChange });
    assert.match(afterDefaultChange, /300/, "改默认倍率后覆盖模型输入生效价应仍为 300");
    assert.match(afterDefaultChange, /1200/, "改默认倍率后覆盖模型输出生效价应仍为 1200");
    assert.match(afterDefaultChange, /覆盖倍率/, "覆盖标记不变");
    const inheritedAfter = await page.locator(".pricing-mapping-row").filter({ hasText: "模型一（B）" }).innerText();
    record("默认倍率改为 0.5 后模型一（B）（继承）", { inheritedAfter });
    assert.match(inheritedAfter, /50/, "继承者输入生效价应变为 50");
    assert.match(inheritedAfter, /200/, "继承者输出生效价应变为 200");
    // 其他供应商不受影响。
    await page.locator(".pricing-connection-picker button").nth(0).click();
    await page.waitForFunction(() => {
      const input = document.querySelector("#pricing-connection-multiplier");
      return input && input.value === "1";
    }, { timeout: 10000 });
    const supplierA = await page.locator(".pricing-mapping-table").innerText();
    record("供应商 A 不受 B 默认倍率变化影响", { supplierA });
    assert.match(supplierA, /100/, "供应商 A 继承 1× 输入生效价应为 100");
    assert.match(supplierA, /400/, "供应商 A 继承 1× 输出生效价应为 400");
    await page.locator(".pricing-connection-picker button").nth(1).click();
    await page.waitForFunction(() => {
      const input = document.querySelector("#pricing-connection-multiplier");
      return input && input.value === "0.5";
    }, { timeout: 10000 });
    // 还原 B 的默认倍率，保持夹具可读。
    await page.locator("#pricing-connection-multiplier").fill("0.8");
    await page.getByRole("button", { name: "保存默认倍率" }).click();
    await page.waitForTimeout(800);

    // 4c. 0× 与清空是两种状态：0× 是覆盖倍率（免费），清空才是继承。
    const modelTwoRow = page.locator(".pricing-mapping-row").filter({ hasText: "模型二" });
    const modelTwoInput = modelTwoRow.locator(".pricing-multiplier-input input");
    await modelTwoInput.fill("0");
    await modelTwoRow.getByRole("button", { name: "保存" }).click();
    await page.waitForTimeout(900);
    const zeroText = await page.locator(".pricing-mapping-row").filter({ hasText: "模型二" }).innerText();
    record("模型二设置 0× 覆盖", { zeroText });
    assert.match(zeroText, /0× 生效/, "0× 应作为实际倍率生效");
    assert.match(zeroText, /覆盖倍率/, "0× 是覆盖倍率，不是继承");
    assert.match(zeroText, /基准 250/, "0× 保留基准价信息");
    // 生效价应为 0，而不是回落到默认倍率的 200/800。
    const zeroPrices = await page.locator(".pricing-mapping-row").filter({ hasText: "模型二" })
      .locator(".pricing-mapping-cell strong").allInnerTexts();
    record("模型二 0× 生效价", { zeroPrices });
    assert.ok(zeroPrices.every((text) => text.trim() === "0"), `0× 生效价应为 0：${JSON.stringify(zeroPrices)}`);
    await page.screenshot({ path: path.join(shots, "pricing-zero-multiplier-1440.png"), fullPage: true });
    record("0× 覆盖截图", { file: "pricing-zero-multiplier-1440.png" });

    // 清空后回到继承 0.8，而不是停在 0。
    await page.locator(".pricing-mapping-row").filter({ hasText: "模型二" })
      .locator(".pricing-multiplier-input input").fill("");
    await page.locator(".pricing-mapping-row").filter({ hasText: "模型二" })
      .getByRole("button", { name: "保存" }).click();
    await page.waitForTimeout(900);
    const restoredText = await page.locator(".pricing-mapping-row").filter({ hasText: "模型二" }).innerText();
    record("模型二清空覆盖后恢复继承", { restoredText });
    assert.match(restoredText, /继承默认/, "清空后应恢复继承");
    const restoredPrices = await page.locator(".pricing-mapping-row").filter({ hasText: "模型二" })
      .locator(".pricing-mapping-cell strong").allInnerTexts();
    record("模型二恢复继承后生效价", { restoredPrices });
    assert.deepEqual(restoredPrices.map((text) => text.trim()), ["200", "800"],
      "恢复继承 0.8 后应为 200 / 800");

    // 5. 桌面截图
    await page.screenshot({ path: path.join(shots, "pricing-desktop-1440.png"), fullPage: true });
    record("桌面截图", { file: "pricing-desktop-1440.png" });

    // 7. 窄屏 390：无横向溢出、关键操作可见
    await page.setViewportSize({ width: 390, height: 900 });
    await page.waitForTimeout(500);
    const overflow = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
    }));
    record("窄屏横向溢出检查", overflow);
    assert.ok(overflow.scrollWidth <= overflow.clientWidth + 1,
      `390 宽不应横向溢出：${JSON.stringify(overflow)}`);
    await page.screenshot({ path: path.join(shots, "pricing-narrow-390.png"), fullPage: true });
    record("窄屏截图", { file: "pricing-narrow-390.png" });

    // 8. 模型管理：绑定已有模型，供应商侧不再录入基准价。
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.goto(`${origin}/admin/models`, { waitUntil: "networkidle" });
    await page.waitForSelector(".model-catalog", { timeout: 15000 });
    await page.screenshot({ path: path.join(shots, "models-desktop-1440.png"), fullPage: true });
    record("模型管理截图", { file: "models-desktop-1440.png" });

    // 9. 定价页嵌入的平台价格仍可达（保留既有功能）
    await page.goto(`${origin}/admin/pricing/template`, { waitUntil: "networkidle" });
    assert.equal(await page.locator(".admin-section-nav").count(), 1, "定价管理应有二级导航");
    const navText = await page.locator(".admin-section-nav").innerText();
    record("定价二级导航", { navText });
    assert.match(navText, /模型定价/);
    assert.match(navText, /平台价格/);

    record("页面错误", { errors });
    assert.deepEqual(errors, [], "关键流程不应出现前端报错");
    fs.writeFileSync(path.join(shots, "results.json"), JSON.stringify(results, null, 2));
    console.log(JSON.stringify({ ok: true, results }, null, 2));
  } finally {
    await browser.close();
  }
}

main().catch((error) => {
  console.error("验收失败:", error && error.stack || error);
  process.exit(1);
});
