// 模型定价的共享类型与纯函数。
//
// 定价模型：#173
// - 共享模型（CatalogModel）只维护一份输入/缓存输入/输出基准积分；
// - 供应商连接有一个默认倍率，映射（上游模型别名）可设置覆盖倍率；
// - 覆盖倍率直接替代默认倍率，两者不相乘；清空覆盖即恢复继承。

import type { Policy } from "./model-types";

/** 模型定价维护的三种模型能力，顺序即界面展示顺序。 */
export const pricingCapabilities = [
  "llm_input_tokens",
  "llm_cached_input_tokens",
  "llm_output_tokens",
] as const;

export type PricingCapability = (typeof pricingCapabilities)[number];

/** 基准价输入/输出预览使用的两个能力；缓存输入只展示不单独预览。 */
export const previewCapabilities = [
  "llm_input_tokens",
  "llm_output_tokens",
] as const satisfies readonly PricingCapability[];

/** 共享模型的基准价与版本。 */
export type PricingModel = {
  id: string;
  name: string;
  version: number;
  configured: boolean;
  prices: Policy[];
};

/** 供应商连接的默认倍率。 */
export type PricingConnection = {
  id: string;
  name: string;
  version: number;
  default_multiplier: string;
};

/** 上游模型别名到共享模型的映射，带实际生效倍率与生效价。 */
export type PricingMapping = {
  id: string;
  name: string;
  model: string;
  model_id: string;
  connection_id: string;
  version: number;
  multiplier_override: string | null;
  effective_multiplier: string;
  effective_prices: Policy[];
};

export type PricingCatalog = {
  models: PricingModel[];
  connections: PricingConnection[];
  mappings: PricingMapping[];
};

export type PricingPreview = {
  effective_multiplier: string;
  effective_prices: Policy[];
};

export type PreviewRequest = {
  model_id: string;
  connection_id: string;
  mapping_id?: string;
  policies?: Pick<Policy, "capability" | "unit" | "unit_size" | "credits_per_unit" | "enabled">[];
  default_multiplier?: string;
  multiplier_override?: string | null;
};

/** 倍率输入的合法范围：0–1000，最多四位小数；空串在界面表示“继承默认倍率”。 */
export const multiplierPattern = /^(?:0|[1-9]\d{0,3})(?:\.\d{1,4})?$/;

/** 倍率上限的定点表示：1000.0000，即 4 位小数下的 10000000。 */
const multiplierLimit = "10000000";

/**
 * 校验倍率文本。
 *
 * Args:
 *   value: 用户输入的倍率文本，允许首尾空白。
 *
 * Returns:
 *   true 表示可提交；空串是“继承”语义，由调用方单独处理。
 *
 * Examples:
 *   >>> validMultiplier("0.8")
 *   true
 */
export function validMultiplier(value: string) {
  const text = value.trim();
  if (!multiplierPattern.test(text)) return false;
  // 补足到 4 位小数后按等长字符串比较，避免浮点误差，也不用 BigInt 字面量（target 为 ES2017）。
  const [whole, fraction = ""] = text.split(".");
  const fixed = `${whole}${fraction.padEnd(4, "0")}`.replace(/^0+(?=\d)/, "");
  return fixed.length < multiplierLimit.length
    || (fixed.length === multiplierLimit.length && fixed <= multiplierLimit);
}

/**
 * 去掉倍率多余的尾零，保持后端返回的紧凑写法。
 *
 * Args:
 *   value: 形如 "1.2000" 的倍率文本。
 *
 * Returns:
 *   形如 "1.2" 的紧凑文本；非法输入原样返回。
 */
export function compactMultiplier(value: string) {
  const text = value.trim();
  if (!/^\d+(?:\.\d+)?$/.test(text)) return value;
  // 只去掉小数部分的尾零，整数部分的 0 必须保留（"1000" 不能变成 "1"）。
  if (!text.includes(".")) return text;
  return text.replace(/0+$/, "").replace(/\.$/, "");
}

/**
 * 把倍率文本规范成固定小数位，用于“修改前 → 修改后”的并排比较。
 *
 * Args:
 *   value: 倍率文本。
 *
 * Returns:
 *   最多四位小数的展示文本；无法解析时原样返回。
 */
export function formatMultiplier(value: string | null) {
  if (value === null) return "继承";
  const text = compactMultiplier(value);
  if (!/^\d+(?:\.\d+)?$/.test(text)) return value;
  return `${text}×`;
}

