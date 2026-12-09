"use client";

import { useEffect, useId, useRef, useState } from "react";
import Link from "next/link";
import { Cable, Check, ChevronRight, CircleAlert, CircleCheck, Loader2, X } from "lucide-react";
import { ApiError, request } from "../../app/api";
import {
  MCP_CONNECTION_LIST_HREF,
  mcpProposalCredentials,
  mcpProposalDecisionBody,
  mcpProposalDetails,
  mcpProposalHref,
  type McpProposalDecision,
  type McpProposalDetails,
} from "./mcp-connection-proposal-state";
import "./mcp-connection-proposal.css";

const transportLabel: Record<McpProposalDetails["transport"], string> = {
  streamable_http: "Streamable HTTP",
  sse: "SSE",
};

type LoadState =
  | { phase: "loading" }
  | { phase: "error"; message: string }
  | { phase: "ready"; details: McpProposalDetails };

function decisionFailure(cause: unknown, decision: McpProposalDecision) {
  if (cause instanceof ApiError) {
    if (cause.status === 409) return "此确认已在其他位置处理，请重新检查状态。";
    if (cause.status === 401 || cause.status === 403) return "当前登录状态无法完成此操作，请重新登录后再试。";
    if (cause.status === 404) return "此连接确认已不可访问。";
    if (decision === "confirm" && (cause.status === 400 || cause.status === 422))
      return "提交的认证信息未通过校验，请检查后重试。";
  }
  return decision === "confirm" ? "暂时无法保存此连接，请稍后重试。" : "暂时无法取消，请稍后重试。";
}

function ProposalDetails({ details }: { details: McpProposalDetails }) {
  return <dl className="mcp-proposal-details">
    <div><dt>名称</dt><dd>{details.name || "未命名连接"}</dd></div>
    <div><dt>地址</dt><dd className="mcp-proposal-url">{details.url}</dd></div>
    <div><dt>传输</dt><dd>{transportLabel[details.transport]}</dd></div>
    <div><dt>认证请求头</dt><dd>{details.header_names.length ? details.header_names.join("、") : "未配置"}</dd></div>
  </dl>;
}

