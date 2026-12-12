// Willow 资源页的右键入口与页面标题口径。
//
// 用户在本轮明确提出两件事：
//   1. 右键空白区域要有「新建文件夹」和「新建文件」，点了要真的打开本页新建对话框；
//   2. 页面标题用「我的资源」，不再出现「Willow 预览」这类技术预览字样。
// 同时保留上一轮已经确认的口径：创建不重复出现在 `add`/`file`/`folder`/`multiselect`
// 菜单里，SVAR 自动附加的预览项被折叠，详情区仍是唯一显式预览入口，双击仍是打开文件的
// 通道。这条测试直接读取组件源码，因为上述行为分属 React、SDK 菜单回调和 CSS 三层，
// 无法用纯函数单测覆盖；与 willow-directory-revision.test.mjs 的做法一致。

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const explorer = readFileSync(new URL("../features/resources/willow/willow-explorer.tsx", import.meta.url), "utf8");
const menuStyle = readFileSync(new URL("../features/resources/willow/willow-menu.css", import.meta.url), "utf8");
const pageStyle = readFileSync(new URL("../features/resources/willow/willow.css", import.meta.url), "utf8");
// 页面标题现在由正式资源页持有：`/resource-willow` 只做一次 307 转发。
const page = readFileSync(new URL("../app/resources/page.tsx", import.meta.url), "utf8");

/** 取 `const menuOptions = ...` 的完整定义（到下一个顶层声明为止）。 */
function menuOptionsSource() {
  const start = explorer.indexOf("export const menuOptions");
  assert.ok(start >= 0, "找不到 menuOptions 定义");
  const end = explorer.indexOf("\n};", start);
  assert.ok(end > start, "menuOptions 定义不完整");
  return explorer.slice(start, end + 3);
}

/** 取某一个 mode 分支的返回内容，避免跨模式误判。 */
function modeBlock(block, mode) {
  const start = block.indexOf(`if (mode === "${mode}")`);
  assert.ok(start >= 0, `找不到 mode === "${mode}" 分支`);
  const next = block.indexOf('if (mode === "', start + 1);
  return block.slice(start, next === -1 ? block.length : next);
}

test("空白区右键提供新建文件夹与新建文件，并保留粘贴", () => {
  const block = menuOptionsSource();
  const body = modeBlock(block, "body");
  assert.match(body, /id: "new-folder"/, "空白区右键应提供新建文件夹");
  assert.match(body, /text: "新建文件夹"/, "新建文件夹文案应与工具栏一致");
  assert.match(body, /id: "new-file"/, "空白区右键应提供新建文件");
  assert.match(body, /text: "新建文件"/, "新建文件文案应与工具栏/正式页一致");
  assert.match(body, /id: "paste"/, "空白区右键仍保留粘贴");
  // 图标必须是已加载的 wxi-* 字体，`mdi-*` 会显示成空块。
  assert.match(body, /icon: "wxi-folder"/, "新建文件夹用 wxi-folder 图标");
  assert.match(body, /icon: "wxi-file"/, "新建文件用 wxi-file 图标");
  // 空白区没有选中项，不该出现需要选中项的动作。
  for (const id of ["copy", "move", "rename", "download", "delete"]) {
    assert.doesNotMatch(body, new RegExp(`id: "${id}"`), `空白区右键不应出现 ${id}`);
  }
  assert.doesNotMatch(body, /"upload"/, "空白区右键不应出现上传项");
});