/** 映射是否使用了覆盖倍率。 */
export function usesOverride(mapping: PricingMapping) {
  return mapping.multiplier_override !== null;
}

/**
 * 映射的实际倍率来源，用于界面区分“默认”和“覆盖”。
 *
 * Args:
 *   mapping: 带生效倍率的映射。
 */
export function multiplierSource(mapping: PricingMapping) {
  return usesOverride(mapping) ? "override" : "default";
}

/**
 * 按能力取出基准价；缺项时按未配置处理。
 *
 * Args:
 *   policies: 某一组价格。
 *   capability: 目标能力。
 */
export function priceOf(policies: Policy[], capability: PricingCapability) {
  return policies.find((policy) => policy.capability === capability) ?? null;
}

/**
 * 判断三项模型价格是否都已填写且启用，与后端 complete() 规则一致。
 *
 * Args:
 *   policies: 某一组价格。
 */
export function pricesComplete(policies: Policy[]) {
  return pricingCapabilities.every((capability) => {
    const price = priceOf(policies, capability);
    return Boolean(price && price.enabled && price.credits_per_unit !== null);
  });
}

/**
 * 写入前把价格整理成接口约定的最小字段集。
 *
 * Args:
 *   policies: 表单中的价格行。
 *
 * Returns:
 *   仅包含三项模型能力的价格数组，顺序固定。
 */
export function pricingPayload(policies: Policy[]) {
  return pricingCapabilities.flatMap((capability) => {
    const price = priceOf(policies, capability);
    return price
      ? [{
          capability: price.capability,
          unit: price.unit,
          unit_size: price.unit_size,
          credits_per_unit: price.credits_per_unit,
          enabled: price.enabled,
        }]
      : [];
  });
}

/**
 * 生成预览用的草稿价格，未改动的项回落到已保存值。
 *
 * Args:
 *   draft: 表单中的价格行。
 *   saved: 已保存的价格行。
 */
export function draftPrices(draft: Policy[], saved: Policy[]) {
  return pricingCapabilities.flatMap((capability) => {
    const base = priceOf(saved, capability);
    const next = priceOf(draft, capability) ?? base;
    if (!next) return [];
    return [{
      capability,
      unit: next.unit,
      unit_size: next.unit_size,
      credits_per_unit: next.credits_per_unit,
      enabled: next.enabled,
    }];
  });
}

/**
 * 某个模型被哪些供应商映射复用，决定改基准价会影响谁。
 *
 * Args:
 *   mappings: 全部映射。
 *   modelId: 共享模型 ID。
 */
export function mappingsOfModel(mappings: PricingMapping[], modelId: string) {
  return mappings.filter((mapping) => mapping.model_id === modelId);
}

/**
 * 某个供应商下的全部映射，决定改默认倍率会影响谁。
 *
 * Args:
 *   mappings: 全部映射。
 *   connectionId: 供应商连接 ID。
 */
export function mappingsOfConnection(mappings: PricingMapping[], connectionId: string) {
  return mappings.filter((mapping) => mapping.connection_id === connectionId);
}

/**
 * 改默认倍率时真正会变的映射：只影响继承默认倍率的那些。
 *
 * Args:
 *   mappings: 该供应商下的映射。
 */
export function affectedByDefault(mappings: PricingMapping[]) {
  return mappings.filter((mapping) => !usesOverride(mapping));
}

/**
 * 生成“生效价影响面”摘要，供保存前告知管理员。
 *
 * Args:
 *   mappings: 受影响的映射。
 *   connections: 供应商连接，用于显示名称。
 *
 * Returns:
 *   每个供应商一条摘要，未受影响的供应商不出现在结果中。
 *
 * Examples:
 *   >>> affectedSummary([], [])
 *   []
 */
export function affectedSummary(mappings: PricingMapping[], connections: PricingConnection[]) {
  const names = new Map(connections.map((connection) => [connection.id, connection.name]));
  const grouped = new Map<string, number>();
  for (const mapping of mappings)
    grouped.set(mapping.connection_id, (grouped.get(mapping.connection_id) ?? 0) + 1);
  return [...grouped].map(([connectionId, count]) => ({
    connectionId,
    connectionName: names.get(connectionId) ?? "供应商",
    count,
  }));
}

