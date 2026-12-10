"use client";
import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ArrowLeft, ChevronRight, FileCode2, FileText, FolderOpen, Loader2, Pencil, Save, Trash2 } from "lucide-react";
import ReactMarkdown from "react-markdown";
import { ApiError, request } from "../../../app/api";
import { WorkspaceHeader, WorkspaceSkeleton } from "../../../app/workspace-header";
import { useExtensionResource } from "../../../app/extensions/extension-data";
import { useAuth } from "../../../app/auth";
import { useAdminChanges } from "../../../app/admin/admin-changes";
import { Modal } from "../../../app/modal";
import { ResourcePreview } from "../../../app/resource-preview";
import type { ResourceFile } from "../../../app/resource-library";
import { bytes } from "../../../app/storage-types";
import { skillBackLabel, type SkillDetailAction } from "./list-state";
import { extensionDetailError } from "./detail-errors";
import { ExtensionError } from "./extension-error";

type SkillFile = { path: string; content: string };
export type SkillDetailData = {
  id: string;
  path?: string;
  name: string | null;
  description: string;
  markdown?: string;
  files?: SkillFile[];
  revision?: string;
  directory?: string;
  manifest_path?: string;
  manifest_error?: string | null;
};

/**
 * 工作区 Skill 详情：路径详情首开直接使用 by-path 返回的同一份详情，
 * UUID 只用于文件列表、编辑和删除；UUID 详情链接仍单独读取既有详情接口。
 */
