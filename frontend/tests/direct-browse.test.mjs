import test from "node:test";
import assert from "node:assert/strict";
import {
  advanceCursor, browseEndpoint, browseGroup, collectBrowseRows, continuation, countText, mergeByPath,
  pageMode, statusText, trackCursors, usedCursor,
} from "../features/resources/direct-browse.ts";

const base = { direct: true, path: "资料", query: "", source: "", sort: "name", select: false };

test("普通目录浏览带 view=oss，其余组合保持原有台账语义", () => {
  const plain = browseEndpoint(base, {});
  assert.match(plain, /view=oss/);
  assert.match(plain, /path=%E8%B5%84%E6%96%99/);
  assert.match(plain, /sort=name/);
  // 搜索、来源、非名称排序任一存在都不应再走直列。
  for (const target of [{ ...base, direct: false, query: "报表" }, { ...base, direct: false, source: "chat_upload" },
    { ...base, direct: false, sort: "updated_at" }]) {
    assert.doesNotMatch(browseEndpoint(target, {}), /view=oss/);
  }
});

test("选择器只调用平面文件入口，不受直列与筛选组合影响", () => {
  const target = { ...base, select: true, direct: false };
  const endpoint = browseEndpoint(target, { offset: 200 });
  assert.ok(endpoint.startsWith("/resources?"), endpoint);
  assert.match(endpoint, /offset=200/);
  assert.doesNotMatch(endpoint, /view=oss|cursor=/);
});

test("续页只带游标、不带 offset，避免两套语义各截一次", () => {
  const endpoint = browseEndpoint(base, { mode: "oss", cursor: "abc", offset: 100 });
  assert.match(endpoint, /cursor=abc/);
  assert.doesNotMatch(endpoint, /offset=/);
  // 台账目标（含服务端回退）继续用 offset。
  const ledger = browseEndpoint({ ...base, direct: false }, { mode: "legacy", offset: 40 });
  assert.match(ledger, /offset=40/);
  assert.doesNotMatch(ledger, /cursor=/);
});

test("分页方式以服务端实际返回为准：回退台账时发 offset 而不是空游标", () => {
  // 只有明确声明 mode: "oss" 才算 OSS；其余（含省略 mode 的台账回退）一律台账分页。
  assert.equal(pageMode({ mode: "oss" }), "oss");
  assert.equal(pageMode({}), "legacy");
  assert.equal(pageMode({ mode: undefined }), "legacy");
  assert.equal(pageMode({ mode: "filesystem" }), "legacy");

  // 请求意图是直列（带 view=oss），但服务端回退成台账：续页必须用 offset。
  const fallback = browseEndpoint(base, { mode: "legacy", offset: 100 });
  assert.match(fallback, /view=oss/);
  assert.match(fallback, /offset=100/);
  assert.doesNotMatch(fallback, /cursor=/);
  // 同一目标真正走 OSS 时才是游标。
  const directPage = browseEndpoint(base, { mode: "oss", cursor: "c1" });
  assert.match(directPage, /cursor=c1/);
  assert.doesNotMatch(directPage, /offset=/);
  // 第一页不带任何续页方式（offset=0），由服务端决定实际模式。
  const first = browseEndpoint(base, {});
  assert.match(first, /offset=0/);
  assert.doesNotMatch(first, /cursor=/);
});

test("OSS 续页缺游标时退化为第一页，绝不发空游标", () => {
  const endpoint = browseEndpoint(base, { mode: "oss", cursor: null });
  assert.doesNotMatch(endpoint, /cursor=/);
  assert.match(endpoint, /offset=0/);
});

test("游标缺失或重复签发都判为不可续页，不退回 offset 猜测", () => {
  assert.equal(continuation(false, null, new Set()).ok, true);
  const missing = continuation(true, null, new Set());
  assert.equal(missing.ok, false);
  assert.match(missing.reason, /刷新后重试/);
  const loop = continuation(true, "same", new Set(["same"]));
  assert.equal(loop.ok, false);
  assert.match(loop.reason, /刷新后重试/);
  const fresh = continuation(true, "next", new Set(["same"]));
  assert.equal(fresh.ok, true);
  assert.equal(fresh.cursor, "next");
});

