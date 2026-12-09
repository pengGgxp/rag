/**
 * 扩展详情加载失败时统一面向用户的文案。
 *
 * 详情页只说明用户能做什么，不把后端内部错误或网络实现细节直接暴露到界面。
 */
export type ExtensionDetailKind = "skill" | "mcp";

const SUBJECT: Record<ExtensionDetailKind, string> = {
  skill: "Skill",
  mcp: "MCP 连接",
};

/** 中文后缀直接相连，拉丁字母结尾补空格，避免出现「MCP 连接 不存在」这种断句。 */
function withSuffix(subject: string, suffix: string) {
  return `${subject}${/[\u4e00-\u9fff]$/.test(subject) ? "" : " "}${suffix}`;
}

export function extensionDetailError(status: number | undefined, kind: ExtensionDetailKind): string {
  const subject = SUBJECT[kind];
  if (status === 401 || status === 403) return `当前无权打开此 ${subject}。`;
  if (status === 404) return withSuffix(subject, "不存在或已被移动，请返回列表重新打开。");
  if (status === 409) return withSuffix(subject, "已被其他入口修改，请重新加载后再操作。");
  if (status === 413) return withSuffix(subject, "内容超过可打开的大小限制。");
  if (status === 422) return withSuffix(`链接中的 ${subject}`, "信息无效，请返回列表重新打开。");
  return `暂时无法打开此 ${subject}，请重试。`;
}
