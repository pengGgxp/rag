"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { ArrowLeft, Download, RefreshCw } from "lucide-react";
import { ApiError, downloadFile, request } from "../../../app/api";
import { WorkspaceSkeleton } from "../../../app/workspace-header";
import type { MCPConnection } from "../../../app/extensions/extension-data";
import { Dialog } from "../../../components/ui/dialog";
import { mcpProposalCredentials, mcpProposalDecisionBody } from "../../chat/mcp-connection-proposal-state";
import { mcpHref } from "../extension-list/list-state";
import { useExtensionList } from "../extension-list/use-extension-list";
import { fetchPluginUninstall, pluginFailure, pluginJson, pluginMcpPath, pluginPath } from "./plugin-api";
import { PluginFileList } from "./plugin-preview";
import { pluginStatus, type Plugin, type PluginMcp, type PluginUninstall } from "./plugin-state";

const loadConnections = (signal: AbortSignal) => request<MCPConnection[]>("/agent/mcp", { signal, cache: "no-store" });
const bindingStatus = { ready: "已就绪", pending: "待配置", missing: "连接已移除" } as const;

export function PluginDetail({ id, listHref, onBack, onRemove }: {
  id: string; listHref: string; onBack: () => void; onRemove: () => void;
}) {
  const title = useRef<HTMLHeadingElement>(null);
  const path = pluginPath(id);
  const [plugin, setPlugin] = useState<Plugin>();
  const [attempt, setAttempt] = useState(0);
  const [loadError, setLoadError] = useState("");
  const [error, setError] = useState("");
  const [exporting, setExporting] = useState(false);
  const [removing, setRemoving] = useState(false);
  const loadPending = useRef(false);

  useEffect(() => {
    const controller = new AbortController();
    loadPending.current = true;
    void request<Plugin>(path, { signal: controller.signal, cache: "no-store" }).then(value => {
      if (!controller.signal.aborted) setPlugin(value);
    }, cause => {
      if (controller.signal.aborted) return;
      if (cause instanceof ApiError && [401, 403, 404].includes(cause.status)) setPlugin(undefined);
      setLoadError(pluginFailure(cause, "无法读取插件，请重试。"));
    }).finally(() => { if (!controller.signal.aborted) loadPending.current = false; });
    return () => controller.abort();
  }, [attempt, path]);

  const isLoaded = Boolean(plugin);
  useEffect(() => { if (isLoaded) title.current?.focus({ preventScroll: true }); }, [isLoaded]);

  function reload() {
    if (loadPending.current) return;
    setLoadError(""); setAttempt(value => value + 1);
  }

  return <div className="plugin-detail">
    <Link id="plugin-list-back" href={listHref} className="text-button plugin-back" onClick={event => {
      if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      event.preventDefault(); onBack();
    }}><ArrowLeft size={16} aria-hidden="true" />返回插件</Link>
    {loadError && <div className="extension-error"><p role="alert">{loadError}</p>
      <button className="secondary" type="button" onClick={reload}>重试</button></div>}
    {!plugin ? !loadError && <WorkspaceSkeleton /> : <>
      <header className="plugin-detail-heading">
        <div className="plugin-detail-title">
          <h2 ref={title} tabIndex={-1}>{plugin.manifest.name}</h2>
          <span className="plugin-status" data-status={plugin.status}>{pluginStatus[plugin.status]}</span>
        </div>
        <div className="plugin-actions">
          <button className="secondary" type="button" onClick={() => void (async () => {
            setExporting(true); setError("");
            try { await downloadFile(`${path}/export`, `${plugin.manifest.id}.zip`); }
            catch (cause) { setError(pluginFailure(cause, "暂时无法导出 ZIP，请重试。")); }
            finally { setExporting(false); }
          })()} disabled={exporting || removing || plugin.status === "missing"}>
            <Download size={16} aria-hidden="true" />{exporting ? "正在导出…" : "导出 ZIP"}
          </button>
          <button className="danger" id="plugin-uninstall" type="button" onClick={() => setRemoving(true)} disabled={exporting}>卸载插件</button>
        </div>
      </header>
      {error && <p className="extension-error" role="alert">{error}</p>}
      {plugin.manifest.description && <p className="plugin-detail-description">{plugin.manifest.description}</p>}
      <dl className="plugin-metadata"><div><dt>插件 ID</dt><dd>{plugin.manifest.id}</dd></div>
        <div><dt>工作区目录</dt><dd>{plugin.directory}</dd></div></dl>
      <section className="plugin-detail-section"><h3>Skills</h3>
        {plugin.manifest.skills.length ? <PluginFileList files={plugin.manifest.skills.map(item => item.path)} /> : <p className="plugin-detail-empty">未包含 Skill。</p>}
      </section>
      <section className="plugin-detail-section"><h3>MCP 模板</h3>
        {plugin.manifest.mcp.length ? <PluginBindings plugin={plugin} listHref={listHref} onUpdate={setPlugin} />
          : <p className="plugin-detail-empty">未包含 MCP 模板。</p>}
      </section>
      {removing && <UninstallPlugin plugin={plugin} onClose={() => setRemoving(false)} onRemove={onRemove} />}
    </>}
  </div>;
}