export function SkillDetail({ id, returnTo, initialAction, initialDetail, reloadDetail }: {
  id: string;
  returnTo: string;
  initialAction: SkillDetailAction | null;
  /** 路径详情已经用一次 by-path 拿到完整详情，作为首开唯一数据源。 */
  initialDetail?: SkillDetailData;
  /** 仅路径详情需要：保存后静默重新解析同一清单路径，不卸载正在编辑的详情。 */
  reloadDetail?: () => Promise<SkillDetailData | null>;
}) {
  const router = useRouter();
  const { session } = useAuth();
  const canWrite = true;
  const fetched = useExtensionResource<SkillDetailData>(initialDetail ? null : `/agent/skills/${id}`);
  const files = useExtensionResource<ResourceFile[]>(`/agent/skills/${id}/files`);
  const [resolved, setResolved] = useState<SkillDetailData | null>(initialDetail ?? null);
  const [content, setContent] = useState("");
  const [revision, setRevision] = useState<string | undefined>();
  const [initialContent, setInitialContent] = useState("");
  const [deletePreview, setDeletePreview] = useState<{ files: number; directories: number; confirmation: string } | null>(null);
  const [preview, setPreview] = useState<ResourceFile | null>(null);
  const [discard, setDiscard] = useState(false);
  const [busy, setBusy] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [deleting, setDeleting] = useState(false);
  const [editing, setEditing] = useState(initialAction === "edit");
  const handledAction = useRef("");
  const dirty = content !== initialContent;
  useAdminChanges(dirty, busy);
  const data = initialDetail ? resolved : fetched.data;
  const loading = initialDetail ? false : fetched.loading;
  const loadError = initialDetail ? "" : fetched.error;
  const workspaceUrl = (directory: string) => `/resources?path=${encodeURIComponent(directory)}`;
  const workspaceFiles = files.data?.filter(file => file.path !== data?.manifest_path) ?? [];
  const actionKey = `${id}:${initialAction ?? ""}`;

  useEffect(() => {
    if (data?.markdown !== undefined) { setContent(data.markdown); setInitialContent(data.markdown); setRevision(data.revision); }
  }, [data]);
  useEffect(() => { setPreview(null); setNotice(""); setError(""); setEditing(initialAction === "edit"); }, [id, initialAction]);
  useEffect(() => {
    if (!data || !canWrite || initialAction !== "delete" || handledAction.current === actionKey) return;
    handledAction.current = actionKey;
    void beginDelete();
  }, [data, initialAction, actionKey, canWrite]);

  async function save() {
    if (!dirty || busy || !canWrite) return;
    setBusy(true); setSaving(true); setError(""); setNotice("");
    try {
      const value = await request<SkillDetailData>(`/agent/skills/${id}`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ content, revision, request_id: crypto.randomUUID() }) });
      setContent(value.markdown ?? content); setInitialContent(value.markdown ?? content); setRevision(value.revision); setNotice("已保存");
      await refreshDetail();
    } catch (cause) { setError(cause instanceof ApiError && cause.status === 409 ? "文件已被其他入口修改，请重新加载后再保存" : cause instanceof Error ? cause.message : "保存失败，请重试"); }
    finally { setBusy(false); setSaving(false); }
  }

  async function refreshDetail() {
    if (initialDetail) {
      const fresh = await reloadDetail?.();
      if (fresh) setResolved(fresh);
      return;
    }
    await fetched.reload();
  }

  async function remove() {
    setBusy(true); setError("");
    try { await request(`/agent/skills/${id}?confirmation=${encodeURIComponent(deletePreview?.confirmation || "")}&request_id=${crypto.randomUUID()}`, { method: "DELETE" }); setInitialContent(content); setDeleting(false); router.push(returnTo); }
    catch (cause) {
      const detailError = cause instanceof ApiError ? cause.detail as { preview?: typeof deletePreview } | undefined : undefined;
      if (detailError?.preview) { setDeletePreview(detailError.preview); setDeleting(true); }
      setError(cause instanceof Error ? cause.message : "删除失败，请重试"); setBusy(false);
    }
  }

  async function beginDelete() {
    const directory = fetched.data?.directory ?? resolved?.directory;
    if (!directory) { setError("无法确认 Skill 目录，请返回列表重新打开"); return; }
    setBusy(true); setError("");
    try { const value = await request<{ files: number; directories: number; confirmation: string }>("/resources/operations/delete-preview", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ paths: [directory] }) }); setDeletePreview(value); setDeleting(true); }
    catch (cause) { setError(cause instanceof Error ? cause.message : "无法确认删除范围，请重试"); }
    finally { setBusy(false); }
  }

  const feedback = <>{error && <div className="skill-detail-feedback extension-error" role="alert"><span>{error}</span><button id="skill-reload" className="secondary" disabled={busy} onClick={() => dirty ? setDiscard(true) : void refreshDetail()}>重新加载</button></div>}{notice && <p className="skill-detail-feedback" role="status">{notice}</p>}</>;

  return <>
    <WorkspaceHeader title={data?.name || (data ? "待修复的 Skill" : "Skill 详情")} />
    <div className="workspace-body extension-page skill-detail-page">
      <div className="skill-detail-content">
        <Link className="extension-back" href={returnTo}><ArrowLeft size={16} aria-hidden="true" />{skillBackLabel(returnTo)}</Link>
        {loading && !data ? <WorkspaceSkeleton /> : loadError
          ? <ExtensionError message={extensionDetailError(fetched.errorStatus, "skill")} retry={() => refreshDetail()} />
          : data && <>
          <section className="skill-detail-overview" aria-label="Skill 概要">
            {data.description && <p className="skill-detail-description">{data.description}</p>}
            {data.directory && <p className="skill-detail-location"><FolderOpen size={15} /><span>{data.directory}</span></p>}
            <div className="extension-actions">
              {canWrite && <button className={editing ? "secondary" : "primary"} disabled={busy || (editing && dirty)} onClick={() => setEditing(value => !value)}><Pencil size={16} />{editing ? "查看说明" : "编辑 Skill"}</button>}
              {data.directory && <Link className="secondary" href={workspaceUrl(data.directory)}><FolderOpen size={16} />在我的资源中查看</Link>}
            </div>
            {feedback}
          </section>
          {data.manifest_error && <p className="skill-detail-feedback extension-error" role="alert">{data.manifest_error}</p>}
          {!editing ? <section className="skill-detail-section" aria-labelledby="skill-instructions-title">
            <h2 id="skill-instructions-title">使用说明</h2>
            <div className="answer-markdown skill-detail-markdown"><ReactMarkdown skipHtml components={{
              img: ({ alt }) => <span>{alt || "包内图片"}</span>,
              a: ({ href, children }) => {
                if (href && /^https?:\/\//i.test(href)) return <a href={href} target="_blank" rel="noopener noreferrer">{children}</a>;
                let path = "";
                try { path = decodeURIComponent((href || "").split(/[?#]/)[0]).replace(/^(?:\.\/)+/, ""); } catch { /* 无效引用保持可读。 */ }
                const workspaceFile = workspaceFiles.find(file => file.path === `${data.directory}/${path}`);
                return workspaceFile ? <button className="skill-resource-link" data-skill-reference={encodeURIComponent(path)} onClick={() => setPreview(workspaceFile)}>{children}</button> : <span>{children}</span>;
              },
            }}>{(data.markdown || "暂无使用说明").replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, "")}</ReactMarkdown></div>
          </section> : data.markdown !== undefined && <section className="skill-detail-section skill-detail-editor" aria-labelledby="skill-editor-title">
            <div className="skill-detail-section-heading"><h2 id="skill-editor-title"><label htmlFor="skill-content">SKILL.md</label></h2><span className="skill-detail-muted">{canWrite ? "编辑文件" : "只读文件"}</span></div>
            <p className="skill-detail-file-path">{data.manifest_path || data.path}</p>
            <textarea id="skill-content" aria-label="Skill 内容" spellCheck={false} value={content} onChange={event => { setContent(event.target.value); setNotice(""); }} rows={14} readOnly={!canWrite} disabled={busy} />
            <div className="skill-detail-savebar"><span role="status" aria-live="polite">{saving ? "正在保存…" : dirty ? "有未保存的修改" : canWrite ? "没有未保存的修改" : "当前内容为只读"}</span>{canWrite && <button className="primary" disabled={busy || !dirty || !content.trim()} onClick={() => void save()}>{saving ? <Loader2 size={16} className="spin" /> : <Save size={16} />}保存</button>}</div>
          </section>}
          <section className="skill-detail-section" aria-labelledby="skill-files-title">
            <div className="skill-detail-section-heading"><h2 id="skill-files-title">包内文件</h2>{!files.loading && !files.error && <span className="skill-detail-muted">{workspaceFiles.length} 个附属文件</span>}</div>
            {files.loading ? <WorkspaceSkeleton /> : files.error
              ? <ExtensionError message="暂时无法加载附属文件，请重试。" retry={() => files.reload()} retryLabel="重新加载文件" />
              : <ul className="skill-detail-files">
              {workspaceFiles.map(file => {
                const path = file.path.slice((data.directory?.length || 0) + 1);
                return <li key={file.path}><button type="button" data-skill-file={encodeURIComponent(file.path)} data-resource-id={String(file.id)} aria-label={`查看 ${path}`} onClick={() => setPreview(file)}>
                  {/\.(py|js|ts|sh)$/i.test(path) ? <FileCode2 size={19} /> : <FileText size={19} />}<span className="skill-detail-file-copy"><strong>{path.split("/").pop()}</strong><small>{path}</small></span><span className="skill-detail-muted">{bytes(file.size_bytes)}</span><ChevronRight size={16} />
                </button></li>;
              })}
              {!workspaceFiles.length && <li className="skill-detail-muted skill-detail-no-files">没有附属文件</li>}
            </ul>}
          </section>
          {canWrite && <section className="skill-detail-danger" aria-label="删除 Skill"><div><h2>删除 Skill</h2><p>删除此目录及其中所有文件。</p></div><button id="skill-delete" className="danger" disabled={busy} onClick={() => void beginDelete()}><Trash2 size={16} />删除</button></section>}
          {deleting && <Modal title="删除 Skill" restoreFocusSelector="#skill-delete" busy={busy} onClose={() => setDeleting(false)}><div className="skill-detail-confirm"><p>{data.directory}</p><p>将删除 {deletePreview?.files} 个文件和 {deletePreview?.directories} 个文件夹。{dirty && "未保存的修改也会被放弃。"}</p>{error && <p className="extension-error" role="alert">{error}</p>}<div className="extension-actions"><button className="secondary" disabled={busy} onClick={() => setDeleting(false)}>取消</button><button className="danger" disabled={busy} onClick={() => void remove()}>确认删除</button></div></div></Modal>}
          {discard && <Modal title="重新加载文件" restoreFocusSelector="#skill-reload, #skill-content" onClose={() => setDiscard(false)}><div className="skill-detail-confirm"><p>放弃尚未保存的修改并重新加载？</p><div className="extension-actions"><button className="secondary" onClick={() => setDiscard(false)}>继续编辑</button><button className="danger" onClick={() => { setDiscard(false); setError(""); setNotice(""); void refreshDetail(); }}>放弃修改</button></div></div></Modal>}
          {preview && <ResourcePreview item={preview} scope={session.user.id} onClose={() => setPreview(null)}
            restoreFocusSelector={`[data-resource-id="${preview.id}"], [data-skill-reference="${encodeURIComponent(preview.path.slice((data.directory?.length || 0) + 1))}"]`} />}
        </>}
      </div>
    </div>
  </>;
}
