"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { ArrowRight, Check, CircleAlert, Loader2, Save, Scale } from "lucide-react";
import Link from "next/link";
import { ApiError, request } from "../../api";
import { AdminHeading, AdminLoad, json, useAdminResource } from "../admin-ui";
import { useAdminChanges } from "../admin-changes";
import { PolicyTable } from "../../policy-table";
import { policyLabels, type Policy } from "../../model-types";
import { validCredits } from "../../credit-format";
import {
  affectedByDefault,
  compactMultiplier,
  formatEffective,
  formatMultiplier,
  mappingsOfConnection,
  mappingsOfModel,
  priceOf,
  pricesComplete,
  pricingCapabilities,
  pricingPayload,
  usesOverride,
  validMultiplier,
  draftPrices,
  type PricingCatalog,
  type PricingConnection,
  type PricingMapping,
  type PricingModel,
  type PreviewRequest,
} from "../../model-pricing";
import { usePricingPreview } from "./use-pricing-preview";
import "../../billing.css";
import "./model-pricing.css";

const root = "/site/admin/model-pricing";
const defaultMultiplierHint = "必填，范围 0–1000，最多 4 位小数；0 表示该供应商按 0 积分结算。";

type Notice = { kind: "success" | "error"; text: string };

const errorText = (error: unknown, fallback: string) =>
  error instanceof Error ? error.message : fallback;

/** 保存前预览：分别展示输入、输出的生效价及其倍率来源。 */
function PricingPreviewPanel({ request: body, enabled, title, impact }: {
  request: PreviewRequest | null;
  enabled: boolean;
  title: string;
  impact?: string[];
}) {
  const preview = usePricingPreview(body, enabled);
  if (!enabled) return null;
  if (preview.failed) return <div className="pricing-preview" data-kind="error" role="alert">
    <div className="pricing-preview-heading"><strong>{title}</strong></div>
    <p className="pricing-preview-impact">{preview.error}</p>
  </div>;
  const input = preview.quote ? priceOf(preview.quote.effective_prices, "llm_input_tokens") : null;
  const output = preview.quote ? priceOf(preview.quote.effective_prices, "llm_output_tokens") : null;
  return <div className="pricing-preview" role="status" aria-busy={preview.calculating}>
    <div className="pricing-preview-heading">
      <strong>{title}</strong>
      {preview.quote
        ? <small>实际倍率 {formatMultiplier(preview.quote.effective_multiplier)}</small>
        : preview.calculating ? <small>正在计算生效价</small> : null}
    </div>
    <dl className="pricing-preview-prices">
      <div><dt>输入生效价</dt><dd>{formatEffective(input?.credits_per_unit ?? null)}<small>积分 / 千 Token</small></dd></div>
      <div><dt>输出生效价</dt><dd>{formatEffective(output?.credits_per_unit ?? null)}<small>积分 / 千 Token</small></dd></div>
    </dl>
    {impact && impact.length > 0 && <div className="pricing-preview-impact">保存后影响：
      <ul>{impact.map((item) => <li key={item}>{item}</li>)}</ul></div>}
  </div>;
}