// 只渲染服务端返回的连接名称、地址、传输和请求头名称；凭据值不会进入聊天记录。
export function McpConnectionProposal({ detailRoot, executionId }: { detailRoot: string; executionId: string }) {
  const path = `${detailRoot}/${encodeURIComponent(executionId)}/mcp-connection`;
  const region = useRef<HTMLElement>(null);
  const titleId = useId();
  const credentialsHintId = useId();
  const moveFocus = useRef(false);
  const submitting = useRef(false);
  const [state, setState] = useState<LoadState>({ phase: "loading" });
  const [credentials, setCredentials] = useState<string[]>([]);
  const [busy, setBusy] = useState<McpProposalDecision | null>(null);
  const [formError, setFormError] = useState("");
  const [reloadSuggested, setReloadSuggested] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setState({ phase: "loading" });
    setFormError("");
    setReloadSuggested(false);
    void (async () => {
      try {
        const data = await request<unknown>(path, { signal: controller.signal, cache: "no-store" });
        if (controller.signal.aborted) return;
        const details = mcpProposalDetails(data);
        if (!details) {
          setState({ phase: "error", message: "连接确认信息不完整，请稍后重试。" });
          return;
        }
        setCredentials(details.header_names.map(() => ""));
        setState({ phase: "ready", details });
      } catch (cause) {
        if (controller.signal.aborted) return;
        setState({ phase: "error", message: cause instanceof ApiError && [401, 403, 404].includes(cause.status)
          ? "此连接确认已不可访问。" : "暂时无法读取连接确认，请稍后重试。" });
      }
    })();
    return () => controller.abort();
  }, [path, attempt]);

  useEffect(() => {
    if (!moveFocus.current) return;
    moveFocus.current = false;
    if (state.phase !== "ready" || state.details.status === "pending") return;
    requestAnimationFrame(() => region.current?.focus({ preventScroll: true }));
  }, [state]);

  async function decide(decision: McpProposalDecision) {
    if (submitting.current || state.phase !== "ready" || state.details.status !== "pending") return;
    let headers: Record<string, string> | undefined;
    if (decision === "confirm") {
      const result = mcpProposalCredentials(state.details.header_names, credentials);
      if (result.error) {
        setFormError(result.error);
        setReloadSuggested(false);
        return;
      }
      headers = result.headers;
    }
    setFormError("");
    setReloadSuggested(false);
    submitting.current = true;
    setBusy(decision);
    try {
      const data = await request<unknown>(path, {
        method: "POST",
        cache: "no-store",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(mcpProposalDecisionBody(decision, headers)),
      });
      const details = mcpProposalDetails(data);
      if (!details) {
        setFormError("服务返回的确认结果无法读取，请重新检查状态。");
        setReloadSuggested(true);
        return;
      }
      setCredentials([]);
      moveFocus.current = true;
      setState({ phase: "ready", details });
    } catch (cause) {
      setFormError(decisionFailure(cause, decision));
      setReloadSuggested(!(cause instanceof ApiError && (cause.status === 422 || cause.status === 413)));
    } finally {
      submitting.current = false;
      setBusy(null);
    }
  }

  const details = state.phase === "ready" ? state.details : null;
  const status = details?.status ?? (state.phase === "error" ? "error" : "loading");
  const href = details ? mcpProposalHref(details.connection_id) : null;
  return <section ref={region} tabIndex={-1} role="group" aria-labelledby={titleId}
    aria-busy={state.phase === "loading" || busy !== null}
    className={`mcp-proposal mcp-proposal-${status}`}>
    {state.phase === "loading" && <div className="mcp-proposal-heading" role="status">
      <span className="mcp-proposal-icon" aria-hidden="true"><Loader2 size={18} className="spin" /></span>
      <div><strong id={titleId}>MCP 连接确认</strong><p>正在读取连接确认…</p></div>
    </div>}

    {state.phase === "error" && <>
      <div className="mcp-proposal-heading">
        <span className="mcp-proposal-icon is-warning" aria-hidden="true"><CircleAlert size={18} /></span>
        <div><strong id={titleId}>MCP 连接确认</strong><p>{state.message}</p></div>
      </div>
      <button type="button" className="text-button" onClick={() => setAttempt(value => value + 1)}>重新检查</button>
    </>}

    {details?.status === "pending" && <>
      <div className="mcp-proposal-heading">
        <span className="mcp-proposal-icon" aria-hidden="true"><Cable size={18} /></span>
        <div>
          <strong id={titleId}>保存 MCP 连接</strong>
          <p>保存不会向此地址发出请求，也不会启用工具。</p>
        </div>
      </div>
      <ProposalDetails details={details} />
      {details.header_names.length > 0
        ? <fieldset className="mcp-proposal-credentials" disabled={busy !== null} aria-describedby={credentialsHintId}>
          <legend>认证信息（可选）</legend>
          <p id={credentialsHintId} className="mcp-proposal-hint">请在此填写，不要发到聊天里。也可全部留空，稍后到连接详情补填。</p>
          {details.header_names.map((name, index) => <label className="mcp-proposal-field" key={`${name}-${index}`}>
            <span>{name}</span>
            <input type="password" autoComplete="off" maxLength={8192} disabled={busy !== null}
              value={credentials[index] ?? ""}
              onChange={event => {
                const value = event.target.value;
                setCredentials(old => details.header_names.map((_, position) => position === index ? value : old[position] ?? ""));
              }} />
          </label>)}
        </fieldset>
        : null}
      {formError && <p className="mcp-proposal-error" role="alert">{formError}</p>}
      {reloadSuggested && <button type="button" className="text-button"
        onClick={() => setAttempt(value => value + 1)}>重新检查状态</button>}
      <div className="mcp-proposal-actions">
        <button type="button" className="secondary" disabled={busy !== null} onClick={() => void decide("cancel")}>
          {busy === "cancel" ? <Loader2 size={16} className="spin" aria-hidden="true" /> : <X size={16} aria-hidden="true" />}
          取消
        </button>
        <button type="button" className="primary" disabled={busy !== null} onClick={() => void decide("confirm")}>
          {busy === "confirm" ? <Loader2 size={16} className="spin" aria-hidden="true" /> : <Check size={16} aria-hidden="true" />}
          确认保存
        </button>
      </div>
      <span className="sr-only" role="status">
        {busy === "confirm" ? "正在保存 MCP 连接" : busy === "cancel" ? "正在取消保存" : ""}
      </span>
    </>}

    {details?.status === "confirmed" && <>
      <div className="mcp-proposal-heading">
        <span className="mcp-proposal-icon is-success" aria-hidden="true"><CircleCheck size={18} /></span>
        <div><strong id={titleId}>MCP 连接已保存</strong><p>打开连接详情可补填凭据、测试连接并授权工具。</p></div>
      </div>
      <ProposalDetails details={details} />
      <div className="mcp-proposal-actions">
        <Link className="secondary mcp-proposal-link" href={href ?? MCP_CONNECTION_LIST_HREF}>
          {href ? "打开连接详情" : "前往 MCP 列表"}<ChevronRight size={15} aria-hidden="true" />
        </Link>
      </div>
    </>}

    {details?.status === "cancelled" && <>
      <div className="mcp-proposal-heading">
        <span className="mcp-proposal-icon" aria-hidden="true"><X size={18} /></span>
        <div><strong id={titleId}>已取消保存 MCP 连接</strong>
          <p>{details.name ? `没有创建「${details.name}」，也不会连接该地址。` : "没有创建连接，也不会连接该地址。"}</p></div>
      </div>
      <div className="mcp-proposal-actions">
        <Link className="secondary mcp-proposal-link" href={MCP_CONNECTION_LIST_HREF}>查看 MCP 连接<ChevronRight size={15} aria-hidden="true" /></Link>
      </div>
    </>}

    {details?.status === "removed" && <>
      <div className="mcp-proposal-heading">
        <span className="mcp-proposal-icon" aria-hidden="true"><CircleAlert size={18} /></span>
        <div><strong id={titleId}>MCP 连接已删除</strong>
          <p>如果仍需要此连接，请重新发起创建。</p></div>
      </div>
      <div className="mcp-proposal-actions">
        <Link className="secondary mcp-proposal-link" href={MCP_CONNECTION_LIST_HREF}>查看 MCP 连接<ChevronRight size={15} aria-hidden="true" /></Link>
      </div>
    </>}
  </section>;
}
