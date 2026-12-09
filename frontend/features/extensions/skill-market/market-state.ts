/**
 * Skill 市场的前端纯逻辑：本地搜索与筛选、按工作区同名清单判断已安装、
 * 安装失败分类。这里不直接发请求，也不依赖浏览器对象，便于单元测试。
 */
import type { SkillManifest } from "../../../app/extensions/skill-catalog";

export type MarketVersion = number;

export type MarketSkillSummary = {
  id: string;
  name: string;
  manifest_name?: string | null;
  description: string;
  version: MarketVersion;
};

export type MarketSkillFile = { path: string; size: number };

export type MarketSkillDetail = MarketSkillSummary & {
  markdown?: string;
  manifest_description?: string | null;
  files?: MarketSkillFile[];
};

export type InstallResult = {
  already_installed: boolean;
  directory: string;
  /** 清单文件路径（文件），不是目录；目录用 directory。 */
  manifest_paths: string[];
};

export type MarketStatus = "" | "installed" | "uninstalled";
export type MarketFilters = { q: string; status: MarketStatus };

export const marketStatusOptions = [
  { value: "", label: "全部" },
  { value: "installed", label: "已安装" },
  { value: "uninstalled", label: "未安装" },
] as const satisfies readonly { value: MarketStatus; label: string }[];

/**
 * 与后端保持一致的名称归一化：去掉显式字符集的首尾字符，且只把 ASCII A-Z
 * 转成小写；全角字母和其它 Unicode 字符原样保留。
 */
const NAME_TRIM = /^[ \t\n\r\v\f\u00a0\u3000]+|[ \t\n\r\v\f\u00a0\u3000]+$/g;

export function normalizeSkillName(value: unknown): string {
  return typeof value === "string" ? value.replace(NAME_TRIM, "").replace(/[A-Z]/g, letter => letter.toLowerCase()) : "";
}

/**
 * 工作区中的同名副本：目录用于资源定位，清单路径用于打开真实副本。
 * 同名清单可能有多份，按发现顺序去重。
 */
export type InstalledCopy = { directory: string; manifestPath: string };
export type InstalledIndex = Map<string, InstalledCopy[]>;

/** 损坏或缺少名称的清单不参与“已安装”判断，避免把待修复项当成可用的安装状态。 */
export function installedIndex(skills: SkillManifest[]): InstalledIndex {
  const copiesByName = new Map<string, InstalledCopy[]>();
  for (const skill of skills) {
    if (skill.manifest_error) continue;
    const name = normalizeSkillName(skill.name);
    const directory = skill.directory || manifestDirectory(skill.manifest_path || skill.path);
    if (!name || !directory) continue;
    const manifestPath = skill.manifest_path || skill.path || "";
    const copies = copiesByName.get(name) ?? [];
    if (!copies.some(copy => copy.directory === directory && copy.manifestPath === manifestPath)) {
      copies.push({ directory, manifestPath });
    }
    copiesByName.set(name, copies);
  }
  return copiesByName;
}

export function installedCopies(item: MarketSkillSummary, index: InstalledIndex): InstalledCopy[] {
  return index.get(normalizeSkillName(item.manifest_name || item.name)) ?? [];
}

export function installedPaths(item: MarketSkillSummary, index: InstalledIndex): string[] {
  return installedCopies(item, index).map(copy => copy.directory);
}

/** 安装结果返回的是清单文件路径；并入目录型索引前先取所在目录。 */
export function manifestDirectory(path: string): string {
  const normalized = path.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  const cut = normalized.lastIndexOf("/");
  return cut > 0 ? normalized.slice(0, cut) : "";
}

/**
 * 安装成功后先把服务端返回的真实目录并入索引，等发现接口刷新后再以真实清单为准。
 * additions.paths 必须是目录（清单文件路径先用 manifestDirectory 映射）。
 */
export function mergeInstalledPaths(index: InstalledIndex, additions: { name: string; paths: string[] }[]): InstalledIndex {
  if (!additions.length) return index;
  const next = new Map(index);
  for (const addition of additions) {
    const name = normalizeSkillName(addition.name);
    if (!name) continue;
    const copies = next.get(name) ?? [];
    const merged = [...copies];
    for (const path of addition.paths) {
      const directory = path.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
      if (directory && !merged.some(copy => copy.directory === directory)) {
        merged.push({ directory, manifestPath: "" });
      }
    }
    if (merged.length) next.set(name, merged);
  }
  return next;
}