export function ModelPricingBoard() {
  const resource = useAdminResource<PricingCatalog>(root);
  const [catalog, setCatalog] = useState<PricingCatalog | null>(null);
  const [modelId, setModelId] = useState("");
  const [connectionId, setConnectionId] = useState("");
  const [notice, setNotice] = useState<Notice | null>(null);
  const [busy, setBusy] = useState("");

  useEffect(() => {
    const data = resource.data;
    if (!data) return;
    setCatalog(data);
    setModelId((current) => current || data.models[0]?.id || "");
    setConnectionId((current) => current || data.connections[0]?.id || "");
  }, [resource.data]);

  /** 用接口返回的最新对象替换本地快照，保持结构与服务端一致。 */
  const replaceModel = useCallback((value: PricingModel) => {
    setCatalog((current) => current && ({
      ...current,
      models: current.models.map((item) => (item.id === value.id ? value : item)),
    }));
  }, []);
  const replaceConnection = useCallback((value: PricingConnection) => {
    setCatalog((current) => current && ({
      ...current,
      connections: current.connections.map((item) => (item.id === value.id ? value : item)),
    }));
  }, []);
  const replaceMapping = useCallback((value: PricingMapping) => {
    setCatalog((current) => current && ({
      ...current,
      mappings: current.mappings.map((item) => (item.id === value.id ? value : item)),
    }));
  }, []);

  const model = catalog?.models.find((item) => item.id === modelId) ?? null;
  const connection = catalog?.connections.find((item) => item.id === connectionId) ?? null;

  /**
   * 改基准价或默认倍率后，其他映射的生效价也会变。
   * 保存后重新拉取整份目录，避免界面继续显示过期的生效价。
   */
  const refresh = useCallback(() => { void resource.reload(); }, [resource]);

  return <>
    <AdminHeading title="定价管理" />
    <p className="pricing-description">
      每个模型在这里维护一份输入、输出基准积分，不同供应商共用同一份。供应商只配置默认倍率，单个模型可按需覆盖；覆盖值直接替代默认倍率，不与默认倍率相乘。
    </p>
    {notice && (notice.kind === "success"
      ? <p className="billing-notice" role="status"><Check size={16} />{notice.text}</p>
      : <div className="admin-error" role="alert"><span>{notice.text}</span>
          <button className="secondary" onClick={() => void resource.reload()}>重新加载</button></div>)}
    <AdminLoad loading={resource.loading} error={resource.error} retry={resource.reload}>
      {catalog && <div className="pricing-board pricing-editor">
        <ModelBaseSection
          catalog={catalog} model={model} select={setModelId}
          busy={busy} setBusy={setBusy} notice={setNotice} replace={replaceModel} refresh={refresh} />
        <ConnectionRateSection
          catalog={catalog} connection={connection} select={setConnectionId}
          busy={busy} setBusy={setBusy} notice={setNotice} replace={replaceConnection} refresh={refresh} />
        {connection && <OverrideSection
          connection={connection} mappings={catalog.mappings} models={catalog.models}
          busy={busy} setBusy={setBusy} notice={setNotice} replace={replaceMapping} />}
      </div>}
    </AdminLoad>
  </>;
}

/** 共享模型的输入/输出基准价，全局只维护一份。 */
function ModelBaseSection({ catalog, model, select, busy, setBusy, notice, replace, refresh }: {
  catalog: PricingCatalog;
  model: PricingModel | null;
  select: (id: string) => void;
  busy: string;
  setBusy: (value: string) => void;
  notice: (value: Notice | null) => void;
  replace: (value: PricingModel) => void;
  refresh: () => void;
}) {
  const [draft, setDraft] = useState<Policy[]>([]);
  const [original, setOriginal] = useState("");
  const [conflict, setConflict] = useState(false);

  useEffect(() => {
    if (!model) { setDraft([]); setOriginal(""); return; }
    const rows = pricingCapabilities.map((capability) => {
      const price = priceOf(model.prices, capability);
      // 基准价随共享模型整体变更，行内版本沿用模型版本，避免表格显示 undefined。
      return price ? { ...price, version: model.version } : {
        capability, unit: "tokens", unit_size: 1000, credits_per_unit: null,
        enabled: true, version: model.version, configured: false,
      };
    });
    setDraft(rows);
    setOriginal(JSON.stringify(pricingPayload(rows)));
    setConflict(false);
  }, [model]);

  const dirty = JSON.stringify(pricingPayload(draft)) !== original;
  const complete = pricesComplete(draft);
  const valid = draft.every((policy) =>
    Number.isInteger(policy.unit_size) && policy.unit_size > 0
    && validCredits(policy.credits_per_unit));
  useAdminChanges(dirty, Boolean(busy));

  const sharing = mappingsOfModel(catalog.mappings, model?.id ?? "");
  // 用第一个映射所在的供应商做预览基准；没有映射时按 1× 展示拟保存的基准价。
  const previewConnection = sharing.length > 0
    ? catalog.connections.find((item) => item.id === sharing[0].connection_id) ?? null
    : catalog.connections[0] ?? null;
  const previewBody: PreviewRequest | null = model && previewConnection && valid && dirty
    ? { model_id: model.id, connection_id: previewConnection.id,
        policies: pricingPayload(draft) as PreviewRequest["policies"] }
    : null;
  const impact = model
    ? mappingsOfModel(catalog.mappings, model.id).map((mapping) =>
        `${catalog.connections.find((item) => item.id === mapping.connection_id)?.name ?? "供应商"} · ${mapping.name}`)
    : [];

  async function save() {
    if (!model) return;
    setBusy("model"); notice(null); setConflict(false);
    try {
      const updated = await request<PricingModel>(`${root}/models/${model.id}`,
        json({ version: model.version, policies: pricingPayload(draft) }, "PUT"));
      replace(updated);
      notice({ kind: "success", text: `「${updated.name}」基准价已保存，${sharing.length} 个供应商映射同步使用新价格` });
      // 各供应商映射的生效价随基准价变化，重新拉取以保持展示一致。
      refresh();
    } catch (error) {
      notice({ kind: "error", text: errorText(error, "保存失败，请重试") });
      setConflict(error instanceof ApiError && error.status === 409);
    } finally { setBusy(""); }
  }

  return <section className="pricing-section" aria-labelledby="pricing-base-heading">
    <div className="pricing-section-heading">
      <div>
        <h2 id="pricing-base-heading">模型基准价</h2>
        <p>输入、输出各维护一份基准积分，新增供应商时直接共用，无需重新录入。保存后作用于该模型的全部供应商映射。</p>
      </div>
    </div>
    {catalog.models.length === 0
      ? <p className="pricing-empty">暂无模型。请先在<Link href="/admin/models">模型管理</Link>添加供应商与模型。</p>
      : <div className="pricing-model-layout">
        <div className="pricing-model-list" role="listbox" aria-label="选择模型">
          {catalog.models.map((item) => <button key={item.id} type="button" role="option"
            aria-current={item.id === model?.id} aria-selected={item.id === model?.id}
            onClick={() => select(item.id)}>
            <span>{item.name}</span>
            <small>{item.configured ? "基准价已配置" : "基准价待配置"} · 被 {mappingsOfModel(catalog.mappings, item.id).length} 个供应商使用</small>
          </button>)}
        </div>
        {model && <div className="pricing-editor-panel">
          <div className="pricing-editor-head"><strong>{model.name}</strong>
            <small>版本 {model.version}{model.configured ? "" : " · 待配置"}</small></div>
          <PolicyTable name={`${model.name}基准价`} policies={draft} busy={Boolean(busy)}
            update={(policy, patch) => setDraft((rows) => rows.map((item) =>
              item.capability === policy.capability ? { ...item, ...patch } : item))} />
          <PricingPreviewPanel request={previewBody} enabled={Boolean(previewBody)}
            title={previewConnection ? `保存前预览 · 按「${previewConnection.name}」的实际倍率` : "保存前预览"}
            impact={impact} />
          {conflict && <button className="secondary" onClick={() => setConflict(false)}>重新加载并放弃修改</button>}
          <div className="pricing-preview-actions">
            <button className="primary" disabled={Boolean(busy) || !dirty || !valid} onClick={() => void save()}>
              {busy === "model" ? <Loader2 size={16} className="spin" /> : <Save size={16} />}保存基准价</button>
            <span>{!complete ? "三项价格齐全后才能启用该模型" : dirty ? "有未保存的修改" : "基准价已保存"}</span>
          </div>
          {sharing.length > 0 && <p className="pricing-inline-preview">
            <span>该模型被 {sharing.length} 个供应商映射共用：</span>
            {sharing.map((mapping) => <span key={mapping.id}>
              {catalog.connections.find((item) => item.id === mapping.connection_id)?.name ?? "供应商"} · {mapping.name}
            </span>)}
          </p>}
        </div>}
      </div>}
  </section>;
}

