"use client";

import { useRef, useState } from "react";

/**
 * 扩展详情共用的错误反馈：说明发生了什么，并提供重试。
 *
 * 重试成功后错误区域会被内容替换，焦点落到页面标题而不是丢失到 body；
 * 重试仍失败时焦点留在重试按钮上，方便键盘用户继续操作。
 */
export function ExtensionError({
  message,
  retry,
  retryLabel = "重试",
  className,
}: {
  message: string;
  retry?: () => void | Promise<void>;
  retryLabel?: string;
  className?: string;
}) {
  const retryButton = useRef<HTMLButtonElement>(null);
  const [retrying, setRetrying] = useState(false);

  async function handleRetry() {
    if (!retry || retrying) return;
    setRetrying(true);
    try {
      await retry();
    } finally {
      setRetrying(false);
    }
    // 重试期间页面可能用骨架屏换掉错误区，重试失败后会渲染新的按钮；
    // 等两帧再找当前可用的重试入口，找不到才把焦点交给页面标题。
    requestAnimationFrame(() => requestAnimationFrame(() => {
      const button = retryButton.current?.isConnected
        ? retryButton.current
        : document.querySelector<HTMLButtonElement>(".extension-error button.secondary");
      if (button) {
        button.focus({ preventScroll: true });
        return;
      }
      document.querySelector<HTMLElement>(".workspace-header-title h1")?.focus({ preventScroll: true });
    }));
  }

  return <div className={className ? `extension-error ${className}` : "extension-error"} role="alert">
    <span>{message}</span>
    {retry && <button ref={retryButton} className="secondary" type="button" disabled={retrying} onClick={() => void handleRetry()}>{retryLabel}</button>}
  </div>;
}