/**
 * 市场搜索只匹配名称与简介，不匹配 id、版本或内部字段。
 * 工作区状态未知时 `statusKnown=false`，此时不做安装状态过滤，绝不把 unknown 当成未安装。
 */
export function filterMarketSkills(
  items: MarketSkillSummary[],
  filters: MarketFilters,
  index: InstalledIndex,
  statusKnown = true,
): MarketSkillSummary[] {
  const query = normalizeSkillName(filters.q);
  const status = statusKnown ? filters.status : "";
  return items.filter(item => {
    const paths = installedPaths(item, index);
    if (status === "installed" && !paths.length) return false;
    if (status === "uninstalled" && paths.length) return false;
    if (!query) return true;
    return normalizeSkillName(`${item.name} ${item.description}`).includes(query);
  });
}

export function hasMarketFilters(filters: MarketFilters): boolean {
  return Boolean(filters.q || filters.status);
}

export type InstallFailure = {
  message: string;
  /** 网络、429、503 等可安全重试；重试必须复用同一 request_id。 */
  retryable: boolean;
  /** 工作区已有同名或包状态冲突，需要刷新后重新操作。 */
  conflict: boolean;
  /** 市场版本或下架状态已经变化，需要重新读取市场。 */
  refreshMarket: boolean;
};

function detailMessage(detail: unknown): string {
  if (typeof detail === "string" && detail.trim()) return detail;
  if (detail && typeof detail === "object" && "message" in detail) {
    const message = (detail as { message?: unknown }).message;
    if (typeof message === "string" && message.trim()) return message;
  }
  return "";
}

function detailRetryable(detail: unknown): boolean | null {
  if (detail && typeof detail === "object" && "retryable" in detail) {
    return (detail as { retryable?: unknown }).retryable === true;
  }
  return null;
}

/** 把安装接口错误映射为可执行的提示；状态来自 ApiError，detail 为 FastAPI 错误体。 */
export function installFailure(status: number, detail?: unknown): InstallFailure {
  const message = detailMessage(detail);
  const retryable = detailRetryable(detail);
  switch (status) {
    case 401:
    case 403:
      return { message: message || "当前账号无权安装该 Skill。", retryable: false, conflict: false, refreshMarket: false };
    case 404:
      return { message: message || "该 Skill 已从市场下架或不存在，请刷新市场后重试。", retryable: false, conflict: false, refreshMarket: true };
    case 409: {
      const code = detail && typeof detail === "object" && "code" in detail ? (detail as { code?: unknown }).code : undefined;
      const versionConflict = code === "market_version_conflict";
      return {
        message: message || (versionConflict ? "市场版本已更新，请刷新后重新安装。" : "安装未完成，请刷新工作区后重试。"),
        retryable: false,
        conflict: true,
        refreshMarket: versionConflict,
      };
    }
    case 413:
      return { message: message || "存储空间不足，无法安装该 Skill。", retryable: false, conflict: false, refreshMarket: false };
    case 422:
      return { message: message || "该 Skill 暂时无法安装，请刷新市场后重试。", retryable: false, conflict: false, refreshMarket: true };
    case 429:
      return { message: message || "请求过于频繁，请稍后重试。", retryable: true, conflict: false, refreshMarket: false };
    case 503:
      return { message: message || "工作区存储暂不可用，请稍后重试。", retryable: true, conflict: false, refreshMarket: false };
    default:
      return {
        message: message || (status >= 500 ? "服务暂时不可用，请稍后重试。" : "安装失败，请稍后重试。"),
        retryable: retryable ?? (status === 0 || status >= 500),
        conflict: false,
        refreshMarket: false,
      };
  }
}

/** 同一安装操作在可重试失败后复用同一请求标识，避免重复写入。 */
export function installRequestId(): string {
  return globalThis.crypto.randomUUID();
}

export function formatMarketVersion(version: MarketVersion): string {
  return Number.isFinite(version) ? `v${version}` : "";
}
