import test from "node:test";
import assert from "node:assert/strict";
import {
  createResourceNavigation, getResourceLocation, resourceLocationHref, watchResourceLocation, writeResourceLocation,
} from "../features/resources/resource-navigation.ts";

const origin = "https://rag.example";

/** 假浏览器：记录历史写入、模拟地址跳转与 popstate。 */
function createHost(href) {
  const listeners = new Set();
  const writes = [];
  const host = {
    location: new URL(href, origin),
    history: {
      pushState(_data, _unused, url) {
        writes.push({ type: "push", href: String(url) });
        host.location = new URL(String(url), host.location.origin);
      },
      replaceState(_data, _unused, url) {
        writes.push({ type: "replace", href: String(url) });
        host.location = new URL(String(url), host.location.origin);
      },
    },
    addEventListener(type, listener) {
      if (type === "popstate") listeners.add(listener);
    },
    removeEventListener(type, listener) {
      if (type === "popstate") listeners.delete(listener);
    },
    // 模拟浏览器前进/后退：地址已变，再派发 popstate。
    visit(next) {
      host.location = new URL(next, host.location.origin);
      for (const listener of [...listeners]) listener();
    },
    writes,
    listeners,
  };
  return host;
}

test("从地址读取目录与搜索词，忽略主机、hash 与其他参数", () => {
  assert.deepEqual(
    getResourceLocation("https://rag.example/resources?file=abc&path=%E8%B5%84%E6%96%99%2F2026&q=%E5%B9%B4%E6%8A%A5+%E6%80%BB%E7%BB%93#preview"),
    { path: "资料/2026", query: "年报 总结" },
  );
  assert.deepEqual(getResourceLocation("/resources"), { path: "", query: "" });
  assert.deepEqual(getResourceLocation("?path=a&q=b"), { path: "a", query: "b" });
  assert.deepEqual(getResourceLocation("/resources?path=&q="), { path: "", query: "" });
  // 重复参数只认第一个，导航写入时会把重复的 path 收成一个。
  assert.deepEqual(getResourceLocation("/resources?q=x&q=y"), { path: "", query: "x" });
});

test("写地址只改 path 和 q，保留 file、其他参数与 hash", () => {
  assert.equal(
    resourceLocationHref("/resources?file=abc&source=chat_upload&path=old&q=old#top", { path: "新/目录", query: "报表" }),
    "/resources?file=abc&source=chat_upload&path=%E6%96%B0%2F%E7%9B%AE%E5%BD%95&q=%E6%8A%A5%E8%A1%A8#top",
  );
  // 完整地址一律输出相对地址，方便直接写进历史记录。
  assert.equal(resourceLocationHref("https://rag.example/resources?path=a", { path: "b", query: "" }), "/resources?path=b");
  // 没有 hash 时不补 #。
  assert.equal(resourceLocationHref("/resources?path=a#top", { path: "b", query: "c d" }), "/resources?path=b&q=c+d#top");
});

test("空目录与空搜索从地址删除，不留下空项", () => {
  assert.equal(resourceLocationHref("/resources?file=abc&path=old&q=old#top", { path: "", query: "" }), "/resources?file=abc#top");
  assert.equal(resourceLocationHref("/resources?path=a&q=b", { path: "", query: "" }), "/resources");
  assert.equal(resourceLocationHref("/resources?path=a", { path: "", query: "报表" }), "/resources?q=%E6%8A%A5%E8%A1%A8");
  // 没有受管参数时原样返回，不产生多余的空 ? 或 #。
  assert.equal(resourceLocationHref("/resources?file=abc#top", { path: "", query: "" }), "/resources?file=abc#top");
});

test("相对查询串输入也能正确改写，并可读回同一状态", () => {
  assert.equal(resourceLocationHref("?path=a&file=x#top", { path: "b", query: "c" }), "?path=b&file=x&q=c#top");
  const state = { path: "资料/报表", query: "年报 总结" };
  const href = resourceLocationHref("/resources?file=abc#top", state);
  assert.deepEqual(getResourceLocation(href), state);
  const url = new URL(href, origin);
  assert.equal(url.pathname, "/resources");
  assert.equal(url.hash, "#top");
  assert.equal(url.searchParams.get("file"), "abc");
});