test("游标历史跨页累计，逐页新建集合检测不到循环", () => {
  let track = trackCursors(null, "dir\u0000资料");
  // 第一页：服务端签发 c1。
  const page1 = advanceCursor(track, null, true, "c1");
  assert.equal(page1.ok, true);
  assert.equal(page1.cursor, "c1");
  track = page1.track;
  // 用过 c1 后历史里才有它；这正是「逐页新建集合」会丢掉的状态。
  const page2 = advanceCursor(track, "c1", true, "c2");
  assert.equal(page2.ok, true);
  assert.equal(usedCursor(page2.track, "c1"), true);
  track = page2.track;
  // 服务端又把 c1 当下一页签发：翻页没有前进，必须判失败而不是无限加载同一批内容。
  const loop = advanceCursor(track, "c2", true, "c1");
  assert.equal(loop.ok, false);
  assert.match(loop.reason, /刷新后重试/);
  // 已用过的游标再次作为请求游标也要被拦住。
  assert.equal(advanceCursor(track, "c1", true, "c3").ok, false);
});

test("切换目录或回到第一页时游标历史重置，同一目录则延续", () => {
  let track = trackCursors(null, "dir\u0000A");
  assert.equal(track.group, "dir\u0000A");
  track = advanceCursor(track, "c1", true, "c2").track;
  assert.equal(usedCursor(track, "c1"), true);
  // 同一目录延续：返回同一个历史对象，累计不丢。
  assert.equal(trackCursors(track, "dir\u0000A"), track);
  assert.equal(usedCursor(trackCursors(track, "dir\u0000A"), "c1"), true);
  // 换目录：历史清空，旧游标不再算「用过」。
  const other = trackCursors(track, "dir\u0000B");
  assert.equal(other.group, "dir\u0000B");
  assert.equal(usedCursor(other, "c1"), false);
  // 回到第一页（传 null）同样从空历史开始。
  assert.equal(usedCursor(trackCursors(null, "dir\u0000A"), "c1"), false);
});

test("普通加载与全选共用严格游标判断，缺游标的未完页不算末页", () => {
  const track = trackCursors(null, "dir\u0000A");
  const done = advanceCursor(track, null, false, "ignored");
  assert.equal(done.ok, true);
  assert.equal(done.cursor, null);
  for (const next of [null, "", " "]) {
    const missing = advanceCursor(track, null, true, next);
    assert.equal(missing.ok, false);
    assert.match(missing.reason, /刷新后重试/);
  }
});

test("游标被判无效时不修改历史，已加载结果可原样保留", () => {
  const track = advanceCursor(trackCursors(null, "dir\u0000A"), "c1", true, "c2").track;
  const before = [...track.used];
  // 循环：下一页又回到已用过的 c1。
  const loop = advanceCursor(track, "c2", true, "c1");
  assert.equal(loop.ok, false);
  // 失败分支不得写入历史：调用方保留原列表与历史即可继续展示已加载内容。
  assert.deepEqual([...track.used], before);
  assert.equal(track.group, "dir\u0000A");
  // 成功分支返回新对象，不原地修改旧历史（便于过期响应安全丢弃）。
  const next = advanceCursor(track, "c2", true, "c3");
  assert.equal(next.ok, true);
  assert.notEqual(next.track, track);
  assert.deepEqual([...track.used], before);
  assert.equal(usedCursor(next.track, "c3"), false);
});

test("续页按路径去重，对象变动导致的重复行只保留首次出现", () => {
  const previous = [{ path: "a" }, { path: "b" }];
  const rows = [{ path: "b" }, { path: "c" }];
  assert.deepEqual(mergeByPath(previous, rows), [{ path: "a" }, { path: "b" }, { path: "c" }]);
  assert.deepEqual(mergeByPath([], rows), rows);
  assert.deepEqual(mergeByPath(previous, []), previous);
});

