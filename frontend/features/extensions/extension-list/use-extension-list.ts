"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, isTemporary } from "../../../app/api";
import { extensionLoadFailed, type ExtensionLoadState } from "./list-state";

export function extensionAccessDenied(error: unknown) {
  return error instanceof ApiError && [401, 403].includes(error.status);
}

/** 列表刷新保留同一次成功的快照，不影响扩展详情或后台其他读接口。 */
export function useExtensionList<T>(load: (signal: AbortSignal) => Promise<T>) {
  const [state, setState] = useState<ExtensionLoadState<T>>({ data: null, loading: true, error: null });
  const [refreshing, setRefreshing] = useState(false);
  const pending = useRef<{ controller: AbortController; promise: Promise<void> } | null>(null);
  const run = useCallback((refresh: boolean) => {
    if (pending.current) return pending.current.promise;
    const controller = new AbortController();
    setRefreshing(refresh);
    setState(previous => ({ ...previous, loading: true, error: null }));
    const promise = Promise.resolve().then(() => {
      controller.signal.throwIfAborted();
      return load(controller.signal);
    }).then(data => {
      if (!controller.signal.aborted) setState({ data, loading: false, error: null });
    }).catch((error: unknown) => {
      if (controller.signal.aborted) return;
      const denied = extensionAccessDenied(error);
      setState(previous => extensionLoadFailed(previous, denied ? "access" : isTemporary(error) ? "temporary" : "other"));
      // Skills 任一来源失败后取消另一项，不合并不同轮次的数据。
      controller.abort();
    }).finally(() => {
      if (pending.current?.controller === controller) {
        pending.current = null;
        setRefreshing(false);
      }
    });
    pending.current = { controller, promise };
    return promise;
  }, [load]);

  const reload = useCallback(() => run(true), [run]);
  useEffect(() => {
    void run(false);
    return () => {
      const active = pending.current;
      pending.current = null;
      active?.controller.abort();
    };
  }, [run]);

  return { ...state, refreshing, reload };
}