/** 供应商默认倍率：只影响继承它的模型。 */
function ConnectionRateSection({ catalog, connection, select, busy, setBusy, notice, replace, refresh }: {
  catalog: PricingCatalog;
  connection: PricingConnection | null;
  select: (id: string) => void;
  busy: string;
  setBusy: (value: string) => void;
  notice: (value: Notice | null) => void;
  replace: (value: PricingConnection) => void;
  refresh: () => void;
}) {
  const [value, setValue] = useState("");
  const [conflict, setConflict] = useState(false);

  useEffect(() => {
    setValue(connection?.default_multiplier ?? "");
    setConflict(false);
  }, [connection]);

  const dirty = connection !== null && compactMultiplier(value) !== compactMultiplier(connection.default_multiplier);
  const valid = validMultiplier(value);
  useAdminChanges(dirty, Boolean(busy));

  const affected = connection ? affectedByDefault(mappingsOfConnection(catalog.mappings, connection.id)) : [];
  // 用一个继承默认倍率的映射做预览，直观看到默认倍率改动后的生效价。
  const sample = affected[0] ?? mappingsOfConnection(catalog.mappings, connection?.id ?? "")[0] ?? null;
  const previewBody: PreviewRequest | null = connection && sample && valid && dirty
    ? { model_id: sample.model_id, connection_id: connection.id, mapping_id: sample.id,
        default_multiplier: compactMultiplier(value) }
    : null;
  const impact = affected.map((mapping) =>
    `${mapping.name} 继承默认倍率，生效价随之变化`);

  async function save() {
    if (!connection) return;
    setBusy("connection"); notice(null); setConflict(false);
    try {
      const updated = await request<PricingConnection>(`${root}/connections/${connection.id}`,
        json({ version: connection.version, default_multiplier: compactMultiplier(value) }, "PUT"));
      replace(updated);
      notice({ kind: "success", text: `${updated.name} 的默认倍率已更新，${affected.length} 个继承默认倍率的模型生效价随之变化` });
      // 继承默认倍率的映射生效价已变，重新拉取目录让表格显示真实值。
      refresh();
    } catch (error) {
      notice({ kind: "error", text: errorText(error, "保存失败，请重试") });
      setConflict(error instanceof ApiError && error.status === 409);
    } finally { setBusy(""); }
  }

  return <section className="pricing-section" aria-labelledby="pricing-connection-heading">
    <div className="pricing-section-heading">
      <div>
        <h2 id="pricing-connection-heading">供应商默认倍率</h2>
        <p>生效价 = 模型基准积分 × 实际倍率。修改默认倍率只影响该供应商下继承默认倍率的模型，已设置覆盖倍率的模型和其他供应商不变。</p>
      </div>
    </div>
    {catalog.connections.length === 0
      ? <p className="pricing-empty">暂无供应商。请先在<Link href="/admin/models">模型管理</Link>添加供应商连接。</p>
      : <>
        <div className="pricing-connection-picker" role="group" aria-label="选择供应商">
          {catalog.connections.map((item) => <button key={item.id} type="button"
            aria-pressed={item.id === connection?.id} onClick={() => select(item.id)}>
            {item.name}<small>{formatMultiplier(item.default_multiplier)}</small>
          </button>)}
        </div>
        {connection && <div className="pricing-multiplier-form">
          <label htmlFor="pricing-connection-multiplier">默认倍率
            <span className="pricing-multiplier-input" data-invalid={!valid}>
              <input id="pricing-connection-multiplier" inputMode="decimal" value={value}
                disabled={Boolean(busy)} onChange={(event) => setValue(event.target.value)} />
              <span aria-hidden="true">×</span>
            </span>
          </label>
          <button className="primary" disabled={Boolean(busy) || !dirty || !valid} onClick={() => void save()}>
            {busy === "connection" ? <Loader2 size={16} className="spin" /> : <Save size={16} />}保存默认倍率</button>
          <p className="pricing-form-note billing-muted">{!valid
            ? "默认倍率必填，须为 0–1000 的数值，最多 4 位小数。"
            : defaultMultiplierHint}</p>
          {conflict && <button className="secondary" onClick={() => setConflict(false)}>重新加载并放弃修改</button>}
          <PricingPreviewPanel request={previewBody} enabled={Boolean(previewBody)}
            title={sample ? `保存前预览 · ${sample.name}` : "保存前预览"} impact={impact} />
          <p className="pricing-inline-preview">
            <span>当前影响 {affected.length} 个继承默认倍率的模型</span>
            {affected.slice(0, 6).map((mapping) => <span key={mapping.id}>{mapping.name}</span>)}
            {affected.length > 6 && <span>等 {affected.length} 个</span>}
          </p>
        </div>}
      </>}
  </section>;
}

