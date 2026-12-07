import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { browseEndpoint } from "../features/resources/direct-browse.ts";

// 被测模块按 Next 约定用无扩展名的相对导入引用 direct-browse；Node 的 ESM 解析器
// 要求显式扩展名。这里只给本测试进程补上 .ts，不改产品代码、tsconfig 或其他测试。
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (/^\.{1,2}\//.test(specifier) && !/\.(?:[cm]?[jt]sx?)$/.test(specifier)) {
      return nextResolve(`${specifier}.ts`, context);
    }
    return nextResolve(specifier, context);
  },
});

const {
  FULL_LAYER_PAGE_SIZE, sortDirectoryListing, sortResourcesByTypeAndName,
} = await import("../features/resources/resource-default-sort.ts");

const names = rows => rows.map(row => row.name);
const file = (name, content_type) => ({ kind: "file", name, path: name, ...(content_type === undefined ? {} : { content_type }) });
const directory = name => ({ kind: "directory", name, path: name });

const defaultTarget = { direct: true, path: "资料", query: "", source: "", sort: "type", select: false };

/** 按脚本返回响应，并记录每次请求的端点与信号。 */
function scriptedPages(pages) {
  const calls = [];
  const fetchPage = async (endpoint, signal) => {
    calls.push({ endpoint, signal });
    if (!pages.length) throw new Error(`收到多余的浏览请求：${endpoint}`);
    const page = pages.shift();
    return typeof page === "function" ? page(endpoint, signal) : page;
  };
  return { fetchPage, calls };
}

const params = endpoint => new URLSearchParams(endpoint.split("?")[1] || "");

test("默认排序：文件夹在前，目录和文件都按名称自然升序", () => {
  const rows = [file("a10.pdf"), directory("资料10"), file("file10.txt"), directory("Assets"),
    file("file2.txt"), directory("资料2"), directory("资料a")];
  // 文件先按类型分组（pdf < txt），组内再按名称自然升序（file2 在 file10 前）。
  assert.deepEqual(names(sortResourcesByTypeAndName(rows)), [
    "Assets", "资料2", "资料10", "资料a",
    "a10.pdf", "file2.txt", "file10.txt",
  ]);
});

test("文件按扩展名分组，组内名称自然升序", () => {
  const rows = [file("a10.pdf"), file("a2.pdf"), file("notes.md"), file("z.txt"), file("Alpha.PDF")];
  // 分组按扩展名自然升序（md < pdf < txt），组内 a2 < a10 < Alpha。
  assert.deepEqual(names(sortResourcesByTypeAndName(rows)), [
    "notes.md", "a2.pdf", "a10.pdf", "Alpha.PDF", "z.txt",
  ]);
});

test("扩展名大小写不敏感；无扩展时回落 MIME，MIME 也没有的文件排在最后", () => {
  const rows = [
    file("Report.PDF", "application/pdf"),
    file("Second.PdF", "application/pdf"),
    file("cover", "image/PNG; charset=binary"),
    file("notes", "text/plain"),
    file("mystery"),
    file("empty", ""),
  ];
  assert.deepEqual(names(sortResourcesByTypeAndName(rows)), [
    "cover", "Report.PDF", "Second.PdF", "notes", "empty", "mystery",
  ]);
});

test("同组同名按路径稳定兜底，大小写只影响兜底顺序", () => {
  const rows = [
    { kind: "file", name: "同名.pdf", path: "b/同名.pdf" },
    { kind: "file", name: "同名.pdf", path: "a/同名.pdf" },
    { kind: "file", name: "Beta.pdf", path: "Beta.pdf" },
    { kind: "file", name: "beta.PDF", path: "beta.PDF" },
  ];
  assert.deepEqual(sortResourcesByTypeAndName(rows).map(row => row.path), [
    "Beta.pdf", "beta.PDF", "a/同名.pdf", "b/同名.pdf",
  ]);
});