/**
 * 展示用的生效价文本；缺少生效价时回落到基准价。
 *
 * Args:
 *   base: 基准价行。
 *   effective: 生效价行。
 */
export function effectiveText(base: Policy | null, effective: Policy | null) {
  const value = effective?.credits_per_unit ?? base?.credits_per_unit ?? null;
  return value === null ? "待配置" : String(value);
}

/**
 * 把十进制文本拆成“整数部分 + 小数部分”，供精确乘法使用。
 *
 * 基准价最多 4 位小数、倍率最多 4 位小数，乘积最多 8 位小数，
 * 与后端 `Decimal * Decimal` 的精确结果一致，因此全程使用字符串乘法而不经过浮点数。
 *
 * Args:
 *   text: 形如 "100"、"0.8"、"12.3456" 的十进制文本。
 *
 * Returns:
 *   [整数部分, 小数部分]；文本不是普通十进制时返回 null。
 */
function decimalParts(text: string): [string, string] | null {
  const match = /^(\d+)(?:\.(\d+))?$/.exec(text.trim());
  if (!match) return null;
  return [match[1], match[2] ?? ""];
}

/**
 * 逐位相乘两个十进制数字串，结果按整数串返回。
 *
 * Args:
 *   left: 只含数字的字符串。
 *   right: 只含数字的字符串。
 *
 * Returns:
 *   不含前导零的乘积；任一为空串时返回 "0"。
 */
function multiplyDigits(left: string, right: string) {
  if (!left || !right) return "0";
  const result = new Array<number>(left.length + right.length).fill(0);
  for (let i = left.length - 1; i >= 0; i -= 1) {
    for (let j = right.length - 1; j >= 0; j -= 1) {
      const slot = i + j + 1;
      const total = Number(left[i]) * Number(right[j]) + result[slot];
      result[slot] = total % 10;
      result[slot - 1] += Math.floor(total / 10);
    }
  }
  const digits = result.join("").replace(/^0+(?=\d)/, "");
  return digits || "0";
}

/**
 * 把价格数字转成可靠的十进制文本。
 *
 * Args:
 *   value: 接口返回的价格数字或文本。
 *
 * Returns:
 *   不含指数记法的十进制文本；无法解析时返回 null。
 */
export function decimalText(value: number | string | null): string | null {
  if (value === null) return null;
  const text = typeof value === "number" ? String(value) : value;
  if (/e/i.test(text)) return typeof value === "number" ? value.toFixed(8).replace(/0+$/, "").replace(/\.$/, "") : null;
  return decimalParts(text) ? text : null;
}

/**
 * 精确计算“基准价 × 倍率”，得到生效价文本。
 *
 * Args:
 *   base: 基准价，接口返回的数字或文本。
 *   multiplier: 倍率文本，例如 "0.8"。
 *
 * Returns:
 *   去掉尾零的生效价文本；任一侧无法解析时返回 null。
 *
 * Examples:
 *   >>> multiplyPrice(100, "0.8")
 *   "80"
 */
export function multiplyPrice(base: number | string | null, multiplier: string | null) {
  const baseText = decimalText(base);
  const multiplierText = multiplier === null ? null : decimalText(multiplier);
  const left = baseText === null ? null : decimalParts(baseText);
  const right = multiplierText === null ? null : decimalParts(multiplierText);
  if (!left || !right) return null;
  const scale = left[1].length + right[1].length;
  return trimDecimal(scale, multiplyDigits(`${left[0]}${left[1]}`, `${right[0]}${right[1]}`));
}

/**
 * 把放大后的整数串还原成十进制文本，去掉小数尾零。
 *
 * Args:
 *   scale: 小数位数。
 *   value: 放大 10^scale 后的整数串。
 */
function trimDecimal(scale: number, value: string) {
  const digits = value.padStart(scale + 1, "0");
  const integer = digits.slice(0, digits.length - scale);
  const fraction = digits.slice(digits.length - scale).replace(/0+$/, "");
  return fraction ? `${integer}.${fraction}` : integer;
}

/**
 * 生效价展示文本，最多保留 8 位小数。
 *
 * Args:
 *   value: 基准价或生效价。
 */
export function formatEffective(value: number | string | null) {
  const text = decimalText(value);
  if (text === null) return "待配置";
  const [whole, fraction] = decimalParts(text)!;
  return trimDecimal(fraction.length, `${whole}${fraction}`);
}
