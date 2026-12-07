/**
 * 用户页只读取当前 `.skills/` 中的真实清单；平台目录、安装状态和可安装副本都已取消。
 * 列表项没有 UUID，详情以清单路径打开并由接口换回真实 UUID。
 */
export type SkillManifest = {
  path: string;
  manifest_path?: string;
  directory?: string;
  name: string | null;
  description: string;
  manifest_error?: string | null;
};

export function skillManifestPath(item: SkillManifest) {
  return item.manifest_path || item.path || "";
}

export function skillDirectory(item: SkillManifest) {
  if (item.directory) return item.directory;
  const path = skillManifestPath(item);
  const cut = path.lastIndexOf("/");
  return cut > 0 ? path.slice(0, cut) : "";
}

export function skillDisplayName(item: SkillManifest) {
  const name = item.name?.trim();
  if (name) return name;
  const folder = skillDirectory(item).split("/").pop() || "";
  return folder && folder !== ".skills" ? folder : "待修复的 Skill";
}

export function skillNeedsRepair(item: SkillManifest) {
  return Boolean(item.manifest_error);
}

export function skillKey(item: SkillManifest) {
  return skillManifestPath(item) || `${skillDirectory(item)}/${skillDisplayName(item)}`;
}

/** 搜索名称、用途、目录和清单路径；同一目录只有一个有效清单，不再按名称合并。 */
export function filterSkills(items: SkillManifest[], query: string) {
  const text = query.trim().toLocaleLowerCase();
  if (!text) return items;
  return items.filter(item => `${skillDisplayName(item)} ${item.name ?? ""} ${item.description} ${skillDirectory(item)} ${skillManifestPath(item)}`
    .toLocaleLowerCase().includes(text));
}
