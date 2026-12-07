import assert from "node:assert/strict";
import test from "node:test";
import { registerHooks } from "node:module";

// 应用源码沿用无扩展名的相对导入；Node 直接运行 .ts 时按 ESM 规则需要补上扩展名。
registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
    } catch (error) {
      if (specifier.startsWith(".") && !/\.[a-z]+$/i.test(specifier)) {
        return nextResolve(`${specifier}.ts`, context);
      }
      throw error;
    }
  },
});

const {
  DESTINATION_AUTO_PAGES,
  acceptDestinationLevel,
  destinationBlocker,
  destinationBlockerText,
  destinationCrumbs,
  destinationParent,
  destinationRows,
  destinationTarget,
  initialDestinationLevel,
  loadDestinationLevel,
  nextDestinationPage,
} = await import("../features/resources/resource-destination.ts");
const { BROWSE_REFRESH_NEEDED, browseEndpoint } = await import("../features/resources/direct-browse.ts");

const signal = () => new AbortController().signal;
const folder = (path, name = path.split("/").pop()) => ({ kind: "directory", path, name });
const file = path => ({ kind: "file", path, name: path.split("/").pop() });

test("面包屑与上级目录直接基于服务端路径生成，不 trim 或归一化", () => {
  assert.deepEqual(destinationCrumbs(""), [{ name: "我的资源", path: "" }]);
  assert.deepEqual(destinationCrumbs("资料/子"), [
    { name: "我的资源", path: "" },
    { name: "资料", path: "资料" },
    { name: "子", path: "资料/子" },
  ]);
  // 末尾空格属于名称本身，不能被裁掉。
  assert.deepEqual(destinationCrumbs("资料/子 "), [
    { name: "我的资源", path: "" },
    { name: "资料", path: "资料" },
    { name: "子 ", path: "资料/子 " },
  ]);
  assert.equal(destinationParent(""), "");
  assert.equal(destinationParent("资料"), "");
  assert.equal(destinationParent("资料/子 "), "资料");
});

test("目的地只请求 OSS 名称升序单层目录，路径原样交给服务端", () => {
  assert.deepEqual(destinationTarget("资料/子 "), {
    direct: true,
    path: "资料/子 ",
    query: "",
    source: "",
    sort: "name",
    select: false,
  });
  const level = initialDestinationLevel("资料/子 ");
  assert.equal(level.path, "资料/子 ");
  // 字面 %2F 是目录名的一部分，不能被解码成层级分隔符。
  assert.equal(initialDestinationLevel("资料%2F子").path, "资料%2F子");
  // 分解形式的 Unicode 不能被 NFC 合成成另一个目录名。
  assert.equal(initialDestinationLevel("资料/e\u0301").path, "资料/e\u0301");
  assert.deepEqual(level.rows, []);
  assert.equal(level.mode, null);
  assert.equal(level.hasMore, false);
  assert.equal(level.loaded, 0);
  assert.ok(level.track.group);
});

test("请求只在传输层做 URL 编码，字面 %2F 不会被二次解码成路径分隔符", () => {
  const endpoint = browseEndpoint(destinationTarget("资料%2F子"), {});
  // 原路径里的 % 被编码成 %25，服务端收到后仍是目录名「资料%2F子」。
  assert.match(endpoint, /path=%E8%B5%84%E6%96%99%252F%E5%AD%90/);
  assert.doesNotMatch(endpoint, /path=%E8%B5%84%E6%96%99%2F%E5%AD%90&/);
});

test("子目录过滤丢弃文件与空路径，原样保留服务端路径和名称", () => {
  assert.deepEqual(destinationRows(), []);
  assert.deepEqual(destinationRows([
    folder("资料/B", "B"),
    file("资料/a.txt"),
    { kind: "directory", path: "资料/我的资源" },
    { kind: "directory", path: "" },
    { kind: "directory", path: "资料/子 ", name: "子 " },
    { kind: "directory", path: "资料%2F子", name: "字面%2F" },
    folder("资料/A", "A"),
  ]), [
    { name: "B", path: "资料/B" },
    { name: "我的资源", path: "资料/我的资源" },
    { name: "子 ", path: "资料/子 " },
    { name: "字面%2F", path: "资料%2F子" },
    { name: "A", path: "资料/A" },
  ]);
});

