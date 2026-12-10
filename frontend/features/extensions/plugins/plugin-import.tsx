"use client";

import { useEffect, useRef, useState } from "react";
import { Download, FileArchive, FolderOpen } from "lucide-react";
import { ApiError, downloadFile } from "../../../app/api";
import { Dialog } from "../../../components/ui/dialog";
import { fetchPluginPreview, installPlugin, PLUGINS_API, pluginFailure, pluginJson, pluginPreviewPath } from "./plugin-api";
import { PluginPreviewContents } from "./plugin-preview";
import { pluginUploadBody, type Plugin, type PluginPreview } from "./plugin-state";

export function PluginImport({ onClose, onInstall, restoreFocusSelector }: {
  onClose: () => void; onInstall: (plugin: Plugin) => void; restoreFocusSelector: string;
}) {
  const zip = useRef<HTMLInputElement>(null);
  const folder = useRef<HTMLInputElement>(null);
  const previewHeading = useRef<HTMLHeadingElement>(null);
  const active = useRef(false);
  const [path, setPath] = useState("");
  const [source, setSource] = useState<{ label: string; path: string; options: RequestInit }>();
  const [preview, setPreview] = useState<PluginPreview>();
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [installBlocked, setInstallBlocked] = useState(false);

  useEffect(() => { if (preview) previewHeading.current?.focus(); }, [preview]);

  async function run(label: string, fallback: string, operation: () => Promise<void>, blockOnConflict = false) {
    if (active.current) return;
    active.current = true;
    setBusy(label);
    setError("");
    try { await operation(); }
    catch (cause) {
      setError(pluginFailure(cause, fallback));
      if (blockOnConflict && cause instanceof ApiError && [404, 409].includes(cause.status)) setInstallBlocked(true);
    } finally { active.current = false; setBusy(""); }
  }

  function read(next: NonNullable<typeof source>) {
    void run("正在生成预览…", "无法预览插件，请检查目录或文件后重试。", async () => {
      setSource(next);
      setPreview(undefined);
      setInstallBlocked(false);
      setPreview(await fetchPluginPreview(next.path, next.options));
    });
  }

  function choose(files: File[], isFolder: boolean) {
    if (!files.length) return;
    const body = pluginUploadBody(files, isFolder);
    if (!body) { setSource(undefined); setError("无法读取文件夹中的路径，请重新选择或使用 ZIP。"); return; }
    read({ label: isFolder ? files[0].webkitRelativePath.split("/")[0] : files[0].name,
      path: `${PLUGINS_API}/preview`, options: { method: "POST", body } });
  }

  return <Dialog title="添加插件" wide busy={Boolean(busy)} onClose={onClose} restoreFocusSelector={restoreFocusSelector}
    initialFocusSelector=".plugin-import-zip">
    <div className="plugin-dialog">
      <div className="plugin-dialog-body">
        {!preview ? <>
          <div className="plugin-actions" aria-label="上传插件">
            <button className="secondary plugin-import-zip" type="button" disabled={Boolean(busy)} onClick={() => zip.current?.click()}>
              <FileArchive size={16} aria-hidden="true" />选择 ZIP
            </button>
            <button className="secondary" type="button" disabled={Boolean(busy)} onClick={() => folder.current?.click()}>
              <FolderOpen size={16} aria-hidden="true" />选择文件夹
            </button>
            <input ref={zip} hidden type="file" accept=".zip,application/zip" onChange={event => {
              choose(Array.from(event.currentTarget.files ?? []), false); event.currentTarget.value = "";
            }} />
            <input ref={folder} hidden type="file" multiple {...{ webkitdirectory: "" }} onChange={event => {
              choose(Array.from(event.currentTarget.files ?? []), true); event.currentTarget.value = "";
            }} />
          </div>
          <form className="plugin-path-form" onSubmit={event => {
            event.preventDefault();
            const value = path.trim();
            if (value) read({ label: value, path: `${PLUGINS_API}/preview-workspace`, options: pluginJson("POST", { path: value }) });
          }}>
            <label>工作区插件目录<input type="text" value={path} maxLength={512} disabled={Boolean(busy)}
              placeholder="例如 plugins/my-plugin" onChange={event => setPath(event.target.value)} /></label>
            <button className="primary" type="submit" disabled={Boolean(busy) || !path.trim()}>预览工作区目录</button>
          </form>
          {source && <p className="plugin-dialog-note">所选来源：{source.label}</p>}
        </> : <>
          <h3 tabIndex={-1} ref={previewHeading}>{preview.manifest.name}</h3>
          <PluginPreviewContents preview={preview} />
        </>}
        {error && <p role="alert" className="extension-error">{error}</p>}
        <p role="status" className={busy ? "plugin-dialog-note" : "sr-only"}>{busy}</p>
      </div>
      <div className="modal-actions">
        {!preview ? <>
          <button className="secondary" type="button" disabled={Boolean(busy)} onClick={onClose}>取消</button>
          {error && source && <button className="secondary" type="button" disabled={Boolean(busy)} onClick={() => read(source)}>重新预览</button>}
        </> : <>
          <button className="secondary" type="button" disabled={Boolean(busy)} onClick={() => {
            setPreview(undefined); setError(""); requestAnimationFrame(() => document.querySelector<HTMLElement>(".plugin-import-zip")?.focus());
          }}>更换来源</button>
          {preview.status === "pending" && <>
            <button className="secondary" type="button" disabled={Boolean(busy)} onClick={() => void run(
              "正在导出…", "暂时无法导出 ZIP，请重试。", () => downloadFile(`${pluginPreviewPath(preview.preview_id)}/export`, `${preview.manifest.id}.zip`),
            )}><Download size={16} aria-hidden="true" />导出 ZIP</button>
            {installBlocked && source
              ? <button className="primary" type="button" disabled={Boolean(busy)} onClick={() => read(source)}>重新预览</button>
              : <button className="primary" type="button" disabled={Boolean(busy)} onClick={() => void run(
                "正在安装插件…", "暂时无法安装插件，请重试。", async () => onInstall(await installPlugin(preview)), true,
              )}>确认安装</button>}
          </>}
        </>}
      </div>
    </div>
  </Dialog>;
}
