"use client";
import { Suspense, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import Link from "next/link";
import { ArrowLeft } from "lucide-react";
import { useSearchParams } from "next/navigation";
import { ApiError, request } from "../../../api";
import { WorkspaceHeader, WorkspaceSkeleton } from "../../../workspace-header";
import { SkillDetail, type SkillDetailData } from "../../../../features/extensions/extension-list/skill-detail";
import { readWorkspaceSkillSearch } from "../../../../features/extensions/extension-list/list-state";

type ResolveState = { data: SkillDetailData | null; error: string; loading: boolean };

function resolveError(cause: unknown) {
  if (cause instanceof ApiError) {
    if (cause.status === 401 || cause.status === 403) return "当前无权打开此 Skill。";
    if (cause.status === 404) return "Skill 不存在或已被移动，请返回列表重新打开。";
    if (cause.status === 422) return "链接中的 Skill 路径无效，请返回列表重新打开。";
    if (cause.status === 413) return "Skill 清单超过可打开的大小限制。";
  }
  return cause instanceof Error ? cause.message : "无法打开 Skill，请重试。";
}

/** 同一清单路径的并发解析共享一个请求，StrictMode 的开发期双挂载也只发一次。 */
const inFlight = new Map<string, Promise<SkillDetailData>>();
function fetchSkillDetail(path: string) {
  const active = inFlight.get(path);
  if (active) return active;
  let pending: Promise<SkillDetailData>;
  pending = request<SkillDetailData>(`/agent/skills/by-path?path=${encodeURIComponent(path)}`, { cache: "no-store" })
    .finally(() => { if (inFlight.get(path) === pending) inFlight.delete(path); });
  inFlight.set(path, pending);
  return pending;
}

/** 用清单路径换回真实 UUID 和正文；之后沿用现有 UUID 文件、编辑与删除接口。 */
function useSkillByPath(path: string) {
  const [state, setState] = useState<ResolveState>({ data: null, error: "", loading: Boolean(path) });
  const sequence = useRef(0);
  const load = useCallback(async (quiet = false): Promise<SkillDetailData | null> => {
    const current = ++sequence.current;
    if (!path) { if (!quiet) setState({ data: null, error: "", loading: false }); return null; }
    // 保存后的静默刷新不切走详情，避免正在编辑的页面被骨架屏卸载。
    if (!quiet) setState(previous => ({ ...previous, error: "", loading: true }));
    try {
      const data = await fetchSkillDetail(path);
      if (current === sequence.current) setState({ data, error: "", loading: false });
      return data;
    } catch (cause) {
      if (current !== sequence.current) return null;
      if (quiet) return null;
      setState({ data: null, error: resolveError(cause), loading: false });
      return null;
    }
  }, [path]);
  useEffect(() => { void load(false); return () => { sequence.current++; }; }, [load]);
  return { ...state, reload: () => load(false), refresh: () => load(true) };
}

function SkillShell({ children, error, retry, returnTo }: {
  children?: ReactNode;
  error?: string;
  retry?: () => void;
  returnTo: string;
}) {
  return <>
    <WorkspaceHeader title="Skill 详情" />
    <div className="workspace-body extension-page skill-detail-page">
      <div className="skill-detail-content">
        <Link className="extension-back" href={returnTo}><ArrowLeft size={16} />返回 Skill 仓库</Link>
        {error ? <div className="extension-error" role="alert"><span>{error}</span>{retry && <button className="secondary" onClick={retry}>重试</button>}</div> : children}
      </div>
    </div>
  </>;
}

function WorkspaceSkill() {
  const search = useSearchParams();
  const { path, action, returnTo } = readWorkspaceSkillSearch(search.toString());
  const resolved = useSkillByPath(path);
  if (!path) return <SkillShell returnTo={returnTo} error="链接缺少 Skill 路径，请返回列表重新打开。" />;
  if (resolved.loading) return <SkillShell returnTo={returnTo}><WorkspaceSkeleton /></SkillShell>;
  if (resolved.error) return <SkillShell returnTo={returnTo} error={resolved.error} retry={() => void resolved.reload()} />;
  if (!resolved.data?.id) return <SkillShell returnTo={returnTo} error="没有找到这个 Skill，请返回列表重新打开。" />;
  return <SkillDetail key={path} id={resolved.data.id} initialDetail={resolved.data} reloadDetail={resolved.refresh}
    returnTo={returnTo} initialAction={action} />;
}

export default function WorkspaceSkillPage() {
  return <Suspense fallback={<SkillShell returnTo="/extensions"><WorkspaceSkeleton /></SkillShell>}>
    <WorkspaceSkill />
  </Suspense>;
}
