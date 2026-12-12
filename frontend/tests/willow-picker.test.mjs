// 资源选择器（聊天附件「从我的资源选择」）的语义。
//
// 旧选择器有两条必须保住的规则：
//   1. 传 `select` 就是选择器模式，点文件选择并回调、不打开预览，点目录进入；
//   2. 直列文件没有台账 ID，选择前必须按路径登记（`/resources/by-path/file/link`），
//      否则聊天附件拿不到 `resource_id`，引用会断。
// 另外本轮新增一条：选择器里不能出现新建/上传/重命名/删除这类会改动资源库的入口。
//
// 这些行为分属 React 状态、拦截器回调和条件渲染三层，纯函数单测覆盖不到，
// 因此与 willow-context-menu.test.mjs 一样直接读源码断言。

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const explorer = readFileSync(new URL("../features/resources/willow/willow-explorer.tsx", import.meta.url), "utf8");
const attachments = readFileSync(new URL("../app/chat-attachments.tsx", import.meta.url), "utf8");
const page = readFileSync(new URL("../app/resources/page.tsx", import.meta.url), "utf8");
const redirect = readFileSync(new URL("../app/resource-willow/route.ts", import.meta.url), "utf8");

/** 取某个函数/常量的源码片段（到下一个顶层声明为止）。 */
function block(start, endMarker = "\n}") {
  const index = explorer.indexOf(start);
  assert.ok(index >= 0, `找不到 ${start}`);
  const end = explorer.indexOf(endMarker, index);
  assert.ok(end > index, `${start} 的定义不完整`);
  return explorer.slice(index, end + endMarker.length);
}

test("WillowExplorer 通过可选 select 进入选择器模式，页面不传", () => {
  assert.match(explorer, /export function WillowExplorer\(\{ select \}: \{ select\?: \(item: api\.ResourceFile\) => Promise<void> \} = \{\}\)/,
    "选择器入口是可选 select prop");
  assert.match(explorer, /const picking = Boolean\(select\)/, "以 select 是否存在判定选择器模式");
  // 页面不传 select：仍是完整资源页。
  assert.match(page, /<WillowExplorer \/>/, "正式资源页不传 select，是完整页面");
});

test("选择文件前按路径登记台账身份，再交给调用方", () => {
  const choose = block("const chooseFile = useCallback");
  // 直列文件没有台账 ID：必须先登记，不能直接把条目当 ResourceFile 交出去。
  assert.match(choose, /await api\.linkByPath\(entry\.path\)/, "选择前必须按路径登记");
  assert.match(choose, /await callback\(linked\)/, "登记的返回值必须交给调用方");
  assert.match(choose, /entry\.kind !== "file"/, "目录不走选择流程");
  // 登记与回调放在同一次 activate 里：失败要显示原因，而不是静默吞掉。
  assert.match(choose, /activate\(/, "登记/回调失败必须落到状态行");
});

test("双击文件在选择器里是选择，在页面里是预览", () => {
  const openFile = block('directory.intercept("open-file"', "\n      });");
  assert.match(openFile, /if \(picking\) \{[^}]*void chooseFile\(entry\)/, "选择器模式双击文件走选择");
  assert.match(openFile, /else openPreview\(entry\)/, "页面模式双击文件仍打开共用查看器");
  // 两种模式都不让 SVAR 打开它自带的预览面板。
  assert.match(openFile, /return false;/, "open-file 必须被拦截");
});

test("选择器不提供新建/上传/重命名/删除，页面保留全部动作", () => {
  const toolbar = explorer.slice(explorer.indexOf('className="willow-explorer-actions"'), explorer.indexOf("<SearchInput"));
  assert.match(toolbar, /\{picking \? null : <>\s*<button[\s\S]*?新建/, "新建/上传在选择器里隐藏");
  assert.match(toolbar, /\{picking \? null : <>\s*<Tooltip content="重命名（F2）">/, "重命名在选择器里隐藏");
  assert.match(toolbar, /aria-label="删除所选"[\s\S]*?<\/Tooltip>\s*<\/>\}/, "删除在选择器里隐藏");
  // 下载与刷新在选择器里保留：下载不改数据，刷新用来同步别人刚上传的文件。
  assert.match(toolbar, /aria-label="下载所选"/, "下载保留");
  assert.match(toolbar, /aria-label="刷新资源"/, "刷新保留");
});

test("选择器的右键菜单只留下载", () => {
  const picker = block("export const pickerMenuOptions", "\n};");
  assert.match(picker, /mode === "file"/, "只有文件给菜单项");
  assert.match(picker, /id: "download"/, "保留下载");
  for (const id of ["rename", "delete", "copy", "move", "paste", "new-folder", "new-file"]) {
    assert.doesNotMatch(picker, new RegExp(`id: "${id}"`), `选择器菜单不应出现 ${id}`);
  }
  assert.match(picker, /return \[\];/, "非文件场景返回空数组（lib 会对返回值调用 .map）");
  // 组件必须真的按模式切换菜单工厂。
  assert.match(explorer, /picking\s*\?\s*pickerMenuOptions\s*:\s*createMenuOptions\(/, "选择器模式换用 pickerMenuOptions");
});

test("聊天附件改用新选择器，回调签名保持一致", () => {
  assert.match(attachments, /import \{ WillowExplorer \} from "\.\.\/features\/resources\/willow\/willow-explorer"/,
    "附件面板使用新选择器");
  assert.doesNotMatch(attachments, /from "\.\/resource-library"/, "不再引入旧资源库组件");
  assert.match(attachments, /<WillowExplorer select=\{async item => \{ await select\(item\); setOpen\(false\); setLibrary\(false\); \}\} \/>/,
    "选择成功后关闭弹窗，与旧行为一致");
  // 附件仍按资源 ID 去重与建立引用，签名必须还能收到完整 ResourceFile。
  assert.match(attachments, /select: \(item: ResourceFile\) => Promise<void>/, "回调签名保持");
  // 选择结果仍走同一套附件建立流程（按资源 ID 去重 + POST /resources/{id}/attachment）。
  const workspace = readFileSync(new URL("../app/chat-workspace.tsx", import.meta.url), "utf8");
  assert.match(workspace, /attachments\.selectResource\(item,/, "调用方仍按资源条目处理");
  assert.match(attachments, /`\/resources\/\$\{item\.id\}\/attachment`/, "仍按资源 ID 建立附件引用");
});

test("旧组件保留但不再被任何生产代码引用", () => {
  assert.doesNotMatch(page, /resource-library"|ResourceLibrary/, "正式资源页不再使用旧组件");
  assert.match(page, /WillowExplorer/, "正式资源页渲染新页面");
});

test("旧的 /resource-willow 保留路径并 307 到 /resources，查询串原样带过去", () => {
  // 必须是真正的 HTTP 307：页面里的 redirect() 会被布局的 Suspense 包成客户端跳转，
  // 先下发 200 和加载壳再换地址，旧链接会闪一下。
  assert.match(redirect, /export function GET\(request: Request\)/, "用路由处理器直接回 307");
  assert.match(redirect, /status: 307/, "返回 307");
  assert.match(redirect, /Location: `\/resources\$\{search\}`/, "保留 ?path=/?q=/?file=");
  // 必须是相对地址：拼绝对地址会把 127.0.0.1 的访客送到 localhost，跨域白名单按来源
  // 精确匹配，主机名一变所有接口都会被判成未登录。
  assert.doesNotMatch(redirect, /new URL\(`\/resources/, "跳转目标不能拼成绝对地址");
  assert.doesNotMatch(redirect, /<WillowExplorer|WorkspaceShell/, "转发路由不渲染界面");
});
