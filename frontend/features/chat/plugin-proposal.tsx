"use client";

import { useEffect, useId, useRef, useState } from "react";
import Link from "next/link";
import { Download, Package } from "lucide-react";
import { ApiError, downloadFile } from "../../app/api";
import { fetchPluginPreview, installPlugin, pluginFailure, pluginPreviewPath } from "../extensions/plugins/plugin-api";
import { PluginPreviewContents } from "../extensions/plugins/plugin-preview";
import { pluginHref, pluginUuid, type PluginPreview } from "../extensions/plugins/plugin-state";
import "../extensions/plugins/plugins.css";

export function PluginProposal({ previewId }: { previewId: string }) {
  const headingId = useId();
  const active = useRef(false);
  const region = useRef<HTMLElement>(null);
  const [preview, setPreview] = useState<PluginPreview>();
  const [attempt, setAttempt] = useState(0);
  const [busy, setBusy] = useState("正在读取预览…");
  const [error, setError] = useState("");
  const [blocked, setBlocked] = useState(false);
  const id = pluginUuid(previewId);
  const path = id ? pluginPreviewPath(id) : "";

  useEffect(() => {
    if (!id) return;
    const controller = new AbortController();
    active.current = true;
    void fetchPluginPreview(path, { signal: controller.signal }, id).then(value => {
      if (controller.signal.aborted) return;
      setPreview(value);
    }, cause => {
      if (!controller.signal.aborted) setError(pluginFailure(cause, "无法读取安装预览，请刷新重试。"));
    }).finally(() => {
      if (!controller.signal.aborted) { active.current = false; setBusy(""); }
    });
    return () => controller.abort();
  }, [attempt, id, path]);

  async function perform(mode: "install" | "export") {
    if (active.current || preview?.status !== "pending") return;
    active.current = true;
    setBusy(mode === "install" ? "正在安装插件…" : "正在导出…");
    setError("");
    try {
      if (mode === "export") { await downloadFile(`${path}/export`, `${preview.manifest.id}.zip`); return; }
      const installed = await installPlugin(preview);
      const installedId = pluginUuid(installed.id);
      if (!installedId) throw new Error();
      setPreview({ ...preview, status: "installed", plugin_id: installedId });
      requestAnimationFrame(() => region.current?.focus({ preventScroll: true }));
    } catch (cause) {
      setError(pluginFailure(cause, mode === "install" ? "无法确认安装结果，请刷新后重试。" : "暂时无法导出 ZIP，请重试。"));
      if (mode === "install" || (cause instanceof ApiError && [404, 409].includes(cause.status))) setBlocked(true);
    } finally { active.current = false; setBusy(""); }
  }

  if (!id) return null;
  return <section ref={region} className="plugin-install-card" tabIndex={-1} aria-labelledby={headingId} aria-busy={Boolean(busy)}>
    <div className="plugin-install-card-heading"><Package size={18} aria-hidden="true" />
      <div><strong id={headingId}>{preview?.manifest.name ?? "插件安装预览"}</strong>
        {preview && <p className="plugin-dialog-note" role="status">{
          preview.status === "pending" ? "等待安装确认" : preview.status === "installed" ? "已安装" : "此插件已卸载"
        }</p>}
      </div>
    </div>
    {preview?.status === "pending" && <PluginPreviewContents preview={preview} />}
    {preview?.status === "removed" && <p>如需重新安装，请生成新的预览。</p>}
    {error && <p className="extension-error" role="alert">{error}</p>}
    <p className={busy ? "plugin-dialog-note" : "sr-only"} role="status">{busy}</p>
    <div className="plugin-actions">
      {preview?.status === "pending" && <>
        <button type="button" className="primary" disabled={Boolean(busy) || blocked} onClick={() => void perform("install")}>确认安装</button>
        <button type="button" className="secondary" disabled={Boolean(busy) || blocked} onClick={() => void perform("export")}>
          <Download size={16} aria-hidden="true" />导出 ZIP</button>
      </>}
      {preview?.status === "installed" && preview.plugin_id && <Link className="secondary" href={pluginHref(preview.plugin_id)}>查看插件</Link>}
      <button type="button" className="text-button" aria-disabled={Boolean(busy)} onClick={() => {
        if (active.current || busy) return;
        setPreview(undefined); setBusy("正在读取预览…"); setError(""); setBlocked(false); setAttempt(value => value + 1);
      }}>刷新安装状态</button>
    </div>
  </section>;
}
