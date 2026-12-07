"use client";

import { useCallback, useEffect, useRef } from "react";

/**
 * 资源库地址里由目录导航维护的那部分状态。
 *
 * ``path`` 对应当前目录（空字符串表示资源库根目录），``query`` 对应搜索词。
 * 其余查询参数（如 ``file``）由其他入口维护，导航只负责原样保留。
 */
export type ResourceLocation = { path: string; query: string };

/** 写入地址的方式：默认新增一条历史记录，``replace`` 复用当前记录。 */
export type ResourceLocationWriteOptions = { replace?: boolean };

/**
 * 导航实际需要的浏览器能力。
 *
 * 单独声明是为了让监听与写入可以用假对象验证，不依赖真实浏览器；
 * ``window`` 在结构上满足这个类型。
 */
export type ResourceLocationHost = {
  location: { href: string; pathname: string; search: string; hash: string };
  history: {
    pushState: (data: unknown, unused: string, url?: string | null) => void;
    replaceState: (data: unknown, unused: string, url?: string | null) => void;
  };
  addEventListener: (type: "popstate", listener: () => void) => void;
  removeEventListener: (type: "popstate", listener: () => void) => void;
};

/** 拆分地址，得到相对 path、查询串（不含 ``?``）与 hash（含 ``#``）。 */
function splitHref(href: string) {
  // 完整地址去掉协议、主机和端口，后续一律拼相对地址写回历史记录。
  const withoutOrigin = href.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/]*/, "");
  const hashIndex = withoutOrigin.indexOf("#");
  const hash = hashIndex < 0 ? "" : withoutOrigin.slice(hashIndex);
  const beforeHash = hashIndex < 0 ? withoutOrigin : withoutOrigin.slice(0, hashIndex);
  const queryIndex = beforeHash.indexOf("?");
  return {
    pathname: queryIndex < 0 ? beforeHash : beforeHash.slice(0, queryIndex),
    search: queryIndex < 0 ? "" : beforeHash.slice(queryIndex + 1),
    hash,
  };
}

/** 只有目录和搜索词受导航管理：有值就写入，空值就从地址里删掉。 */
function writeParam(params: URLSearchParams, name: string, value: string) {
  if (value) params.set(name, value);
  else params.delete(name);
}

/**
 * 从地址读取目录与搜索词。
 *
 * Args:
 *     href: ``window.location.href``、``pathname + search + hash`` 或裸查询串
 *         （如 ``?path=a&q=b``）；完整地址的协议与主机部分会被忽略。
 *
 * Returns:
 *     当前目录与搜索词；参数缺失或为空时取空字符串。
 */
export function getResourceLocation(href: string): ResourceLocation {
  const params = new URLSearchParams(splitHref(href).search);
  return { path: params.get("path") ?? "", query: params.get("q") ?? "" };
}

/**
 * 按目录与搜索词拼出地址。
 *
 * 只改写 ``path`` 和 ``q``，其余查询参数和 hash 原样保留；空的目录或搜索词
 * 会从地址中删除，不留下 ``path=`` 这样的空项。返回值始终是相对地址，
 * 可直接交给 ``history.pushState``。
 *
 * Args:
 *     href: 当前地址，格式同 ``getResourceLocation``。
 *     state: 期望的目录与搜索词。
 *
 * Returns:
 *     形如 ``/resources?path=a&q=b#top`` 的相对地址。
 */
export function resourceLocationHref(href: string, state: ResourceLocation): string {
  const { pathname, search, hash } = splitHref(href);
  const params = new URLSearchParams(search);
  writeParam(params, "path", state.path);
  writeParam(params, "q", state.query);
  const query = params.toString();
  return `${pathname}${query ? `?${query}` : ""}${hash}`;
}

/** 两个导航状态是否指向同一个地址。 */
function sameLocation(left: ResourceLocation, right: ResourceLocation) {
  return left.path === right.path && left.query === right.query;
}

/**
 * 写入目录与搜索词。
 *
 * 地址已经表达同一状态时不写历史记录，避免重复点击同一目录堆出多条记录；
 * 其余参数和 hash 保持当前值。
 *
 * Args:
 *     host: 浏览器能力对象，测试可传假对象。
 *     state: 期望的目录与搜索词。
 *     options: ``replace`` 为真时复用当前历史记录，否则新增一条。
 *
 * Returns:
 *     是否真的写入了地址。
 */