test("按原始路径段比较自身与后代，不做 trim/解码/分隔符转换", () => {
  assert.equal(destinationBlocker("", ["资料"]), null);
  assert.equal(destinationBlocker("资料", ["资料"]), "selected");
  assert.equal(destinationBlocker("资料/子", ["资料"]), "inside-selected");
  assert.equal(destinationBlocker("资料/子/孙", ["资料/子"]), "inside-selected");
  assert.equal(destinationBlocker("资料2", ["资料"]), null);
  assert.equal(destinationBlocker("资料", ["资料/子"]), null);
  assert.equal(destinationBlocker("资料", []), null);
  assert.equal(destinationBlocker("", [""]), "root-selected");
  assert.equal(destinationBlocker("资料/子", [""]), "root-selected");
  // 末尾空格是另一个目录名，不能当成上级路径的后代。
  assert.equal(destinationBlocker("资料/子 ", ["资料/子"]), null);
  // 字面 %2F 是名称的一部分，不解码成层级。
  assert.equal(destinationBlocker("资料%2F子", ["资料"]), null);
  assert.equal(destinationBlocker("资料/子", ["资料%2F子"]), null);
  // 反斜杠不是后端路径分隔符，不做转换。
  assert.equal(destinationBlocker("资料\\子", ["资料"]), null);
});

test("禁止原因文案区分复制与移动，并指出返回上级", () => {
  assert.match(destinationBlockerText("selected", "copy"), /复制/);
  assert.match(destinationBlockerText("selected", "cut"), /移动/);
  assert.match(destinationBlockerText("selected", "cut"), /本身/);
  assert.match(destinationBlockerText("inside-selected", "copy"), /返回上级/);
  assert.match(destinationBlockerText("root-selected", "cut"), /资源库/);
});

test("续页参数严格跟随服务端实际分页方式", () => {
  const first = initialDestinationLevel("资料");
  assert.deepEqual(nextDestinationPage(first), { ok: true, page: {} });

  const oss = { ...first, mode: "oss", cursor: "c1", hasMore: true };
  assert.deepEqual(nextDestinationPage(oss), { ok: true, page: { mode: "oss", cursor: "c1" } });
  assert.equal(nextDestinationPage({ ...oss, cursor: null }).ok, false);
  assert.match(nextDestinationPage({ ...oss, cursor: null }).reason, /刷新后重试/);
  const used = { ...oss, track: { group: oss.track.group, used: new Set(["c1"]) } };
  assert.equal(nextDestinationPage(used).ok, false);

  const legacy = { ...first, mode: "legacy", loaded: 5 };
  assert.deepEqual(nextDestinationPage(legacy), { ok: true, page: { mode: "legacy", offset: 5 } });
});

test("OSS 页按游标推进并合并文件夹，重复路径只保留一次", () => {
  const level = initialDestinationLevel("资料");
  const first = acceptDestinationLevel(level, {
    mode: "oss",
    items: [folder("资料/A", "A"), file("资料/a.txt"), folder("资料/B", "B")],
    has_more: true,
    next_cursor: "c1",
  });
  assert.equal(first.ok, true);
  assert.deepEqual(first.level.rows, [{ name: "A", path: "资料/A" }, { name: "B", path: "资料/B" }]);
  assert.equal(first.level.mode, "oss");
  assert.equal(first.level.hasMore, true);
  assert.equal(first.level.cursor, "c1");
  // 原始状态不被就地修改。
  assert.deepEqual(level.rows, []);
  assert.equal(level.mode, null);

  const second = acceptDestinationLevel(first.level, {
    mode: "oss",
    items: [folder("资料/A", "A"), folder("资料/C", "C")],
    has_more: false,
    next_cursor: null,
  });
  assert.equal(second.ok, true);
  assert.deepEqual(second.level.rows.map(row => row.path), ["资料/A", "资料/B", "资料/C"]);
  assert.equal(second.level.hasMore, false);
  assert.equal(second.level.cursor, null);
});