test("写入历史按 replace 选择方式，状态没变时去重不写", () => {
  const host = createHost("/resources?file=abc&path=a#top");
  assert.equal(writeResourceLocation(host, { path: "a", query: "" }), false);
  assert.equal(host.writes.length, 0);

  assert.equal(writeResourceLocation(host, { path: "b", query: "报表" }), true);
  assert.deepEqual(host.writes[0], {
    type: "push",
    href: "/resources?file=abc&path=b&q=%E6%8A%A5%E8%A1%A8#top",
  });
  assert.equal(host.location.pathname, "/resources");
  assert.equal(host.location.hash, "#top");
  assert.equal(host.location.searchParams.get("file"), "abc");

  assert.equal(writeResourceLocation(host, { path: "c", query: "" }, { replace: true }), true);
  assert.equal(host.writes[1].type, "replace");
  assert.equal(host.writes[1].href, "/resources?file=abc&path=c#top");
});

test("初始化读取地址并响应前进后退（深链、搜索返回）", () => {
  const host = createHost("/resources?file=abc&path=%E8%B5%84%E6%96%99&q=%E6%8A%A5%E8%A1%A8#top");
  const seen = [];
  const stop = watchResourceLocation(host, state => seen.push(state));

  // 深链进入：立即拿到目录与搜索词。
  assert.deepEqual(seen, [{ path: "资料", query: "报表" }]);
  // 后退：离开搜索结果，目录不变、搜索词清空。
  host.visit("/resources?file=abc&path=%E8%B5%84%E6%96%99#top");
  assert.deepEqual(seen.at(-1), { path: "资料", query: "" });
  // 前进：回到搜索前的历史记录，搜索词恢复。
  host.visit("/resources?file=abc&path=%E8%B5%84%E6%96%99&q=%E6%8A%A5%E8%A1%A8#top");
  assert.deepEqual(seen.at(-1), { path: "资料", query: "报表" });

  stop();
  host.visit("/resources?path=other");
  assert.equal(seen.length, 3);
});

test("导航关闭时不读地址、不监听、不写入", () => {
  const host = createHost("/resources?path=a");
  const seen = [];
  const navigation = createResourceNavigation(host);

  // 未启动：地址变化不通知，写入请求也不落盘。
  host.visit("/resources?path=b");
  assert.equal(seen.length, 0);
  assert.equal(navigation.push({ path: "c", query: "" }), false);
  assert.equal(host.writes.length, 0);

  // 启动后才会读取当前地址并监听。
  navigation.start(state => seen.push(state));
  assert.deepEqual(seen, [{ path: "b", query: "" }]);
  host.visit("/resources?path=d");
  assert.deepEqual(seen.at(-1), { path: "d", query: "" });
  assert.equal(navigation.push({ path: "e", query: "说明" }), true);
  assert.equal(host.writes.length, 1);

  // 关闭后地址变化不再通知，写入也不再落盘。
  navigation.stop();
  const notified = seen.length, writes = host.writes.length;
  host.visit("/resources?path=f");
  assert.equal(navigation.push({ path: "g", query: "" }), false);
  assert.equal(seen.length, notified);
  assert.equal(host.writes.length, writes);
});

test("push 只改地址、不回调本地状态", () => {
  const host = createHost("/resources?path=a");
  const seen = [];
  const navigation = createResourceNavigation(host);
  navigation.start(state => seen.push(state));
  const initial = seen.length;
  navigation.push({ path: "b", query: "" });
  // 写入后地址已更新，但回调只由初始化与 popstate 触发。
  assert.equal(host.location.search, "?path=b");
  assert.equal(seen.length, initial);
  // 再次写入相同状态时去重，地址保持不变。
  const writes = host.writes.length;
  assert.equal(navigation.push({ path: "b", query: "" }), false);
  assert.equal(host.writes.length, writes);
});