test("排序返回新数组、不改入参，行对象保持原引用", () => {
  const rows = Object.freeze([file("b.pdf"), directory("A"), file("c.md")]);
  const sorted = sortResourcesByTypeAndName(rows);
  assert.notEqual(sorted, rows);
  assert.deepEqual(names(rows), ["b.pdf", "A", "c.md"]);
  assert.deepEqual(names(sorted), ["A", "c.md", "b.pdf"]);
  assert.equal(sorted[0], rows[1]);
  assert.equal(sorted[1], rows[2]);
});

test("无法归类的文件排在已知类型之后，并按名称排序", () => {
  const rows = [file("zeta"), file("docs.md"), file("alpha", "")];
  assert.deepEqual(names(sortResourcesByTypeAndName(rows)), ["docs.md", "alpha", "zeta"]);
});

test("默认类型视图收齐 OSS 整层后全局排序，整层请求使用最大页大小", async () => {
  const breadcrumbs = [{ name: "我的资源", path: "" }, { name: "资料", path: "资料" }];
  const { fetchPage, calls } = scriptedPages([
    { mode: "oss", items: [file("报告.pdf"), directory("子目录")], has_more: true, next_cursor: "c1", breadcrumbs },
    { mode: "oss", items: [file("说明.md"), file("数据.csv")], has_more: false },
  ]);
  const controller = new AbortController();
  const outcome = await sortDirectoryListing(defaultTarget, fetchPage, controller.signal);
  assert.equal(outcome.mode, "oss");
  // 文件夹来自第一页，却排在最前；文件跨页按类型重新归并。
  assert.deepEqual(names(outcome.rows), ["子目录", "数据.csv", "说明.md", "报告.pdf"]);
  assert.deepEqual(outcome.breadcrumbs, breadcrumbs);
  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.equal(call.signal, controller.signal);
    const query = params(call.endpoint);
    assert.equal(query.get("sort"), "type");
    assert.equal(query.get("view"), "oss");
    assert.equal(query.get("limit"), String(FULL_LAYER_PAGE_SIZE));
    // 只读当前层：翻页过程中路径不变成子目录，也不递归。
    assert.equal(query.get("path"), "资料");
  }
  assert.equal(params(calls[0].endpoint).get("cursor"), null);
  assert.equal(params(calls[0].endpoint).get("offset"), "0");
  assert.equal(params(calls[1].endpoint).get("cursor"), "c1");
});

test("空的 OSS 中间页按有效游标继续，不提前结束也不丢后续行", async () => {
  const { fetchPage, calls } = scriptedPages([
    { mode: "oss", items: [directory("A")], has_more: true, next_cursor: "c1" },
    { mode: "oss", items: [], has_more: true, next_cursor: "c2" },
    { mode: "oss", items: [file("x.md")], has_more: false },
  ]);
  const outcome = await sortDirectoryListing(defaultTarget, fetchPage, new AbortController().signal);
  assert.deepEqual(names(outcome.rows), ["A", "x.md"]);
  assert.deepEqual(calls.map(call => params(call.endpoint).get("cursor")), [null, "c1", "c2"]);
});

test("has_more 却缺有效游标时报刷新，不把截断结果当完整", async () => {
  for (const next_cursor of [undefined, null, "", "   "]) {
    const { fetchPage, calls } = scriptedPages([
      { mode: "oss", items: [file("a.pdf")], has_more: true, next_cursor },
    ]);
    await assert.rejects(
      sortDirectoryListing(defaultTarget, fetchPage, new AbortController().signal),
      /刷新后重试/,
      String(next_cursor),
    );
    assert.equal(calls.length, 1, String(next_cursor));
  }
});

test("重复游标会被拦住，不会无限翻同一页", async () => {
  const { fetchPage, calls } = scriptedPages([
    { mode: "oss", items: [file("a.pdf")], has_more: true, next_cursor: "c1" },
    { mode: "oss", items: [file("b.pdf")], has_more: true, next_cursor: "c1" },
  ]);
  await assert.rejects(sortDirectoryListing(defaultTarget, fetchPage, new AbortController().signal), /刷新后重试/);
  assert.equal(calls.length, 2);
});