function PluginBindings({ plugin, listHref, onUpdate }: { plugin: Plugin; listHref: string; onUpdate: (value: Plugin) => void }) {
  const connections = useExtensionList(loadConnections);
  const detailHref = `${listHref}&plugin=${encodeURIComponent(plugin.id)}`;
  return <>
    <div className="plugin-bindings-toolbar">
      <button className="text-button" type="button" disabled={connections.loading} onClick={() => void connections.reload()}>
        <RefreshCw size={14} aria-hidden="true" />{connections.loading ? "正在加载连接…" : "刷新连接"}
      </button>
    </div>
    {connections.error && <p role="alert" className="extension-error">{connections.error === "access" ? "当前无权查看个人 MCP 连接。" : "无法读取个人 MCP 连接，请刷新重试。"}</p>}
    <div className="plugin-bindings">{plugin.manifest.mcp.map(template => <PluginBinding key={template.id} template={template}
      plugin={plugin} connections={connections.data ?? []} canBind={!connections.loading && !connections.error}
      detailHref={detailHref} onUpdate={onUpdate} />)}</div>
  </>;
}

function PluginBinding({ template, plugin, connections, detailHref, canBind, onUpdate }: {
  template: PluginMcp; plugin: Plugin; connections: MCPConnection[]; detailHref: string; canBind: boolean; onUpdate: (value: Plugin) => void;
}) {
  const binding = plugin.bindings[template.id];
  const connection = binding?.connection_id ?? "";
  const [selected, setSelected] = useState<string>();
  const [confirming, setConfirming] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const path = pluginMcpPath(plugin.id, template.id);
  const confirmId = `plugin-mcp-create-${template.id}`;
  const value = selected ?? connection;

  return <div className="plugin-binding">
    <div className="plugin-binding-heading"><h4>{template.name}</h4>
      <span className="plugin-status" data-status={connection || binding?.status === "missing" ? binding.status : "none"}>
        {connection || binding?.status === "missing" ? bindingStatus[binding.status] : "未绑定"}
      </span></div>
    <p className="plugin-binding-endpoint">{template.url}<span aria-hidden="true"> · </span>{template.transport === "sse" ? "SSE" : "Streamable HTTP"}</p>
    <form className="plugin-path-form" onSubmit={event => {
      event.preventDefault();
      if (value === connection || saving || !canBind) return;
      setSaving(true); setError(""); setNotice("");
      void request<Plugin>(path, pluginJson("PUT", { connection_id: value || null })).then(next => {
        setSelected(undefined); onUpdate(next); setNotice(value ? "已保存绑定。" : "已解除绑定。");
      }, cause => setError(pluginFailure(cause, "暂时无法更新绑定，请重试。"))).finally(() => setSaving(false));
    }}>
      <label>绑定现有连接<select value={value} disabled={!canBind || saving} onChange={event => setSelected(event.target.value)}>
        <option value="">不绑定</option>
        {connection && !connections.some(item => item.id === connection) && <option value={connection}>当前绑定</option>}
        {connections.map(item => <option key={item.id} value={item.id}>{item.name}{item.enabled ? "" : "（未启用）"}</option>)}
      </select></label>
      <button className="secondary" type="submit" disabled={!canBind || saving || value === connection}>
        {saving ? "正在保存…" : value ? "保存绑定" : "解除绑定"}
      </button>
    </form>
    <div className="plugin-actions">{connection
      ? <Link className="text-button" href={mcpHref(connection, detailHref)}>查看绑定的连接</Link>
      : <button className="text-button" id={confirmId} type="button" disabled={saving} onClick={() => setConfirming(true)}>从模板新增连接</button>}
    </div>
    {error && <p role="alert" className="extension-error">{error}</p>}
    {notice && <p role="status" className="plugin-binding-notice">{notice}</p>}
    {confirming && <ConfirmPluginConnection template={template} path={`${path}/confirm-connection`} restoreFocusSelector={`#${confirmId}`}
      onClose={() => setConfirming(false)} onSave={next => {
        setConfirming(false); setSelected(undefined); setNotice("已保存并绑定。请打开连接详情，检查并启用需要的工具。"); onUpdate(next);
      }} />}
  </div>;
}

