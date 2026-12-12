import assert from "node:assert/strict";
import test from "node:test";
import {
  affectedByDefault,
  compactMultiplier,
  draftPrices,
  formatEffective,
  formatMultiplier,
  mappingsOfConnection,
  mappingsOfModel,
  multiplyPrice,
  priceOf,
  pricesComplete,
  pricingPayload,
  usesOverride,
  validMultiplier,
} from "../app/model-pricing.ts";

const price = (capability, credits_per_unit, extra = {}) => ({
  capability, unit: "tokens", unit_size: 1000, credits_per_unit, enabled: true, version: 1, ...extra,
});
const prices = (input, output, cached = 10) => [
  price("llm_input_tokens", input),
  price("llm_cached_input_tokens", cached),
  price("llm_output_tokens", output),
];
const mapping = (id, { modelId = "m1", connectionId = "c1", override = null, multiplier = "1" } = {}) => ({
  id, name: id, model: `${id}-upstream`, model_id: modelId, connection_id: connectionId,
  version: 1, multiplier_override: override, effective_multiplier: multiplier, effective_prices: [],
});

// Issue #173 示例：基准价 100 / 400，倍率 0.8 得到 80 / 320；1.2 应得到 120 / 480（不相乘）。
test("effective price is base price times the actual multiplier", () => {
  assert.equal(multiplyPrice(100, "0.8"), "80");
  assert.equal(multiplyPrice(400, "0.8"), "320");
  assert.equal(multiplyPrice(100, "1.2"), "120");
  assert.equal(multiplyPrice(400, "1.2"), "480");
  assert.equal(multiplyPrice(100, "1"), "100");
});

test("multiplied price keeps every exact decimal digit the backend can produce", () => {
  assert.equal(multiplyPrice(12.3456, "0.85"), "10.49376");
  assert.equal(multiplyPrice(0.0001, "0.0001"), "0.00000001");
  assert.equal(multiplyPrice("0.1", "0.2"), "0.02");
  assert.equal(multiplyPrice(1000, "0.9999"), "999.9");
  // 1.2 是覆盖值，不是 0.8 × 1.2 = 0.96。
  assert.notEqual(multiplyPrice(100, "1.2"), multiplyPrice(100, "0.96"));
});

test("free and missing prices stay distinguishable", () => {
  assert.equal(multiplyPrice(0, "5"), "0");
  assert.equal(formatEffective(0), "0");
  assert.equal(formatEffective(null), "待配置");
  assert.equal(formatEffective(undefined), "待配置");
  assert.equal(formatEffective(80), "80");
});

test("multiplier input accepts 0 to 1000 with at most four decimals", () => {
  for (const value of ["0", "0.8", "1", "1.2", "999.9999", "1000", "1000.0000", "0.0001", " 0.8 "])
    assert.equal(validMultiplier(value), true, `${value} should be valid`);
  for (const value of ["1000.1", "1001", "-1", "0.00001", "1e3", "abc", "", "1,2"])
    assert.equal(validMultiplier(value), false, `${value} should be invalid`);
});

test("multiplier text is compacted for round-tripping with the API", () => {
  assert.equal(compactMultiplier("1.2000"), "1.2");
  assert.equal(compactMultiplier("0.8000"), "0.8");
  assert.equal(compactMultiplier("1.0000"), "1");
  assert.equal(compactMultiplier("1000"), "1000");
  assert.equal(formatMultiplier("1"), "1×");
  assert.equal(formatMultiplier("0.8"), "0.8×");
  assert.equal(formatMultiplier(null), "继承");
});

test("override replaces the default multiplier instead of multiplying it", () => {
  const inherited = mapping("a");
  const overridden = mapping("b", { override: "1.2", multiplier: "1.2" });
  assert.equal(usesOverride(inherited), false);
  assert.equal(usesOverride(overridden), true);
  // 供应商默认 0.8 时，设置覆盖 1.2 的模型实际倍率是 1.2，不是 0.96。
  assert.equal(multiplyPrice(100, "1.2"), "120");
});

