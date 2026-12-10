"use client";
import { use } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { ArrowLeft } from "lucide-react";
import { WorkspaceHeader } from "../../../workspace-header";
import { SkillImport } from "../../skill-import";
import { SkillDetail } from "../../../../features/extensions/extension-list/skill-detail";
import { extensionReturnTo, skillAction, skillBackLabel } from "../../../../features/extensions/extension-list/list-state";

/** 保留既有 UUID 详情链接；列表入口现在使用按清单路径打开的新详情页。 */
export default function SkillPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const search = useSearchParams();
  const returnTo = extensionReturnTo(search.get("returnTo"));
  const action = skillAction(search.get("action"));
  if (id === "new") return <><WorkspaceHeader title="添加 Skill" /><div className="workspace-body extension-page"><div className="skill-detail-content"><Link className="extension-back" href={returnTo}><ArrowLeft size={16} aria-hidden="true" />{skillBackLabel(returnTo)}</Link><SkillImport /></div></div></>;
  return <SkillDetail id={id} returnTo={returnTo} initialAction={action} />;
}
