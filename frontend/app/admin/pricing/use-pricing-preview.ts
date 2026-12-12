"use client";

import { useEffect, useRef, useState } from "react";
import { request } from "../../api";
import { json } from "../admin-ui";
import type { PricingPreview, PreviewRequest } from "../../model-pricing";

const root = "/site/admin/model-pricing";

/** 预览请求的防抖间隔，避免每敲一个数字就请求一次。 */
const delay = 320;

/**
 * 调用后端预览接口，得到拟变更下的生效倍率与生效价。
 *
 * Args:
 *   body: 预览参数；为 null 表示当前无法预览（例如缺少模型或供应商）。
 *   enabled: 是否需要预览，通常与“有未保存修改”绑定。
 *
 * Returns:
 *   预览状态与错误；`quote === null` 且 `failed === false` 表示正在计算或尚未请求。
 */
export function usePricingPreview(body: PreviewRequest | null, enabled: boolean) {
  const [state, setState] = useState<{
    key: string;
    quote: PricingPreview | null;
    error: string;
    failed: boolean;
  }>({ key: "", quote: null, error: "", failed: false });
  const sequence = useRef(0);
  const payload = body ? JSON.stringify(body) : "";
  const key = `${payload}:${enabled}`;

  useEffect(() => {
    if (!body || !enabled) { setState({ key, quote: null, error: "", failed: false }); return; }
    const controller = new AbortController();
    const current = ++sequence.current;
    const timer = window.setTimeout(() => {
      void request<PricingPreview>(`${root}/preview`, { ...json(body), signal: controller.signal })
        .then((quote) => {
          if (current === sequence.current) setState({ key, quote, error: "", failed: false });
        })
        .catch((error: unknown) => {
          if (current !== sequence.current || controller.signal.aborted) return;
          setState({ key, quote: null, failed: true,
            error: error instanceof Error ? error.message : "无法预览生效价，请重试" });
        });
    }, delay);
    return () => { window.clearTimeout(timer); controller.abort(); };
    // body 通过 payload 参与依赖，避免对象字面量每次渲染都触发请求。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, enabled]);

  const ready = state.key === key && state.quote !== null;
  const calculating = Boolean(body) && enabled && !ready && !(state.key === key && state.failed);
  return { quote: ready ? state.quote : null, error: state.key === key && state.failed ? state.error : "",
    failed: state.key === key && state.failed, calculating };
}
