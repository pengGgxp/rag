// 资源库深链接的目录路径规范化。
//
// 深链接是「替换旧资源页」里最容易悄悄退化的一块：`?path=` 由旧页的
// `useResourceNavigation` 维护，`?q=` 与 `?file=` 另有入口生成。目录、搜索词与文件
// ID 的解析分别由 `features/resources/resource-navigation.ts` 与
// `app/workspace-file-link.ts` 的既有测试覆盖，这里只固定本页新增的那条规则：
// 地址里的目录路径进资源库接口前必须归一，越界段必须被拒绝。

import test from "node:test";
import assert from "node:assert/strict";
import { normalizeDeepPath } from "../features/resources/willow/willow-location.ts";

test("目录路径规范化：去掉首尾与多余斜杠，反斜杠按斜杠处理", () => {
  assert.equal(normalizeDeepPath("资料/2026"), "资料/2026");
  assert.equal(normalizeDeepPath("/资料/2026/"), "资料/2026");
  assert.equal(normalizeDeepPath("//资料//2026//"), "资料/2026");
  assert.equal(normalizeDeepPath("资料\\2026"), "资料/2026");
  assert.equal(normalizeDeepPath(" 资料 / 2026 "), "资料/2026");
});

test("根目录与缺失参数都归一成空串，界面据此停在根目录", () => {
  assert.equal(normalizeDeepPath(""), "");
  assert.equal(normalizeDeepPath("/"), "");
  assert.equal(normalizeDeepPath("///"), "");
  assert.equal(normalizeDeepPath(null), "");
  assert.equal(normalizeDeepPath(undefined), "");
});

test("越界路径视为根目录，不让地址参数把界面带出资源库", () => {
  assert.equal(normalizeDeepPath(".."), "");
  assert.equal(normalizeDeepPath("../etc"), "");
  assert.equal(normalizeDeepPath("资料/../.."), "");
  assert.equal(normalizeDeepPath("资料/../../x"), "");
  assert.equal(normalizeDeepPath("./资料"), "");
  // 只拒绝整段恰好是 . 或 .. 的路径；名字里带点的正常目录必须保留。
  assert.equal(normalizeDeepPath("..草稿"), "..草稿");
  assert.equal(normalizeDeepPath("a.b/c"), "a.b/c");
});