test("OSS 缺游标或分页方式中途改变时要求刷新，不退回 offset 猜测", () => {
  const missing = acceptDestinationLevel(initialDestinationLevel("资料"), {
    mode: "oss", items: [folder("资料/A")], has_more: true, next_cursor: null,
  });
  assert.equal(missing.ok, false);
  assert.equal(missing.reason, BROWSE_REFRESH_NEEDED);

  const ossFirst = acceptDestinationLevel(initialDestinationLevel("资料"), {
    mode: "oss", items: [file("资料/a.txt")], has_more: true, next_cursor: "c1",
  });
  const switched = acceptDestinationLevel(ossFirst.level, {
    items: [folder("资料/A")], has_more: false,
  });
  assert.equal(switched.ok, false);
  assert.equal(switched.reason, BROWSE_REFRESH_NEEDED);
});

test("服务端回退台账时用已消费条目数推进 offset，空页不再续页", () => {
  const first = acceptDestinationLevel(initialDestinationLevel("资料"), {
    items: [file("资料/a.txt"), file("资料/b.txt")], has_more: true,
  });
  assert.equal(first.ok, true);
  assert.equal(first.level.mode, "legacy");
  assert.equal(first.level.loaded, 2);
  assert.deepEqual(first.level.rows, []);
  assert.deepEqual(nextDestinationPage(first.level), { ok: true, page: { mode: "legacy", offset: 2 } });

  const empty = acceptDestinationLevel(first.level, { items: [], has_more: true });
  assert.equal(empty.ok, false);
  assert.equal(empty.reason, BROWSE_REFRESH_NEEDED);

  const last = acceptDestinationLevel(first.level, {
    items: [folder("资料/A")], has_more: false,
  });
  assert.equal(last.ok, true);
  assert.deepEqual(last.level.rows, [{ name: "A", path: "资料/A" }]);
  assert.equal(last.level.loaded, 3);
  assert.equal(last.level.hasMore, false);
});

test("跟完页：OSS 首屏没有文件夹时自动再取一页，并用真实游标续页", async () => {
  const endpoints = [];
  const snapshots = [];
  const result = await loadDestinationLevel(initialDestinationLevel("资料"), async (endpoint, requestSignal) => {
    endpoints.push(endpoint);
    assert.ok(requestSignal instanceof AbortSignal);
    if (endpoints.length === 1) {
      assert.match(endpoint, /view=oss/);
      assert.match(endpoint, /offset=0/);
      assert.doesNotMatch(endpoint, /cursor=/);
      return { mode: "oss", items: [file("资料/说明.txt")], has_more: true, next_cursor: "c1" };
    }
    assert.match(endpoint, /cursor=c1/);
    assert.doesNotMatch(endpoint, /offset=/);
    return { mode: "oss", items: [folder("资料/子", "子")], has_more: true, next_cursor: "c2" };
  }, signal(), {
    maxPages: 2,
    onPage: value => snapshots.push(value.rows.map(row => row.path)),
  });

  assert.deepEqual(snapshots, [[], ["资料/子"]]);
  assert.deepEqual(result.rows, [{ name: "子", path: "资料/子" }]);
  assert.equal(result.hasMore, true);
  assert.equal(result.cursor, "c2");
  assert.equal(endpoints.length, 2);
});

test("跟完页：服务端回退台账时按 offset 续页并继续过滤文件夹", async () => {
  const endpoints = [];
  const result = await loadDestinationLevel(initialDestinationLevel("资料"), async endpoint => {
    endpoints.push(endpoint);
    if (endpoints.length === 1) {
      assert.match(endpoint, /view=oss/);
      assert.match(endpoint, /offset=0/);
      return { items: [file("资料/a.txt"), file("资料/b.txt")], has_more: true };
    }
    assert.match(endpoint, /offset=2/);
    assert.doesNotMatch(endpoint, /cursor=/);
    return { items: [folder("资料/子", "子")], has_more: false };
  }, signal(), { maxPages: 2 });

  assert.equal(endpoints.length, 2);
  assert.deepEqual(result.rows, [{ name: "子", path: "资料/子" }]);
  assert.equal(result.mode, "legacy");
  assert.equal(result.loaded, 3);
  assert.equal(result.hasMore, false);
});

