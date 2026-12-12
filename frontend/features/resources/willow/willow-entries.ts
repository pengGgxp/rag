// Willow 预览与正式资源页共用的条目归类工具。
//
// 正式页在 `app/resource-library.tsx` 里内联了同样的类型名映射；这里抽成纯函数，
// 让对照预览在展示类型和图标时与正式页保持一致，也便于单测覆盖。
// 只处理展示语义，不涉及请求或状态。

export type ResourceEntry = {
  kind: "file" | "directory";
  name: string;
  path: string;
  content_type?: string;
  size_bytes?: number;
  updated_at?: string;
  source?: string;
  revision?: string | null;
};

const typeLabels: Record<string, string> = {
  md: "Markdown", txt: "文本文档", pdf: "PDF 文档", doc: "Word 文档", docx: "Word 文档",
  xlsx: "Excel 表格", csv: "CSV 表格", py: "Python 脚本", js: "JavaScript", ts: "TypeScript", zip: "压缩包",
};

/** 取小写扩展名；没有扩展名时返回空串。 */
export function extensionOf(path: string) {
  const name = path.split("/").pop() ?? path;
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
}

/**
 * 条目的中文类型名，与正式资源页一致。
 *
 * Args:
 *   entry: 目录或文件条目；文件不带 content_type 时按扩展名推断。
 *
 * Returns:
 *   可直接展示的类型名，例如「文件夹」「Markdown」「PNG 文件」。
 */
export function entryType(entry: Pick<ResourceEntry, "kind" | "path" | "name">) {
  if (entry.kind === "directory") return "文件夹";
  const extension = extensionOf(entry.name || entry.path);
  return typeLabels[extension] || (extension ? `${extension.toUpperCase()} 文件` : "文件");
}

/** 来源标识到展示名的映射，与正式资源页的来源筛选一致。 */
export const sourceLabels: Record<string, string> = {
  chat_upload: "对话上传",
  resource_upload: "文件上传",
  model_output: "模型生成",
  platform: "平台 Skill",
};

export function sourceLabel(source?: string) {
  if (!source) return "";
  return sourceLabels[source] || "";
}

const textExtensions = new Set(["md", "txt", "csv", "json", "py", "js", "ts", "tsx", "jsx", "html", "css", "sh", "yaml", "yml", "log", "xml"]);

/**
 * 判断能否按文本编辑。
 *
 * 与正式页的判定一致：`text/*` 或已知文本扩展名。扩展名判定的文件在进入编辑器前
 * 仍需按路径登记身份并读取正文，读取失败时回落到预览。
 */
export function isEditableText(entry: Pick<ResourceEntry, "kind" | "path" | "content_type">) {
  if (entry.kind !== "file") return false;
  if (entry.content_type?.startsWith("text/")) return true;
  return textExtensions.has(extensionOf(entry.path));
}

/** 字节数的 KiB/MiB 展示，与正式资源页的显示口径一致。 */
export function formatBytes(value?: number | null) {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return "";
  if (value >= 1024 * 1024) return `${(value / 1024 / 1024).toFixed(1)} MiB`;
  if (value >= 1024) return `${Math.max(1, Math.round(value / 1024))} KiB`;
  return `${value} B`;
}

/** 修改时间按本地时区展示；缺失时返回空串，由界面显示占位符。 */
export function formatDate(value?: string) {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleString("zh-CN", { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
}

/**
 * 为新项目生成一个当前目录里不冲突的默认名称。
 *
 * Args:
 *   kind: 文件夹或文本文档。
 *   existing: 当前目录已加载的条目名。
 *
 * Returns:
 *   类似「新建文件夹」「新建文件夹 (2)」「新建文本文档.txt」的名称。
 */
export function defaultName(kind: "directory" | "file", existing: Iterable<string>) {
  const names = new Set(existing);
  const base = kind === "directory" ? "新建文件夹" : "新建文本文档.txt";
  const withIndex = (index: number) => (kind === "directory" ? `${base} (${index})` : `新建文本文档 (${index}).txt`);
  if (!names.has(base)) return base;
  for (let index = 2; index < 1000; index++) {
    const candidate = withIndex(index);
    if (!names.has(candidate)) return candidate;
  }
  return withIndex(Date.now());
}

/** 拼父子路径；父路径为根时直接返回名称。 */
export function joinPath(parent: string, name: string) {
  return parent ? `${parent}/${name}` : name;
}

/** 取父路径；顶层返回空串。 */
export function parentPath(path: string) {
  const index = path.lastIndexOf("/");
  return index <= 0 ? "" : path.slice(0, index);
}