/** 单模型覆盖倍率：可设置，也可清空恢复继承。 */
function OverrideSection({ connection, mappings, models, busy, setBusy, notice, replace }: {
  connection: PricingConnection;
  mappings: PricingMapping[];
  models: PricingModel[];
  busy: string;
  setBusy: (value: string) => void;
  notice: (value: Notice | null) => void;
  replace: (value: PricingMapping) => void;
}) {
  const rows = mappingsOfConnection(mappings, connection.id);
  return <section className="pricing-section" aria-labelledby="pricing-override-heading">
    <div className="pricing-section-heading">
      <div>
        <h2 id="pricing-override-heading">模型覆盖倍率</h2>
        <p>留空即继承「{connection.name}」的默认倍率 {formatMultiplier(connection.default_multiplier)}；填写后直接使用覆盖值，不与默认倍率相乘。0 表示免费，与留空恢复继承是两种状态。</p>
      </div>
    </div>
    {rows.length === 0
      ? <p className="pricing-empty">该供应商下暂无模型映射。</p>
      : <div className="pricing-mapping-table" role="table" aria-label={`${connection.name}模型覆盖倍率`}>
        <div className="pricing-mapping-head" role="row">
          <span role="columnheader">模型 / 上游别名</span>
          <span role="columnheader">实际倍率</span>
          <span role="columnheader">输入生效价</span>
          <span role="columnheader">输出生效价</span>
          <span role="columnheader">倍率来源</span>
          <span role="columnheader" className="sr-only">操作</span>
        </div>
        {rows.map((mapping) => <MappingRow key={mapping.id} mapping={mapping} connection={connection}
          model={models.find((item) => item.id === mapping.model_id) ?? null}
          overrideCount={rows.filter((item) => usesOverride(item)).length}
          busy={busy} setBusy={setBusy} notice={notice} replace={replace} />)}
      </div>}
  </section>;
}