test("自动跟页有上限，剩余页由显式续页继续", async () => {
  const endpoints = [];
  let pages = 0;
  const fetchPage = async endpoint => {
    endpoints.push(endpoint);
    pages += 1;
    return { mode: "oss", items: [file(`资料/文件${pages}.txt`)], has_more: true, next_cursor: `c${pages}` };
  };
  const first = await loadDestinationLevel(initialDestinationLevel("资料"), fetchPage, signal(), { maxPages: 2 });
  assert.equal(endpoints.length, 2);
  assert.deepEqual(first.rows, []);
  assert.equal(first.hasMore, true);

  const next = await loadDestinationLevel(first, async endpoint => {
    endpoints.push(endpoint);
    return { mode: "oss", items: [folder("资料/子", "子")], has_more: false };
  }, signal(), { maxPages: 1 });
  assert.match(endpoints[2], /cursor=c2/);
  assert.deepEqual(next.rows, [{ name: "子", path: "资料/子" }]);
  assert.equal(next.hasMore, false);
});

test("游标重复或缺失时抛出刷新提示，保留已合并的页面由调用方处理", async () => {
  await assert.rejects(loadDestinationLevel(initialDestinationLevel("资料"), async () => ({
    mode: "oss", items: [file("资料/a.txt")], has_more: true, next_cursor: "same",
  }), signal()), /刷新后重试/);

  let calls = 0;
  await assert.rejects(loadDestinationLevel(initialDestinationLevel("资料"), async () => {
    calls += 1;
    return { mode: "oss", items: [file("资料/a.txt")], has_more: true, next_cursor: calls === 1 ? "c1" : "c1" };
  }, signal(), { maxPages: 2 }), /刷新后重试/);
  assert.equal(calls, 2);
});

test("请求失败原样抛出，已成功交付的页面通过 onPage 保留", async () => {
  let calls = 0;
  const snapshots = [];
  await assert.rejects(loadDestinationLevel(initialDestinationLevel("资料"), async () => {
    calls += 1;
    if (calls === 1) return { mode: "oss", items: [file("资料/a.txt")], has_more: true, next_cursor: "c1" };
    throw new Error("网络错误");
  }, signal(), { maxPages: 3, onPage: value => snapshots.push(value.rows.map(row => row.path)) }), /网络错误/);
  assert.equal(calls, 2);
  assert.deepEqual(snapshots, [[]]);
});

test("取消后不再发出后续请求或交付内容", async () => {
  const before = new AbortController();
  before.abort();
  let started = 0;
  await assert.rejects(loadDestinationLevel(initialDestinationLevel("资料"), async () => {
    started += 1;
    return { mode: "oss", items: [], has_more: false };
  }, before.signal), { name: "AbortError" });
  assert.equal(started, 0);

  const controller = new AbortController();
  let calls = 0;
  const pending = loadDestinationLevel(initialDestinationLevel("资料"), async () => {
    calls += 1;
    return { mode: "oss", items: [file("资料/a.txt")], has_more: true, next_cursor: "c1" };
  }, controller.signal, { maxPages: 3 });
  controller.abort();
  await assert.rejects(pending, { name: "AbortError" });
  assert.equal(calls, 1);

  const waiting = new AbortController();
  const reasons = [];
  const running = loadDestinationLevel(initialDestinationLevel("资料"), async (_endpoint, requestSignal) => {
    reasons.push(requestSignal.aborted);
    return new Promise((_resolve, reject) => {
      requestSignal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
    });
  }, waiting.signal);
  waiting.abort();
  await assert.rejects(running, { name: "AbortError" });
  assert.deepEqual(reasons, [false]);
});

test("默认自动跟页上限是正数，供界面首屏使用", () => {
  assert.equal(DESTINATION_AUTO_PAGES, 3);
});