export function writeResourceLocation(
  host: ResourceLocationHost,
  state: ResourceLocation,
  options: ResourceLocationWriteOptions = {},
): boolean {
  if (sameLocation(getResourceLocation(host.location.href), state)) return false;
  const method = options.replace ? "replaceState" : "pushState";
  host.history[method](null, "", resourceLocationHref(host.location.href, state));
  return true;
}

/**
 * 监听目录地址变化。
 *
 * 绑定后立即读取一次当前地址（深链进入时同步目录和搜索词），之后只响应
 * ``popstate``，即浏览器前进/后退；本模块自己的写入不会重复通知调用方。
 *
 * Args:
 *     host: 浏览器能力对象。
 *     onLocation: 地址变化后的回调。
 *
 * Returns:
 *     解绑函数；调用后不再读取或通知。
 */
export function watchResourceLocation(
  host: ResourceLocationHost,
  onLocation: (state: ResourceLocation) => void,
) {
  const notify = () => onLocation(getResourceLocation(host.location.href));
  notify();
  host.addEventListener("popstate", notify);
  return () => host.removeEventListener("popstate", notify);
}

/** 一个可独立启停的目录导航，供 hook 使用，也便于单独验证关闭时不读写。 */
export type ResourceNavigation = {
  /** 开始监听并立即读取当前地址。 */
  start: (onLocation: (state: ResourceLocation) => void) => void;
  /** 停止监听；之后不再读取地址，也不再写入。 */
  stop: () => void;
  /** 仅在启用期间写入地址；返回是否真的写入。 */
  push: (state: ResourceLocation, options?: ResourceLocationWriteOptions) => boolean;
};

/**
 * 创建一个目录导航。
 *
 * 只有 ``start`` 之后才读地址、才写地址；``stop`` 之后两者都停止。
 * ``push`` 不调用 ``onLocation``：写入由主控触发，主控自己已经知道新状态。
 *
 * Args:
 *     host: 浏览器能力对象。
 *
 * Returns:
 *     可启停的导航对象。
 */
export function createResourceNavigation(host: ResourceLocationHost): ResourceNavigation {
  let active = false;
  let onLocation: ((state: ResourceLocation) => void) | null = null;
  const notify = () => {
    if (active && onLocation) onLocation(getResourceLocation(host.location.href));
  };
  return {
    start(handler) {
      onLocation = handler;
      if (active) return;
      active = true;
      host.addEventListener("popstate", notify);
      notify();
    },
    stop() {
      if (!active) return;
      active = false;
      onLocation = null;
      host.removeEventListener("popstate", notify);
    },
    push(state, options) {
      return active && Boolean(onLocation) ? writeResourceLocation(host, state, options) : false;
    },
  };
}

/**
 * 把目录与搜索词同步到浏览器地址。
 *
 * 启用时立即读取地址（让深链直接落到对应目录/搜索结果），并监听前进后退；
 * 关闭时完全不读也不写地址。返回的写入函数在组件多次渲染间保持同一引用，
 * 且只改地址、不回调 ``onLocation``，本地状态由调用方自行更新。
 *
 * Args:
 *     enabled: 是否启用地址同步；文件选择器等场景传 ``false``。
 *     onLocation: 从地址得到新状态时的回调（初始读取与前进后退）。
 *
 * Returns:
 *     稳定的写入函数；``replace`` 为真时复用当前历史记录，用于搜索输入等
 *     不应逐键新增历史记录的写入。
 */
export function useResourceNavigation(
  enabled: boolean,
  onLocation: (state: ResourceLocation) => void,
) {
  const handler = useRef(onLocation);
  handler.current = onLocation;
  const navigation = useRef<ResourceNavigation | null>(null);

  useEffect(() => {
    if (!enabled) return;
    const controller = navigation.current ??= createResourceNavigation(window);
    controller.start(state => handler.current(state));
    return () => controller.stop();
  }, [enabled]);

  return useCallback((state: ResourceLocation, options?: ResourceLocationWriteOptions) => {
    navigation.current?.push(state, options);
  }, []);
}