test("空白区的两个新建项接入本页新建对话框，不使用 SVAR 内建命名弹窗", () => {
  const start = explorer.indexOf("export function createMenuOptions(");
  assert.ok(start >= 0, "缺少 createMenuOptions");
  const end = explorer.indexOf("\n}", start);
  const factory = explorer.slice(start, end + 2);
  assert.match(factory, /if \(mode === "body"\)/, "body 模式必须补 handler");
  assert.match(factory, /option\.id !== "new-folder"/, "新建文件夹要挂 handler");
  assert.match(factory, /option\.id !== "new-file"/, "新建文件要挂 handler");
  assert.match(factory, /create\(kind\)/, "handler 必须调用本页的新建入口");
  // 组件里把这个入口接到 openCreate 上（真实对话框），而不是 SVAR 的 create-file 默认流程。
  assert.match(explorer, /createMenuOptions\(openRename,\s*\(id\) => svar\.current\?\.getFile\(id\) \?\? null,\s*openCreate\)/,
    "菜单工厂必须接入 openCreate");
  assert.match(explorer, /const openCreate = useCallback\(\(kind: "directory" \| "file", path\?: string\)/,
    "openCreate 必须能按 kind 打开本页新建对话框");
  assert.match(explorer, /setCreate\(\{ mode: "create", kind, parent,/,
    "openCreate 必须落到本页的新建状态");
});

test("add/file/folder/multiselect 仍不重复暴露创建或预览", () => {
  const block = menuOptionsSource();
  // add 模式仍然要给 lib 一个数组：它会对返回值调用 `.map`。
  const add = modeBlock(block, "add");
  assert.match(add, /return \[\];/, "add 模式必须返回空数组，不能返回 false");
  assert.doesNotMatch(add, /new-folder|new-file/, "add 模式不应重复创建项");
  const multiselect = modeBlock(block, "multiselect");
  assert.doesNotMatch(multiselect, /new-folder|new-file/, "multiselect 模式不应重复创建项");
  // file / folder 走最后的默认返回分支：那里只有下载、重命名、复制、剪切、粘贴、删除，
  // 同样不能再塞回创建项。
  const tail = block.slice(block.indexOf('if (mode === "multiselect")'));
  const fallback = tail.slice(tail.indexOf("return ["));
  assert.ok(fallback.length > 0, "找不到 file/folder 的默认分支");
  assert.doesNotMatch(fallback, /new-folder|new-file/, "file/folder 默认分支不应重复创建项");
  assert.doesNotMatch(block, /id: "preview"/, "右键菜单不应声明预览项");
  assert.doesNotMatch(block, /wxi-eye/, "右键菜单不应出现预览图标");
});

test("保留真实可用的其它动作与快捷键：F2 重命名、Delete 删除，下载不占快捷键", () => {
  const block = menuOptionsSource();
  for (const id of ["copy", "move", "paste", "download", "rename", "delete"]) {
    assert.match(block, new RegExp(`id: "${id}"`), `右键菜单应保留 ${id}`);
  }
  assert.match(block, /hotkey: "F2"/, "重命名应使用正式资源页的 F2");
  assert.doesNotMatch(block, /hotkey: "Ctrl\+R"/, "不再使用 SVAR 默认的 Ctrl+R 重命名");
  assert.doesNotMatch(block, /hotkey: "Ctrl\+D"/, "下载不应占用 Ctrl+D");
  assert.match(block, /hotkey: "Delete"/, "删除应保留 Delete 快捷键");
});

test("F2 不是 SVAR 内置键，必须由菜单项的 handler 承接", () => {
  // store 的 hotkeys() 只内置 ctrl+c / ctrl+x / ctrl+v / delete 与它写死的 ctrl+r、ctrl+d，
  // F2 会落到 `_.handler?.(...)`；没有 handler 的话快捷键按下去没有任何反应。
  const start = explorer.indexOf("export function createMenuOptions(");
  assert.ok(start >= 0, "缺少 createMenuOptions");
  const end = explorer.indexOf("\n}", start);
  const factory = explorer.slice(start, end);
  assert.match(factory, /option\.id !== "rename"/, "只给重命名项挂 handler");
  assert.match(factory, /handler: \(/, "重命名项必须有 handler");
  assert.match(factory, /rename\(/, "handler 必须调用本页的重命名对话框");
  assert.match(explorer, /<Filemanager[^>]*menuOptions=\{contextMenu\}/, "Filemanager 必须使用带 handler 的菜单定义");
});

test("SVAR 自动附加的预览菜单项在样式里折叠", () => {
  assert.match(menuStyle, /\.wx-menu > \.wx-option:first-child\[data-id=":preview"\]/,
    "必须精确折叠菜单首项 data-id=\":preview\"");
  assert.match(menuStyle, /display: none/, "折叠规则必须真的隐藏该菜单项");
});

test("SVAR 工具栏自带的预览图标被隐藏，只保留视图切换", () => {
  assert.match(pageStyle, /\.wx-toolbar \.wx-preview-icon\s*\{\s*display: none;/,
    "工具栏上的 SVAR 预览图标必须隐藏");
  const toolbar = explorer.slice(explorer.indexOf('className="willow-explorer-actions"'), explorer.indexOf("<SearchInput"));
  assert.doesNotMatch(toolbar, /aria-label="预览所选文件"/, "工具栏不应再有预览图标按钮");
  assert.doesNotMatch(toolbar, /openPreview\(/, "工具栏不应直接调用预览");
});

test("工具栏「新建」下拉仍是主要创建入口，且与空白区右键同源", () => {
  const actions = explorer.slice(explorer.indexOf('className="willow-explorer-actions"'), explorer.indexOf("<SearchInput"));
  assert.match(actions, /willow-new-trigger/, "工具栏保留「新建」触发按钮");
  assert.doesNotMatch(actions, /aria-label="预览所选文件"/, "工具栏不再有预览图标按钮");

  // 创建菜单本体（工具栏「新建」的下拉）逐项核对。
  const newMenu = explorer.slice(explorer.indexOf("{newMenu ? ("), explorer.indexOf("{create ? ("));
  assert.ok(newMenu.length > 0, "找不到新建下拉的渲染块");
  assert.match(newMenu, /新建文件夹/, "新建下拉提供新建文件夹");
  assert.match(newMenu, /新建文本文档/, "新建下拉提供新建文本文档");
  const menuButtons = newMenu.match(/role="menuitem"/g) ?? [];
  assert.equal(menuButtons.length, 2, "新建下拉只应有两个创建项");
  // 与空白区右键共用 openCreate，避免两处默认命名/落库口径分叉。
  assert.equal((newMenu.match(/openCreate\("(directory|file)", newMenu\.path\)/g) ?? []).length, 2,
    "新建下拉两项都应走 openCreate");

  // 详情区不再承载创建/重命名/下载按钮，只有上下文主操作。
  const actionsStart = explorer.indexOf('className="willow-detail-actions"');
  // 只取操作容器本身，避免把紧随其后的提示文案当成按钮断言。
  const detail = explorer.slice(actionsStart, explorer.indexOf('className="willow-detail-hint"', actionsStart));
  assert.ok(detail.length > 0, "找不到详情区操作容器");
  assert.doesNotMatch(detail, /新建/, "详情区不应再放创建按钮");
  assert.doesNotMatch(detail, /重命名/, "详情区不应再放重命名按钮");
  assert.doesNotMatch(detail, /下载/, "详情区不应再放下载按钮");
  // 页面模式两个主操作（文件预览 / 目录打开），选择器模式多一个「选择此文件」。
  const detailButtons = detail.match(/<button/g) ?? [];
  assert.equal(detailButtons.length, 3, "详情区只保留预览、打开与选择三个上下文主操作");
  assert.match(detail, /预览/, "详情区保留文件的预览主操作");
  assert.match(detail, /打开/, "详情区保留目录的打开主操作");
  assert.match(detail, /选择此文件/, "选择器模式下详情区提供选择主操作");
});

test("空白区的提示文案与新行为一致，不再只说「新建在工具栏」", () => {
  const hint = explorer.slice(explorer.indexOf('<p className="willow-detail-hint">'), explorer.indexOf("</aside>"));
  assert.match(hint, /空白处右键/, "提示应说明空白区右键可新建");
});

test("双击仍打开项目共用查看器", () => {
  assert.match(explorer, /intercept\("open-file"/, "必须拦截 open-file 打开共用查看器");
  const openFile = explorer.slice(explorer.indexOf('intercept("open-file"'), explorer.indexOf('intercept("filter-files"'));
  assert.match(openFile, /openPreview\(/, "双击打开的文件应进入项目共用预览");
});

test("页面标题是「我的资源」，不再出现技术预览字样", () => {
  assert.match(page, /<WorkspaceHeader title="我的资源" \/>/, "页面标题应为「我的资源」");
  assert.doesNotMatch(page, /Willow 预览/, "页面标题不应再出现「Willow 预览」");
});