test("翻页途中分页方式改变时报刷新，不混用两套分页", async () => {
  const { fetchPage, calls } = scriptedPages([
    { mode: "oss", items: [file("a.pdf")], has_more: true, next_cursor: "c1" },
    { mode: "legacy", items: [file("b.pdf")], has_more: true, next_cursor: "c2" },
  ]);
  await assert.rejects(sortDirectoryListing(defaultTarget, fetchPage, new AbortController().signal), /刷新后重试/);
  assert.equal(calls.length, 2);
});

test("首响应回退台账时返回已有首页，不重复对账或抓完整层", async () => {
  const { fetchPage, calls } = scriptedPages([
    { items: [file("a.pdf"), directory("子目录")], has_more: true, total: 240 },
  ]);
  const outcome = await sortDirectoryListing(defaultTarget, fetchPage, new AbortController().signal);
  assert.equal(outcome.mode, "legacy");
  assert.equal(outcome.rows, undefined);
  assert.equal(calls.length, 1);
  assert.equal(outcome.page.total, 240);
  assert.equal(outcome.page.items.length, 2);
  assert.equal(params(calls[0].endpoint).get("sort"), "type");
  const ledger = browseEndpoint({ ...defaultTarget, direct: false }, { mode: "legacy", offset: 2 });
  assert.match(ledger, /sort=type/);
  assert.match(ledger, /offset=2/);
  assert.doesNotMatch(ledger, /view=oss|cursor=/);
});

test("搜索、来源、选择器、非类型排序或未声明直列时 helper 不接管", async () => {
  let called = false;
  const fetchPage = async () => { called = true; throw new Error("不应发出请求"); };
  const ineligible = [
    { ...defaultTarget, direct: false },
    { ...defaultTarget, query: "报表" },
    { ...defaultTarget, source: "chat_upload" },
    { ...defaultTarget, select: true },
    { ...defaultTarget, sort: "name" },
    { ...defaultTarget, sort: "updated_at" },
  ];
  for (const target of ineligible) {
    assert.equal(await sortDirectoryListing(target, fetchPage, new AbortController().signal), null, JSON.stringify(target));
  }
  assert.equal(called, false);
});

test("空白搜索词不算搜索，仍按默认类型视图接管", async () => {
  const { fetchPage } = scriptedPages([{ mode: "oss", items: [file("a.md")], has_more: false }]);
  const outcome = await sortDirectoryListing(
    { ...defaultTarget, query: "   " }, fetchPage, new AbortController().signal,
  );
  assert.equal(outcome.mode, "oss");
  assert.deepEqual(names(outcome.rows), ["a.md"]);
});

test("信号已取消时不发请求", async () => {
  const controller = new AbortController();
  controller.abort();
  let called = false;
  const fetchPage = async () => { called = true; return { items: [], has_more: false }; };
  await assert.rejects(
    sortDirectoryListing(defaultTarget, fetchPage, controller.signal),
    { name: "AbortError" },
  );
  assert.equal(called, false);
});

test("收集途中取消：迟到的响应不产生结果也不再翻页", async () => {
  const controller = new AbortController();
  let calls = 0, release;
  const fetchPage = async () => {
    calls++;
    if (calls === 1) return { mode: "oss", items: [directory("A")], has_more: true, next_cursor: "c1" };
    return new Promise(resolve => {
      release = () => resolve({ mode: "oss", items: [file("b.md")], has_more: false });
    });
  };
  const pending = sortDirectoryListing(defaultTarget, fetchPage, controller.signal);
  while (calls < 2) await new Promise(resolve => setImmediate(resolve));
  controller.abort();
  release();
  await assert.rejects(pending, { name: "AbortError" });
  assert.equal(calls, 2);
});

test("跨页类型夹杂：后一页的文件夹排到最前，文件按类型跨页归并", async () => {
  const { fetchPage } = scriptedPages([
    { mode: "oss", items: [file("报告.pdf"), file("说明.md")], has_more: true, next_cursor: "c1" },
    { mode: "oss", items: [directory("子目录"), file("数据.csv")], has_more: false },
  ]);
  const outcome = await sortDirectoryListing(defaultTarget, fetchPage, new AbortController().signal);
  assert.deepEqual(names(outcome.rows), ["子目录", "数据.csv", "说明.md", "报告.pdf"]);
});
