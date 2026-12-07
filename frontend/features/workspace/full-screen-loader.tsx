"use client";

import { RefreshCw } from "lucide-react";
import { Motion } from "../../components/ui/motion";
import { transition as motionTransition } from "@animate-ui/react/utils/motion";
import "./full-screen-loader.css";

/**
 * 全屏加载页。
 *
 * 用于会话恢复、应用引导这类「整页还没有内容可显示」的场景。它只表达
 * 「正在准备」这一件事：品牌标识、当前任务文案和一条不确定进度轨道，
 * 不模拟工作台壳体、不摆放假内容块，也不显示百分比或伪造进度。
 *
 * 无障碍：容器 `aria-busy`，文案节点本身是 live region，屏幕阅读器只播报一次；
 * 动画只用于进度轨道，开启减少动效后变为静止的半透明轨道，文字仍然可读。
 *
 * Args:
 *   label: 当前正在做的事，默认「正在准备工作台」。
 *   detail: 可选的次级说明，用于补充等待原因。
 *   error: 传入时切换为失败态，显示原因和重试。
 *   onRetry: 失败态的重试回调。
 *
 * Examples:
 *   <FullScreenLoader />
 *   <FullScreenLoader label="正在恢复会话" />
 */
export function FullScreenLoader({
  label = "正在准备工作台",
  detail,
  error,
  onRetry,
}: {
  label?: string;
  detail?: string;
  error?: string;
  onRetry?: () => void;
}) {
  return (
    <main className={error ? "full-screen-loader is-error" : "full-screen-loader"} aria-busy={!error}>
      <Motion.div
        className="full-screen-loader-panel"
        initial={{ opacity: 0, y: 8 }}
        animate={{ opacity: 1, y: 0 }}
        transition={motionTransition.fade}
      >
        <span className="full-screen-loader-brand">
          <span className="brand-mark"><img src="/icon.svg" alt="" /></span>
          <span>知库</span>
        </span>

        {error ? (
          <>
            <p className="full-screen-loader-title" role="alert">{label}</p>
            <p className="full-screen-loader-detail">{error}</p>
            {onRetry && (
              <button type="button" className="primary full-screen-loader-action" onClick={onRetry}>
                <RefreshCw size={16} aria-hidden="true" />
                重试
              </button>
            )}
          </>
        ) : (
          <>
            <p className="full-screen-loader-title" role="status">{label}</p>
            {detail && <p className="full-screen-loader-detail">{detail}</p>}
            <span className="full-screen-loader-rail" aria-hidden="true" />
          </>
        )}
      </Motion.div>
    </main>
  );
}