test("直列跨页保持服务端键序追加，客户端不做页间搬动", () => {
  // 服务端按对象键顺序翻页；后续页只会追加在末尾，已显示内容不会被插到中间。
  const page1 = [{ name: "a", path: "a" }, { name: "b", path: "b" }, { name: "z", path: "z" }];
  const page2 = [{ name: "c", path: "c" }, { name: "d", path: "d" }];
  const merged = mergeByPath(page1, page2);
  // 顺序严格等于「先到的页在前」，与键序一致，不按名称重排成 a,b,c,d,z。
  assert.deepEqual(merged.map(item => item.name), ["a", "b", "z", "c", "d"]);
  // 追加不会改动已显示内容的位置：前 3 项与第一页完全一致。
  assert.deepEqual(merged.slice(0, 3), page1);
});

test("直列没有总数时只报真实已加载数量，不编造总数", () => {
  assert.equal(statusText(true, null, 0, false), "正在加载…");
  assert.equal(statusText(false, null, 30, true), "已加载 30 个项目");
  assert.equal(statusText(false, null, 30, false), "30 个项目");
  // 台账目标仍显示服务端总数，并区分已加载数量。
  assert.equal(statusText(false, 120, 30, true), "120 个项目 · 已加载 30");
  assert.equal(statusText(false, 120, 120, false), "120 个项目");
  assert.equal(countText(null, 30), "30 项");
  assert.equal(countText(120, 30), "120 项");
});

test("续页拼接范围按结果集合隔离，目录/搜索/排序变化都不延续旧分页", () => {
  // 搜索词、来源、排序任一变化都会产生一份新列表，旧分页位置不能沿用。
  for (const changed of [{ query: "x" }, { source: "chat_upload" }, { sort: "type" }, { sort: "updated_at" }]) {
    assert.notEqual(browseGroup(base), browseGroup({ ...base, ...changed }), JSON.stringify(changed));
  }
  assert.notEqual(browseGroup(base), browseGroup({ ...base, path: "资料/子目录" }));
  // 同一份结果集合内保持不变，才能在续页时拼进同一列表。
  assert.equal(browseGroup(base), browseGroup({ ...base }));
  assert.notEqual(browseGroup(base, "account-a"), browseGroup(base, "account-b"));
  assert.notEqual(browseGroup({ ...base, select: true }, "account-a"), browseGroup({ ...base, select: true }, "account-b"));
  // 选择器另成一份集合，且同样跟随搜索/来源变化。
  const picker = browseGroup({ ...base, select: true });
  assert.notEqual(picker, browseGroup(base));
  assert.match(picker, /^picker/);
  assert.notEqual(picker, browseGroup({ ...base, select: true, query: "x" }));
  assert.notEqual(picker, browseGroup({ ...base, select: true, source: "chat_upload" }));
  // 选择器不受排序影响（平面文件清单本身不带排序）。
  assert.equal(picker, browseGroup({ ...base, select: true, sort: "updated_at" }));
});

test("切换搜索/排序后旧下一页不再拼接，首屏刷新同样重来", () => {
  // 模拟组件里的续页判定：只有「同一结果集合 + 已知实际分页方式」才允许续页。
  const resuming = (target, loadedGroup, mode, append) =>
    append && loadedGroup === browseGroup(target) && mode !== null;
  const dir = browseGroup(base);
  assert.equal(resuming(base, dir, "oss", true), true);
  assert.equal(resuming({ ...base, query: "x" }, dir, "oss", true), false);
  assert.equal(resuming({ ...base, sort: "updated_at" }, dir, "oss", true), false);
  assert.equal(resuming(base, dir, "legacy", true), true);
  // 首屏刷新后分页方式被清空，此时点「继续加载」也不得拼接旧页。
  assert.equal(resuming(base, dir, null, true), false);
  // 非续页动作本来就不走拼接。
  assert.equal(resuming(base, dir, "oss", false), false);
});

