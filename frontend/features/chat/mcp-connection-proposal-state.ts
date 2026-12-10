// MCP 连接确认的纯逻辑：解析服务端状态、校验可选凭据、生成安全的内部链接。
// 组件与测试共用这里，避免把可验证的规则散落在 JSX 中。

const proposalStatuses = ["pending", "confirmed", "cancelled", "removed"] as const;
export type McpProposalStatus = (typeof proposalStatuses)[number];
export type McpProposalTransport = "streamable_http" | "sse";
export type McpProposalDecision = "confirm" | "cancel";

export type McpProposalDetails = {
  status: McpProposalStatus;
  name: string;
  url: string;
  transport: McpProposalTransport;
  // 仅包含请求头名称，服务端从不返回凭据值。
  header_names: string[];
  connection_id?: string;
};

export const MCP_CONNECTION_LIST_HREF = "/extensions?tab=mcp";

/** 校验并收窄 GET/POST 返回体，字段不全时不猜测。 */
export function mcpProposalDetails(value: unknown): McpProposalDetails | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (typeof record.status !== "string" || !proposalStatuses.includes(record.status as McpProposalStatus)) return null;
  if (typeof record.name !== "string" || typeof record.url !== "string") return null;
  if (record.transport !== "streamable_http" && record.transport !== "sse") return null;
  const names = record.header_names;
  if (!Array.isArray(names) || names.some(name => typeof name !== "string" || !name.trim())) return null;
  const connectionId = typeof record.connection_id === "string" && mcpProposalHref(record.connection_id) ? record.connection_id : undefined;
  if (record.status === "confirmed" && !connectionId) return null;
  return {
    status: record.status as McpProposalStatus,
    name: record.name,
    url: record.url,
    transport: record.transport,
    header_names: names as string[],
    ...(connectionId ? { connection_id: connectionId } : {}),
  };
}

/**
 * 把可选的认证输入转换为 POST 的 headers。
 * 全部留空表示先保存为待配置；部分填写时要求完整填写，避免发出半套凭据。
 */
export function mcpProposalCredentials(
  headerNames: readonly string[],
  values: readonly string[],
): { headers?: Record<string, string>; error?: string } {
  if (!headerNames.length) return {};
  const entries = headerNames.map((name, index) => [name, values[index] ?? ""] as const);
  const filled = entries.filter(([, value]) => value.trim() !== "");
  if (!filled.length) return {};
  if (filled.length !== entries.length) return { error: "请完整填写全部认证请求头，或全部留空稍后再配置。" };
  return { headers: Object.fromEntries(entries) };
}

/** 取消请求永远不携带认证信息；空凭据也不发送 headers 字段。 */
export function mcpProposalDecisionBody(decision: McpProposalDecision, headers?: Record<string, string>) {
  if (decision === "cancel") return { decision };
  return headers && Object.keys(headers).length ? { decision, headers } : { decision };
}

// 只接受能安全放进单个路由段的连接 ID，避免拼接出站内其他地址。
const connectionIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

export function mcpProposalHref(connectionId?: string): string | null {
  if (!connectionId || !connectionIdPattern.test(connectionId)) return null;
  return `/extensions/mcp/${encodeURIComponent(connectionId)}`;
}
