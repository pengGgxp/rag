import test from "node:test";
import assert from "node:assert/strict";
import {
  defaultName, entryType, extensionOf, formatBytes, formatDate, isEditableText, joinPath, parentPath, sourceLabel,
} from "../features/resources/willow/willow-entries.ts";

test("条目类型名与正式资源页保持一致", () => {
  assert.equal(entryType({ kind: "directory", path: "归档", name: "归档" }), "文件夹");
  assert.equal(entryType({ kind: "file", path: "说明.md", name: "说明.md" }), "Markdown");
  assert.equal(entryType({ kind: "file", path: "a/b/report.PDF", name: "report.PDF" }), "PDF 文档");
  assert.equal(entryType({ kind: "file", path: "data.bin", name: "data.bin" }), "BIN 文件");
  assert.equal(entryType({ kind: "file", path: "README", name: "README" }), "文件");
});

test("扩展名只取最后一段且忽略隐藏文件的前导点", () => {
  assert.equal(extensionOf("a/b/c.TXT"), "txt");
  assert.equal(extensionOf(".gitignore"), "");
  assert.equal(extensionOf("noext"), "");
});

test("文本可编辑判定按 content_type 与常见扩展名", () => {
  assert.equal(isEditableText({ kind: "file", path: "a.md", content_type: "text/markdown" }), true);
  assert.equal(isEditableText({ kind: "file", path: "a/b.py" }), true);
  assert.equal(isEditableText({ kind: "file", path: "a.png", content_type: "image/png" }), false);
  assert.equal(isEditableText({ kind: "directory", path: "a", content_type: "text/plain" }), false);
});

test("大小按 KiB / MiB 展示，0 与缺失不显示", () => {
  assert.equal(formatBytes(0), "");
  assert.equal(formatBytes(undefined), "");
  assert.equal(formatBytes(512), "512 B");
  assert.equal(formatBytes(2048), "2 KiB");
  assert.equal(formatBytes(1024 * 1024 * 3), "3.0 MiB");
});

test("修改时间非法时不显示占位符", () => {
  assert.equal(formatDate(undefined), "");
  assert.equal(formatDate("not-a-date"), "");
  assert.match(formatDate("2025-01-02T03:04:05Z"), /2025/);
});

test("新建默认名避开当前目录的重名", () => {
  assert.equal(defaultName("directory", []), "新建文件夹");
  assert.equal(defaultName("directory", ["新建文件夹"]), "新建文件夹 (2)");
  assert.equal(defaultName("directory", ["新建文件夹", "新建文件夹 (2)"]), "新建文件夹 (3)");
  assert.equal(defaultName("file", []), "新建文本文档.txt");
  assert.equal(defaultName("file", ["新建文本文档.txt"]), "新建文本文档 (2).txt");
});

test("路径拼接与取父级覆盖根目录", () => {
  assert.equal(joinPath("", "a.md"), "a.md");
  assert.equal(joinPath("归档", "a.md"), "归档/a.md");
  assert.equal(parentPath("a.md"), "");
  assert.equal(parentPath("a/b/c.md"), "a/b");
});

test("来源标识映射到中文展示名，未知来源保持静默", () => {
  assert.equal(sourceLabel("chat_upload"), "对话上传");
  assert.equal(sourceLabel("resource_upload"), "文件上传");
  assert.equal(sourceLabel("unknown"), "");
  assert.equal(sourceLabel(undefined), "");
});