test("服务端回退台账时连续翻页只用 offset，全程不需要游标", () => {
  // 模拟组件：首页带 view=oss 表达意图，服务端回退（响应无 mode）。
  const first = { items: [{ path: "a" }, { path: "b" }], has_more: true, total: 4 };
  const mode = pageMode(first);
  assert.equal(mode, "legacy");
  // 回退响应没有 next_cursor，这一事实不能被误读成「游标丢了」。
  assert.equal(first.next_cursor, undefined);
  assert.equal(continuation(first.has_more, first.next_cursor ?? null, new Set()).ok, false);

  // 第二页按已加载数量发 offset，而不是去要游标。
  const second = browseEndpoint(base, { mode, offset: first.items.length });
  assert.match(second, /view=oss/);
  assert.match(second, /offset=2/);
  assert.doesNotMatch(second, /cursor=/);

  // 第二页仍是台账：继续用 offset，直到服务端说没有下一页。
  const page2 = { items: [{ path: "c" }, { path: "d" }], has_more: false, total: 4 };
  assert.equal(pageMode(page2), "legacy");
  assert.equal(page2.has_more, false);
  // 两页拼起来正好是完整列表，且没有重复。
  assert.deepEqual(mergeByPath(first.items, page2.items).map(item => item.path), ["a", "b", "c", "d"]);
});

const emptyBrowse = () => ({ rows: [], mode: null, hasMore: false, cursor: null, track: trackCursors(null, browseGroup(base)) });

test("全选跨过没有可见行的 OSS 页，按有效游标继续直到末页", async () => {
  const first = advanceCursor(emptyBrowse().track, null, true, "c1");
  const current = { rows: [{ path: "before" }], mode: "oss", hasMore: true, cursor: first.cursor, track: first.track };
  const requested = [];
  const result = await collectBrowseRows(base, current, async endpoint => {
    const cursor = new URLSearchParams(endpoint.split("?")[1]).get("cursor");
    requested.push(cursor);
    if (cursor === "c1") return { mode: "oss", items: [], has_more: true, next_cursor: "c2" };
    assert.equal(cursor, "c2");
    return { mode: "oss", items: [{ path: "after" }], has_more: false };
  }, new AbortController().signal);
  assert.deepEqual(requested, ["c1", "c2"]);
  assert.deepEqual(result.rows.map(item => item.path), ["before", "after"]);
});

test("全选不会采用普通加载因坏游标截断的部分列表", async () => {
  const current = { ...emptyBrowse(), rows: [{ path: "partial" }], mode: "oss", hasMore: true };
  await assert.rejects(collectBrowseRows(base, current, async () => {
    assert.fail("没有有效游标时不允许发出续页请求");
  }, new AbortController().signal), /刷新后重试/);
});

test("全选接受台账空末页，但拒绝仍声称有后页的空页", async () => {
  const target = { ...base, query: "不存在", direct: false };
  const run = has_more => collectBrowseRows(target, emptyBrowse(), async () => ({ items: [], has_more }), new AbortController().signal);
  assert.deepEqual((await run(false)).rows, []);
  await assert.rejects(run(true), /刷新后重试/);
});

test("全选被结果集合切换或刷新取消后，迟到的请求不会产生结果或再次翻页", async () => {
  const controller = new AbortController();
  let finish;
  const pending = new Promise(resolve => { finish = resolve; });
  let requests = 0;
  const selected = collectBrowseRows(base, emptyBrowse(), async (_endpoint, signal) => {
    assert.equal(signal, controller.signal);
    requests++;
    return pending;
  }, controller.signal);
  controller.abort();
  finish({ mode: "oss", items: [{ path: "old" }], has_more: true, next_cursor: "c1" });
  await assert.rejects(selected, { name: "AbortError" });
  assert.equal(requests, 1);
});
