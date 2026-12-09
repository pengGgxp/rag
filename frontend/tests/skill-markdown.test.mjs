import assert from "node:assert/strict";
import test from "node:test";
import { splitSkillMarkdown, updateSkillMarkdown } from "../app/admin/skills/skill-markdown.ts";

test("元数据与指令正文分开编辑，保留原始前言分隔符和 CRLF", () => {
  const source = "\uFEFF---\r\nname: old\r\ndescription: old description\r\n---\r\n\r\n正文\r\n";
  const parts = splitSkillMarkdown(source);
  assert.equal(parts.metadata, "name: old\r\ndescription: old description");
  assert.equal(parts.body, "\r\n正文\r\n");
  const withNewName = updateSkillMarkdown(source, "metadata", "name: new\r\ndescription: 新描述");
  assert.equal(withNewName, "\uFEFF---\r\nname: new\r\ndescription: 新描述\r\n---\r\n\r\n正文\r\n");
  assert.equal(updateSkillMarkdown(withNewName, "body", "修改后的正文"),
    "\uFEFF---\r\nname: new\r\ndescription: 新描述\r\n---\r\n修改后的正文");
});

test("没有 YAML 前言时编辑元数据会创建前言并保留正文", () => {
  const updated = updateSkillMarkdown("普通正文", "metadata", "name: new");
  assert.equal(updated, "---\nname: new\n---\n\n普通正文");
  assert.deepEqual(splitSkillMarkdown(updated), {
    metadata: "name: new", body: "\n普通正文", opening: "---\n", separator: "\n---\n", hasFrontmatter: true,
  });
});
