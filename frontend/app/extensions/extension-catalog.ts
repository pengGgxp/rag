"use client";
import { useEffect, useState } from "react";
import { ApiError, request } from "../api";
import { useAuth } from "../auth";
import type { MCPConnection, WorkbenchStatus } from "./extension-data";

type SkillSummary = { id: string; name: string; description: string; enabled: boolean };
/**
 * GET /agent/skills 现在返回工作区清单而不是目录文件；清单没有 UUID，
 * 对话里只把真实清单路径当作稳定标识用于展示和插入，不影响 MCP 选择。
 */
type WorkspaceSkill = {
  path?: string;
  manifest_path?: string;
  name: string | null;
  description?: string;
  manifest_error?: string | null;
};

export function useExtensionCatalog(open: boolean) {
  const { session } = useAuth();
  const [skills, setSkills] = useState<SkillSummary[]>([]);
  const [servers, setServers] = useState<MCPConnection[]>([]);
  const [workbench, setWorkbench] = useState<WorkbenchStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    setLoading(true); setError(""); setSkills([]); setServers([]);
    Promise.all([request<WorkspaceSkill[]>("/agent/skills", { signal: controller.signal }),
      request<MCPConnection[]>("/agent/mcp", { signal: controller.signal }),
      request<WorkbenchStatus>("/question-workbench", { signal: controller.signal })])
      .then(([s, m, w]) => {
        if (controller.signal.aborted) return;
        // 损坏或缺少名称的清单不在聊天扩展中出现，由用户页提示修复。
        setSkills(s.filter(item => item.name && !item.manifest_error).map(item => ({
          id: item.manifest_path ?? item.path ?? item.name ?? "",
          name: item.name ?? "", description: item.description ?? "", enabled: true,
        })));
        setServers(m); setWorkbench(w);
      })
      .catch(e => { if (!controller.signal.aborted) setError(e instanceof ApiError ? e.message : "扩展加载失败，请重试"); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [open, attempt, session.user.id]);
  return { skills, servers, workbench, loading, error, retry: () => setAttempt(value => value + 1) };
}

export async function grantWorkbench(status: WorkbenchStatus | null): Promise<boolean> {
  if (!status?.available) throw new Error("题目工作台暂不可用");
  if (status.enabled) return true;
  if (!window.confirm("允许模型读取、新建和修改你的题目与试卷，并生成可下载文件？只有本会话选择后才会提供这些工具；你可以随时撤销授权。")) return false;
  await request("/question-workbench/grant", { method: "PUT", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ enabled: true, version: status.version, acknowledge: true }) });
  return true;
}