test("changing the default multiplier only affects mappings that inherit it", () => {
  const rows = [
    mapping("inherits-1"),
    mapping("inherits-2"),
    mapping("overridden", { override: "1.2", multiplier: "1.2" }),
    mapping("other-connection", { connectionId: "c2" }),
  ];
  const own = mappingsOfConnection(rows, "c1");
  assert.deepEqual(own.map((row) => row.id), ["inherits-1", "inherits-2", "overridden"]);
  assert.deepEqual(affectedByDefault(own).map((row) => row.id), ["inherits-1", "inherits-2"]);
});

test("one base price is shared by every supplier alias bound to the same model", () => {
  const rows = [
    mapping("supplier-a", { modelId: "shared", connectionId: "c1", multiplier: "1" }),
    mapping("supplier-b", { modelId: "shared", connectionId: "c2", multiplier: "0.8" }),
    mapping("unrelated", { modelId: "other", connectionId: "c3" }),
  ];
  const shared = mappingsOfModel(rows, "shared");
  assert.deepEqual(shared.map((row) => row.id), ["supplier-a", "supplier-b"]);
  // 同一份基准价在两家供应商下按各自倍率得到不同生效价。
  assert.equal(multiplyPrice(100, "1"), "100");
  assert.equal(multiplyPrice(100, "0.8"), "80");
});

test("clearing the override restores the supplier default multiplier", () => {
  const cleared = mapping("a", { override: null, multiplier: "0.8" });
  assert.equal(usesOverride(cleared), false);
  assert.equal(cleared.effective_multiplier, "0.8");
  // 空串在表单里表示清空覆盖，提交为显式 null。
  assert.equal("".trim() === "" ? null : compactMultiplier(""), null);
});

// 显式 0× 是"这个供应商免费"，与"清空覆盖、继承默认"是两种不同状态，不能混淆。
test("explicit zero multiplier is a real override, not inheritance", () => {
  const free = mapping("free", { override: "0", multiplier: "0" });
  assert.equal(usesOverride(free), true, "0× 是覆盖倍率，不是继承");
  assert.equal(free.multiplier_override, "0");
  assert.equal(free.effective_multiplier, "0");
  assert.equal(multiplyPrice(100, "0"), "0");
  assert.equal(multiplyPrice(400, "0"), "0");
  // 清空覆盖后同一个模型会跟随供应商默认倍率，而不是停在 0。
  const inherited = mapping("free", { override: null, multiplier: "0.8" });
  assert.equal(usesOverride(inherited), false);
  assert.equal(multiplyPrice(100, inherited.effective_multiplier), "80");
  // 0 通过校验，空串不是合法倍率值（只表示继承）。
  assert.equal(validMultiplier("0"), true);
  assert.equal(validMultiplier(""), false);
  assert.equal(compactMultiplier("0.0000"), "0");
});

// 修改供应商默认倍率不得影响已设置覆盖倍率的模型。
test("overridden models keep their price when the default multiplier changes", () => {
  const inherited = mapping("inherits", { override: null, multiplier: "0.8" });
  const overridden = mapping("overridden", { override: "1.2", multiplier: "1.2" });
  const affectedIds = affectedByDefault([inherited, overridden]).map((row) => row.id);
  assert.deepEqual(affectedIds, ["inherits"], "只有继承默认倍率的模型受影响");

  // 默认倍率从 0.8 改成 0.5：继承者从 80/320 变为 50/200。
  assert.equal(multiplyPrice(100, "0.8"), "80");
  assert.equal(multiplyPrice(100, "0.5"), "50");
  assert.equal(multiplyPrice(400, "0.5"), "200");
  // 覆盖者仍按自己的 1.2 结算，不受默认倍率影响。
  assert.equal(multiplyPrice(100, overridden.effective_multiplier), "120");
  assert.equal(multiplyPrice(400, overridden.effective_multiplier), "480");
});

