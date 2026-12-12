import assert from "node:assert/strict";
import test from "node:test";
import {
  filterMarketSkills, installedCopies, installedIndex, installedPaths, installFailure, mergeInstalledPaths, normalizeSkillName,
} from "../features/extensions/skill-market/market-state.ts";

const report = { id: "report", name: "报告小助手", manifest_name: "Report", description: "生成材料", version: 3 };
const other = { id: "other", name: "Other", description: "查阅材料", version: 1 };

test("市场按清单名称归一化确认同名，并保留每个实际目录", () => {
  assert.equal(normalizeSkillName("\u00a0\tRePORT\u3000"), "report");
  assert.equal(normalizeSkillName("ＲÉ\u2007"), "ＲÉ\u2007");
  const list = [
    { path: ".skills/private-copy/SKILL.md", name: "rEpOrT" },
    { path: ".skills/local/SKILL.md", name: "Report" },
    { path: ".skills/report/SKILL.md", name: "不同 Skill" },
    { path: ".skills/broken/SKILL.md", name: "Report", manifest_error: "格式错误" },
  ];
  const index = installedIndex([...list, list[0]]);
  assert.deepEqual(installedPaths(report, index), [".skills/private-copy", ".skills/local"]);
  assert.deepEqual(installedPaths(report, mergeInstalledPaths(index,
    [{ name: "report", paths: [".skills/local", ".skills/new"] }])),
    [".skills/private-copy", ".skills/local", ".skills/new"]);
  assert.deepEqual(installedCopies(report, index), [
    { directory: ".skills/private-copy", manifestPath: ".skills/private-copy/SKILL.md" },
    { directory: ".skills/local", manifestPath: ".skills/local/SKILL.md" },
  ]);
});

test("未知安装状态不会当作未安装，搜索只匹配公开名称或简介", () => {
  const list = [report, other];
  const index = installedIndex([{ path: ".skills/private-copy/SKILL.md", name: "Report" }]);
  const filter = { q: "材料", status: "uninstalled" };
  assert.deepEqual(filterMarketSkills(list, filter, index), [other]);
  assert.deepEqual(filterMarketSkills(list, filter, index, false), list);
  assert.deepEqual(filterMarketSkills(list, { q: "3", status: "" }, index), []);
});

test("安装状态使用清单真实名称而非市场展示名称", () => {
  const index = installedIndex([{ path: ".skills/report/SKILL.md", name: "REPORT" }]);
  assert.deepEqual(installedPaths(report, index), [".skills/report"]);
  assert.deepEqual(filterMarketSkills([report], { q: "", status: "installed" }, index), [report]);
});

test("区分版本变化、凭据权限和可重试的写入失败", () => {
  assert.equal(installFailure(409, { code: "market_version_conflict" }).refreshMarket, true);
  assert.equal(installFailure(404).refreshMarket, true);
  assert.equal(installFailure(403).retryable, false);
  assert.equal(installFailure(413).retryable, false);
  assert.equal(installFailure(503).retryable, true);
});