function ConfirmPluginConnection({ template, path, restoreFocusSelector, onClose, onSave }: {
  template: PluginMcp; path: string; restoreFocusSelector: string; onClose: () => void; onSave: (value: Plugin) => void;
}) {
  const [credentials, setCredentials] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const pending = useRef(false);

  function submit(event: React.FormEvent) {
    event.preventDefault();
    if (pending.current) return;
    const result = mcpProposalCredentials(template.header_names, credentials);
    if (result.error) { setError(result.error); return; }
    pending.current = true; setBusy(true); setError("");
    void request<Plugin>(path, pluginJson("POST", mcpProposalDecisionBody("confirm", result.headers))).then(onSave,
      cause => setError(pluginFailure(cause, "暂时无法保存连接，请重试。")))
      .finally(() => { pending.current = false; setBusy(false); });
  }

  return <Dialog title="确认新增 MCP 连接" busy={busy} onClose={onClose} restoreFocusSelector={restoreFocusSelector}>
    <form className="plugin-dialog" onSubmit={submit}>
      <div className="plugin-dialog-body">
        <dl className="plugin-metadata"><div><dt>名称</dt><dd>{template.name}</dd></div>
          <div><dt>地址</dt><dd>{template.url}</dd></div>
          <div><dt>传输</dt><dd>{template.transport === "sse" ? "SSE" : "Streamable HTTP"}</dd></div></dl>
        <p className="plugin-dialog-note">保存并绑定连接不会访问此地址或启用工具。</p>
        {template.header_names.length > 0 && <fieldset className="plugin-credential-fields" disabled={busy}>
          <legend>认证请求头（可选）</legend>
          <p className="plugin-dialog-note">可以全部留空，稍后在连接详情中配置。</p>
          {template.header_names.map((name, index) => <label key={name}>{name}<input type="password" maxLength={8192}
            autoComplete="off" value={credentials[index] ?? ""} onChange={event => {
              const next = event.target.value;
              setCredentials(previous => template.header_names.map((_, i) => i === index ? next : previous[i] ?? ""));
            }} /></label>)}
        </fieldset>}
        {error && <p role="alert" className="extension-error">{error}</p>}
        {busy && <p role="status" className="plugin-dialog-note">正在保存连接…</p>}
      </div>
      <div className="modal-actions">
        <button type="button" className="secondary" disabled={busy} onClick={onClose}>取消</button>
        <button type="submit" className="primary" disabled={busy}>保存并绑定</button>
      </div>
    </form>
  </Dialog>;
}

function UninstallPlugin({ plugin, onClose, onRemove }: { plugin: Plugin; onClose: () => void; onRemove: () => void }) {
  const path = pluginPath(plugin.id);
  const [preview, setPreview] = useState<PluginUninstall>();
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [busy, setBusy] = useState(false);
  const [changed, setChanged] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    void fetchPluginUninstall(`${path}/uninstall-preview`, { signal: controller.signal }).then(value => {
      if (!controller.signal.aborted) setPreview(value);
    }, cause => {
      if (!controller.signal.aborted) setError(pluginFailure(cause, "无法读取卸载范围，请重试。"));
    });
    return () => controller.abort();
  }, [attempt, path]);

  function remove() {
    if (!preview || busy) return;
    setBusy(true); setError("");
    void request(`${path}`, pluginJson("DELETE", { confirmation: preview.confirmation })).then(onRemove, cause => {
      setChanged(cause instanceof ApiError && cause.status === 409);
      setError(pluginFailure(cause, "暂时无法卸载插件，请重试。"));
    }).finally(() => setBusy(false));
  }

  return <Dialog title="卸载插件" busy={busy} onClose={onClose} restoreFocusSelector="#plugin-uninstall" initialFocusSelector="#plugin-uninstall-cancel">
    <div className="plugin-dialog">
      <div className="plugin-dialog-body">
        <p className="plugin-dialog-lead">卸载「{plugin.manifest.name}」后，其扩展与下面列出的文件会一并移除。个人 MCP 连接不受影响。</p>
        {!preview && !error && <p role="status" className="plugin-dialog-note">正在检查卸载范围…</p>}
        {preview && <>
          {preview.modified && <p className="plugin-dialog-warning">插件目录已有改动，未列出的文件会保留。</p>}
          {preview.files.length > 0 ? <details className="plugin-dialog-details" open>
            <summary>将删除 {preview.files.length} 个文件</summary>
            <PluginFileList files={preview.files} /></details>
            : <p className="plugin-dialog-note">不会删除任何工作区文件。</p>}
        </>}
        {error && <p role="alert" className="extension-error">{error}</p>}
      </div>
      <div className="modal-actions">
        <button className="secondary" id="plugin-uninstall-cancel" type="button" disabled={busy} onClick={onClose}>取消</button>
        {error && (!preview || changed) ? <button type="button" className="secondary" onClick={() => {
          setPreview(undefined); setError(""); setChanged(false); setAttempt(value => value + 1);
        }}>重新检查</button> : <button className="danger" type="button" disabled={!preview || busy} onClick={remove}>
          {busy ? "正在卸载…" : "确认卸载"}</button>}
      </div>
    </div>
  </Dialog>;
}
