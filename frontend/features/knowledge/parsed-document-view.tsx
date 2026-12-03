"use client";

import { useLayoutEffect, useRef, useState } from "react";
import { CircleAlert, FileText, Loader2 } from "lucide-react";
import { ApiError, isTemporary, request } from "../../app/api";

interface ParsedDocument {
  status: string;
  parsed_text: string | null;
  content_origin?: string;
  failure?: { message: string } | null;
  error_detail?: string | null;
}

type ParsedState =
  | { kind: "loading" }
  | { kind: "result"; value: ParsedDocument }
  | { kind: "error"; message: string; retryable: boolean };

export function ParsedDocumentView({ id, active }: { id: string; active: boolean }) {
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<ParsedState>({ kind: "loading" });
  const reading = useRef<HTMLDivElement>(null);
  const scrollTop = useRef(0);

  useLayoutEffect(() => {
    // 不在隐藏页签保留正文；重新进入时走现有鉴权接口，阅读位置单独记录。
    setState({ kind: "loading" });
    if (!active) return;
    const controller = new AbortController();
    void request<ParsedDocument>(`/documents/${encodeURIComponent(id)}/preview`, { signal: controller.signal, cache: "no-store" })
      .then(value => {
        if (controller.signal.aborted) return;
        if (value.status === "deleted") scrollTop.current = 0;
        setState({ kind: "result", value });
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        const unavailable = error instanceof ApiError && [401, 403, 404, 410].includes(error.status);
        if (unavailable) scrollTop.current = 0;
        setState({
          kind: "error",
          message: unavailable ? "文档已不存在或当前无权查看。" : "未能加载解析文本，请稍后再试。",
          retryable: !unavailable && isTemporary(error),
        });
      });
    return () => controller.abort();
  }, [active, id, attempt]);

  useLayoutEffect(() => {
    if (active && state.kind === "result" && reading.current) reading.current.scrollTop = scrollTop.current;
  }, [active, state]);

  if (state.kind === "loading") return <div className="resource-reader-empty" role="status">
    <Loader2 size={22} className="spin" aria-hidden="true" />正在加载解析文本…
  </div>;

  if (state.kind === "error") return <div className="file-viewer-state file-viewer-parsed-status">
    <CircleAlert size={22} aria-hidden="true" />
    <p className="file-viewer-state-title" role="alert">{state.message}</p>
    {state.retryable && <div className="file-viewer-state-actions">
      <button type="button" className="secondary" onClick={event => {
        // 重试按钮会随错误态卸载，将焦点留在当前阅读面板。
        event.currentTarget.closest<HTMLElement>('[role="tabpanel"]')?.focus({ preventScroll: true });
        setAttempt(value => value + 1);
      }}>重试</button>
    </div>}
  </div>;

  const { status, parsed_text: text, content_origin, failure, error_detail } = state.value;
  if (status !== "deleted" && text?.trim()) return <div ref={reading} className="file-viewer-reading"
    onScroll={event => { if (active) scrollTop.current = event.currentTarget.scrollTop; }}>
    {content_origin === "ai_assisted" && <p className="file-viewer-note">AI 辅助生成</p>}
    <pre className="resource-plain-text">{text}</pre>
  </div>;

  const processing = status === "queued" || status === "processing";
  const failed = status === "failed";
  return <div className="file-viewer-state file-viewer-parsed-status" role="status">
    <FileText size={22} aria-hidden="true" />
    <p className="file-viewer-state-title">{status === "deleted" ? "文档已移至回收站" : processing ? "文档正在处理" : failed ? "文档处理失败" : "暂无解析文本"}</p>
    {processing && <p className="file-viewer-state-copy">处理完成后可重新查看。</p>}
    {failed && <p className="file-viewer-state-copy">{failure?.message || error_detail || "可返回文档列表查看处理状态。"}</p>}
  </div>;
}
