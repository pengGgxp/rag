import assert from "node:assert/strict";
import test from "node:test";
import * as catalog from "../app/extensions/skill-catalog.ts";
import {
  filterSkills, skillDirectory, skillDisplayName, skillKey, skillManifestPath, skillNeedsRepair,
} from "../app/extensions/skill-catalog.ts";

const summary = {
  path: ".skills/资料归纳/SKILL.md",
  manifest_path: ".skills/资料归纳/SKILL.md",
  directory: ".skills/资料归纳",
  name: "资料归纳",
  description: "整理要点、冲突与缺口",
  manifest_error: null,
};
const actions = {
  path: ".skills/行动项整理/SKILL.md",
  manifest_path: ".skills/行动项整理/SKILL.md",
  directory: ".skills/行动项整理",
  name: "行动项整理",
  description: "从会议记录提取行动、责任人和时限",
  manifest_error: null,
};

test("平台目录合并入口已移除，列表只反映工作区清单", () => {
  assert.equal("skillCatalog" in catalog, false);
  assert.equal(filterSkills([summary, actions], "资料归纳").length, 1);
});

test("同名 Skill 在不同目录各自成行，以真实清单路径为标识", () => {
  const copy = { ...summary, path: ".skills/资料归纳 副本/SKILL.md", manifest_path: ".skills/资料归纳 副本/SKILL.md", directory: ".skills/资料归纳 副本" };
  const items = [summary, copy];
  assert.equal(filterSkills(items, "资料归纳").length, 2);
  assert.deepEqual(items.map(skillKey), [".skills/资料归纳/SKILL.md", ".skills/资料归纳 副本/SKILL.md"]);
  assert.equal(items[0].name, items[1].name);
});

test("搜索名称、用途、目录和清单路径，忽略大小写与首尾空白", () => {
  const items = [summary, actions];
  assert.equal(filterSkills(items, "冲突")[0], summary);
  assert.equal(filterSkills(items, "行动项整理")[0], actions);
  assert.equal(filterSkills(items, "SKILL.MD").length, 2);
  assert.equal(filterSkills(items, "  资料归纳  ")[0], summary);
  assert.equal(filterSkills(items, "不存在").length, 0);
  assert.equal(filterSkills(items, ""), items);
});

test("损坏或缺少名称的清单仍按目录可见，并标记需要修复", () => {
  const broken = { path: ".skills/坏清单/SKILL.md", directory: ".skills/坏清单", name: null, description: "", manifest_error: "缺少名称" };
  const root = { path: ".skills/SKILL.md", directory: ".skills", name: null, description: "", manifest_error: "清单格式无效" };
  assert.equal(skillDisplayName(broken), "坏清单");
  assert.equal(skillDisplayName(root), "待修复的 Skill");
  assert.equal(skillNeedsRepair(broken), true);
  assert.equal(skillNeedsRepair(summary), false);
  assert.equal(skillKey(broken), ".skills/坏清单/SKILL.md");
});

test("目录和清单路径优先使用接口字段，缺省时从真实路径推导", () => {
  assert.equal(skillManifestPath(summary), ".skills/资料归纳/SKILL.md");
  assert.equal(skillDirectory(summary), ".skills/资料归纳");
  assert.equal(skillDirectory({ path: ".skills/行动项整理/SKILL.md", name: "行动项整理", description: "" }), ".skills/行动项整理");
  assert.equal(skillManifestPath({ manifest_path: ".skills/行动项整理/SKILL.md", path: ".skills/旧路径/SKILL.md", name: "行动项整理", description: "" }), ".skills/行动项整理/SKILL.md");
  assert.equal(skillDisplayName({ ...summary, name: null, directory: "" }), "资料归纳");
});
