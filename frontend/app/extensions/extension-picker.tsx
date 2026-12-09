"use client";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { ChevronRight, Loader2, Puzzle, Sparkles, Wrench } from "lucide-react";
import { Dialog } from "../../components/ui/dialog";
import { Tooltip } from "../../components/ui/tooltip";
import type { ExtensionSelection } from "./extension-data";
import { useExtensionCatalog } from "./extension-catalog";
import "./extensions.css";

export function ExtensionPicker({ selection, disabled, supportsTools, onChange }: {
  selection: ExtensionSelection | null; disabled: boolean; supportsTools: boolean;
  onChange: (value: ExtensionSelection) => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const { skills, servers, loading, error: loadError, retry } = useExtensionCatalog(open);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const anchor = useRef<HTMLButtonElement>(null);
  useEffect(() => { if (disabled) setOpen(false); }, [disabled]);
  const effective = selection ?? { skill_ids: [],
    mcp_server_ids: servers.filter(item => item.enabled && item.allowed_tools.length).map(item => item.id) };
  const unavailable = effective.mcp_server_ids.filter(id => !servers.some(item => item.id === id && item.enabled && item.allowed_tools.length)).length;
  const enabledSkills = skills.filter(item => item.enabled);
  const enabledServers = servers.filter(item => item.enabled && item.allowed_tools.length);
  async function change(next: ExtensionSelection) {
    setSaving(true); setError("");
    try { await onChange(next); } catch (e) { setError(e instanceof Error ? e.message : "选择未保存"); }
    finally { setSaving(false); }
  }
  return <>
    <Tooltip content={supportsTools ? "选择对话扩展" : "当前模型无法使用扩展工具"}>
      <button ref={anchor} className="icon-button" type="button" aria-label="对话扩展" aria-expanded={open} aria-haspopup="dialog"
        disabled={disabled} onClick={() => setOpen(value => !value)}><Puzzle size={17} /></button>
    </Tooltip>
    {open && <Dialog title="对话扩展" anchor={anchor.current} onClose={() => setOpen(false)}>
      <div className="extension-picker-body">
        <div className="extension-picker-heading">
          <strong>对话扩展</strong>
          <small>Skill 与工具能力</small>
        </div>
        {!supportsTools && <p className="extension-picker-notice">当前模型无法使用扩展工具，选择支持工具调用的模型后即可使用。</p>}
        {loading ? <div className="extension-picker-loading"><Loader2 size={18} className="spin" aria-label="正在加载扩展" /><span>正在读取扩展…</span></div>
          : error || loadError ? <div className="extension-picker-error" role="alert"><p>{error || loadError}</p><button type="button" className="secondary" onClick={() => { setError(""); retry(); }}>重试</button></div> : <>
          <section className="extension-picker-section">
            <div className="extension-picker-section-title">
              <h3>我的 Skill</h3>
              <span>{enabledSkills.length}</span>
            </div>
            {enabledSkills.length ? <div className="extension-picker-list">
              {enabledSkills.map(item => (
                <div className="extension-picker-skill-chip" key={item.id}>
                  <Sparkles size={13} aria-hidden="true" />
                  <p>{item.name}</p>
                </div>
              ))}
            </div> : <p className="extension-picker-empty">暂无 Skill 资源</p>}
          </section>
          <section className="extension-picker-section">
            <div className="extension-picker-section-title">
              <h3>我的 MCP</h3>
              <span>{enabledServers.length}</span>
            </div>
            {enabledServers.length ? <div className="extension-picker-list">
              {enabledServers.map(item => <label className="extension-check extension-picker-item" key={item.id}>
                <span className="extension-picker-item-icon"><Wrench size={14} /></span>
                <span className="extension-picker-item-copy">{item.name}</span>
                <input type="checkbox" disabled={saving || !supportsTools} checked={effective.mcp_server_ids.includes(item.id)} onChange={e => void change({ ...effective,
                  mcp_server_ids: e.target.checked ? [...effective.mcp_server_ids, item.id] : effective.mcp_server_ids.filter(id => id !== item.id) })} />
              </label>)}
            </div> : <p className="extension-picker-empty">暂无已授权的 MCP</p>}
          </section>
          {!!unavailable && <p className="extension-picker-unavailable">{unavailable} 个已选扩展不可用 <button type="button" className="text-button" disabled={saving} onClick={() => void change({
            ...effective,
            mcp_server_ids: effective.mcp_server_ids.filter(id => servers.some(item => item.id === id && item.enabled && item.allowed_tools.length)),
          })}>移除</button></p>}
        </>}
        <div className="extension-picker-footer">
          <Link href="/extensions"><Puzzle size={14} /><span>管理扩展</span><ChevronRight size={14} /></Link>
        </div>
      </div>
    </Dialog>}
  </>;
}
