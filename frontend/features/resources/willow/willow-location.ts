// 资源库深链接里的目录路径规范化。
//
// 目录、搜索词与 `?file=` 的解析分别由 `features/resources/resource-navigation.ts`
// （目录 + 搜索词，同时负责写回地址）和 `app/workspace-file-link.ts`（文件 ID 的
// 同源与 UUID 校验）承担，这里不重复那两套规则，只补上本页真正新增的一条：
// 地址里的目录路径可能带多余斜杠、反斜杠或越界段，进资源库接口前要归一。
//
// 这个模块保持零依赖：它被 `node --test` 直接加载，导入其它无扩展名模块会解析失败，
// 而为了单测给生产代码加 `.ts` 扩展名又需要改 tsconfig。

/**
 * 规范化深链接里的目录路径。
 *
 * 反斜杠按斜杠处理（从地址栏复制出来偶尔会带），空段与多余斜杠被折叠，
 * 首尾斜杠被去掉：资源库接口要的是不带前导斜杠的相对路径。
 * `.`、`..` 这类会跳出资源库的段一律判定为无效路径并退回根目录，
 * 避免地址参数把界面带到资源库之外。
 *
 * Args:
 *     raw: 地址里的原始 `path` 参数值，已由 URLSearchParams 解码。
 *
 * Returns:
 *     规范化后的相对路径；无效或空路径返回空字符串（表示根目录）。
 */
export function normalizeDeepPath(raw: string | null | undefined): string {
  const segments = String(raw ?? "")
    .replace(/\\/g, "/")
    .split("/")
    .map((segment) => segment.trim())
    .filter(Boolean);
  if (segments.some((segment) => segment === "." || segment === "..")) return "";
  return segments.join("/");
}