function MappingRow({ mapping, connection, model, busy, setBusy, notice, replace }: {
  mapping: PricingMapping;
  connection: PricingConnection;
  model: PricingModel | null;
  overrideCount: number;
  busy: string;
  setBusy: (value: string) => void;
  notice: (value: Notice | null) => void;
  replace: (value: PricingMapping) => void;
}) {
  const [value, setValue] = useState("");
  const [conflict, setConflict] = useState(false);

  useEffect(() => {
    setValue(mapping.multiplier_override ?? "");
    setConflict(false);
  }, [mapping]);

  const override = value.trim() === "" ? null : compactMultiplier(value);
  const valid = override === null || validMultiplier(value);
  const dirty = override !== mapping.multiplier_override;
  const saving = busy === `mapping-${mapping.id}`;
  useAdminChanges(dirty, Boolean(busy));

  const multiplier = override ?? connection.default_multiplier;
  const inputPrice = priceOf(mapping.effective_prices, "llm_input_tokens")
    ?? priceOf(model?.prices ?? [], "llm_input_tokens");
  const outputPrice = priceOf(mapping.effective_prices, "llm_output_tokens")
    ?? priceOf(model?.prices ?? [], "llm_output_tokens");

  async function save() {
    setBusy(`mapping-${mapping.id}`); notice(null); setConflict(false);
    try {
      const updated = await request<PricingMapping>(`${root}/mappings/${mapping.id}`,
        json({ version: mapping.version, multiplier_override: override }, "PUT"));
      replace(updated);
      notice({ kind: "success", text: `${mapping.name} 的倍率已${override === null ? "清空并恢复继承默认倍率" : `设为 ${formatMultiplier(override)}`}` });
    } catch (error) {
      notice({ kind: "error", text: errorText(error, "保存失败，请重试") });
      setConflict(error instanceof ApiError && error.status === 409);
    } finally { setBusy(""); }
  }

  return <>
    <div className="pricing-mapping-row" role="row">
      <div className="pricing-mapping-identity" role="cell">
        <strong>{mapping.name}</strong>
        <code>{mapping.model}</code>
      </div>
      <div className="pricing-mapping-cell" role="cell">
        <span className="pricing-cell-label">实际倍率</span>
        <span className="pricing-multiplier-input" data-invalid={!valid}>
          <input aria-label={`${mapping.name}覆盖倍率`} inputMode="decimal" value={value}
            placeholder={connection.default_multiplier} disabled={Boolean(busy)}
            onChange={(event) => setValue(event.target.value)} />
          <span aria-hidden="true">×</span>
        </span>
        <small>{formatMultiplier(multiplier)} 生效</small>
      </div>
      <div className="pricing-mapping-cell" role="cell">
        <span className="pricing-cell-label">输入生效价</span>
        <strong>{formatEffective(inputPrice?.credits_per_unit ?? null)}</strong>
        <small>基准 {formatEffective(priceOf(model?.prices ?? [], "llm_input_tokens")?.credits_per_unit ?? null)}</small>
      </div>
      <div className="pricing-mapping-cell" role="cell">
        <span className="pricing-cell-label">输出生效价</span>
        <strong>{formatEffective(outputPrice?.credits_per_unit ?? null)}</strong>
        <small>基准 {formatEffective(priceOf(model?.prices ?? [], "llm_output_tokens")?.credits_per_unit ?? null)}</small>
      </div>
      <div className="pricing-mapping-cell" role="cell">
        <span className="pricing-cell-label">倍率来源</span>
        <span className="pricing-inherit-note" data-override={usesOverride(mapping)}>
          {usesOverride(mapping) ? "覆盖倍率" : "继承默认"}
        </span>
        {!valid && <small className="pricing-noscript">倍率须为 0–1000，最多 4 位小数。</small>}
      </div>
      <div className="pricing-mapping-action" role="cell">
        <button className="secondary" disabled={Boolean(busy) || !dirty || !valid} onClick={() => void save()}>
          {saving ? <Loader2 size={16} className="spin" /> : <Save size={16} />}保存</button>
      </div>
    </div>
    {conflict && <p className="pricing-inline-preview" role="alert">
      <span>该映射已被其他操作更新，请重新加载后再保存。</span>
      <button className="secondary" onClick={() => setConflict(false)}>知道了</button>
    </p>}
  </>;
}