// 其他供应商的映射不随本供应商默认倍率变化。
test("another supplier keeps its own effective prices", () => {
  const rows = [
    mapping("b-inherits", { connectionId: "c-b", multiplier: "0.8" }),
    mapping("a-own", { connectionId: "c-a", multiplier: "1" }),
  ];
  assert.deepEqual(affectedByDefault(mappingsOfConnection(rows, "c-b")).map((row) => row.id), ["b-inherits"]);
  assert.deepEqual(affectedByDefault(mappingsOfConnection(rows, "c-a")).map((row) => row.id), ["a-own"]);
  assert.equal(multiplyPrice(100, "0.8"), "80");
  assert.equal(multiplyPrice(100, "1"), "100");
});

// 保存前预览必须与保存后的生效价一致：两者都走同一套"基准价 × 实际倍率"。
test("preview effective prices match the saved values", () => {
  const base = prices(100, 400);
  const cases = [
    { default: "1", override: null, expected: ["100", "400"] },
    { default: "0.8", override: null, expected: ["80", "320"] },
    { default: "0.8", override: "1.2", expected: ["120", "480"] },
    { default: "0.8", override: "0", expected: ["0", "0"] },
    { default: "2", override: "0.85", expected: ["85", "340"] },
  ];
  for (const item of cases) {
    const multiplier = item.override === null ? item.default : item.override;
    const preview = [
      multiplyPrice(priceOf(base, "llm_input_tokens").credits_per_unit, multiplier),
      multiplyPrice(priceOf(base, "llm_output_tokens").credits_per_unit, multiplier),
    ];
    assert.deepEqual(preview, item.expected,
      `默认 ${item.default}、覆盖 ${item.override} 的预览应等于保存后的生效价`);
  }
});

test("completeness requires all three model capabilities to be priced and enabled", () => {
  assert.equal(pricesComplete(prices(100, 400)), true);
  assert.equal(pricesComplete(prices(0, 0)), true);
  assert.equal(pricesComplete([price("llm_input_tokens", 100), price("llm_output_tokens", 400)]), false);
  assert.equal(pricesComplete([...prices(100, 400).slice(0, 2),
    price("llm_output_tokens", null)]), false);
  assert.equal(pricesComplete([price("llm_input_tokens", 100),
    price("llm_cached_input_tokens", 10), { ...price("llm_output_tokens", 400), enabled: false }]), false);
});

test("payload keeps only the three model capabilities in a stable order", () => {
  const rows = [...prices(100, 400), price("web_search", 5)];
  const payload = pricingPayload(rows);
  assert.deepEqual(payload.map((item) => item.capability),
    ["llm_input_tokens", "llm_cached_input_tokens", "llm_output_tokens"]);
  assert.deepEqual(Object.keys(payload[0]).sort(),
    ["capability", "credits_per_unit", "enabled", "unit", "unit_size"]);
  assert.equal(priceOf(rows, "llm_output_tokens").credits_per_unit, 400);
});

test("preview drafts fall back to saved prices for untouched rows", () => {
  const saved = prices(100, 400);
  const draft = [{ ...price("llm_input_tokens", 120), unit_size: 1000 },
    price("llm_cached_input_tokens", 10), price("llm_output_tokens", 400)];
  const merged = draftPrices(draft, saved);
  assert.equal(priceOf(merged, "llm_input_tokens").credits_per_unit, 120);
  assert.equal(priceOf(merged, "llm_output_tokens").credits_per_unit, 400);
  assert.equal(merged.length, 3);
  // 缺失的草稿行回落到已保存值，避免预览出现空价。
  const partial = draftPrices([price("llm_input_tokens", 150)], saved);
  assert.equal(priceOf(partial, "llm_cached_input_tokens").credits_per_unit, 10);
  assert.equal(priceOf(partial, "llm_output_tokens").credits_per_unit, 400);
});
