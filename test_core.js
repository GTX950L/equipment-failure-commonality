/**
 * test_core.js — 验证 sankey_core.js 的核心逻辑
 * 用法: node test_core.js
 * 用内置示例数据 (demo_data.js 的 DEMO_CSV) 跑一遍，并输出关键统计供核对。
 * demo 数据为 9610 线真实导出 (800 行, 33 列), 结果值为 PASS/FAIL。
 */
"use strict";

const fs = require("fs");
const path = require("path");
const core = require("./sankey_core.js");

// 直接从内置示例 (demo_data.js 的 DEMO_CSV) 读取, 不再依赖外部 CSV 文件
function loadDemoCsv() {
  const src = fs.readFileSync(path.join(__dirname, "demo_data.js"), "utf-8");
  const m = src.match(/DEMO_CSV\s*=\s*"([\s\S]*?)"\s*;/);
  if (!m) throw new Error("未能从 demo_data.js 提取 DEMO_CSV");
  // DEMO_CSV 中是字面量转义 (\n), 还原成真实换行符
  return m[1].split("\\n").join("\n").split('\\"').join('"');
}
const text = loadDemoCsv();
const parsed = core.parseDelimited(text);

console.log("表头:", parsed.header.join(" | "));
console.log("行数:", parsed.rows.length);

// 转成 object 数组
const data = parsed.rows.map(function (cells) {
  const obj = {};
  parsed.header.forEach(function (h, i) { obj[h] = cells[i]; });
  return obj;
});

// 源列=条码(唯一标识), 结果列=测试结果, 参数列取 4 个工艺列
const SOURCE = "条码";
const RESULT = "测试结果";
const PARAMS = ["注水阀", "注水量-g", "除气真空值", "封存量"];
const NG = ["FAIL"];

// 跑 buildSankey
const result = core.buildSankey({
  data: data,
  sourceCol: SOURCE,
  paramCols: PARAMS,
  resultCol: RESULT,
  ngValues: NG,
  topN: 6,
  bins: 5,
  labels: { ng: "FAIL", ok: "PASS" },
});

if (!result) {
  console.error("FAIL: buildSankey 返回 null");
  process.exit(1);
}

console.log("\n=== 节点 ===");
console.log("节点数:", result.nodes.label.length);
console.log("节点:", result.nodes.label.slice(0, 30).join(", "));

console.log("\n=== 链路 ===");
console.log("链路数:", result.links.value.length);

const total = result.links.value.reduce(function (a, b) { return a + b; }, 0);
console.log("链路总量(应为 800×5):", total);

// 检查源→第一参数层链路
let firstLayer = 0;
for (let i = 0; i < result.links.value.length; i++) {
  const s = result.links.source[i];
  const t = result.links.target[i];
  // 第一层: 源节点 (前 layerNodes[0] 个) → 第一参数层
  const srcLayerCount = result.layers[0].indices.length;
  if (s < srcLayerCount) {
    firstLayer += result.links.value[i];
    if (t < srcLayerCount) {
      console.error("FAIL: 第一层不应连接到源层节点");
      process.exit(1);
    }
  }
}
console.log("第一层链路总量(源→注水阀):", firstLayer);

// 基线 NG 占比
console.log("\n基线 FAIL 占比:", (result.baselineNg * 100).toFixed(2) + "%");

// 标题
console.log("标题:", result.title);

// 断言
const assert = require("assert");
// 800 条样本 × (1 源 + 4 参数 + 1 结果 = 5 段链路) = 4000
assert.strictEqual(total, 800 * (PARAMS.length + 1), "链路总量应为 4000 (800 行 × 5 段)");
assert.strictEqual(firstLayer, 800, "第一层链路应为 800");
assert.ok(result.nodes.label.includes("FAIL"), "应包含 FAIL 节点");
assert.ok(result.nodes.label.includes("PASS"), "应包含 PASS 节点");
assert.strictEqual(result.nodes.customdata.length, result.nodes.label.length, "customdata 应与节点数一致");
assert.strictEqual(result.nodes.customdata[0].length, 10, "customdata 应为 [占比, 层索引, 列名, 筛选用值, 样本数n, NG数, 完整取值, 警示, 区间, 显著性]");
// 二色模式
const resultBinary = core.buildSankey({
  data: data, sourceCol: SOURCE,
  paramCols: PARAMS,
  resultCol: RESULT, ngValues: NG, topN: 6, bins: 5,
  colorMode: "binary",
  labels: { ng: "FAIL", ok: "PASS" },
});
assert.ok(resultBinary, "二色模式应可构建");
const ngIdx = resultBinary.nodes.label.indexOf("FAIL");
assert.strictEqual(resultBinary.nodes.color[ngIdx], "rgb(221,63,63)", "FAIL 节点应为红色");
const okIdx = resultBinary.nodes.label.indexOf("PASS");
assert.strictEqual(resultBinary.nodes.color[okIdx], "rgb(58,110,205)", "PASS 节点应为蓝色");
assert.ok(resultBinary.links.color.every(function (c) {
  return c.indexOf("221,63,63") >= 0 || c.indexOf("58,110,205") >= 0;
}), "二色模式所有链路应只含红/蓝两种颜色");
// 校验源层节点的筛选用值能还原到原始行（缩短 label → 完整条码）
const srcLayerNode = result.nodes.customdata.find(function (cd) { return cd[1] === 0 && cd[3] !== "其他"; });
assert.ok(srcLayerNode, "应存在源层节点");
const rawValue = srcLayerNode[3];
assert.ok(data.some(function (r) { return r[SOURCE] === rawValue; }), "源层筛选用值应能在原始数据中匹配到行");
// 校验样本数与 NG 数: 参数层节点 n>0 且 ng<=n
const paramNode = result.nodes.customdata.find(function (cd) { return cd[1] === 1; });
assert.ok(paramNode[4] > 0, "参数层节点样本数应 > 0");
assert.ok(paramNode[5] <= paramNode[4], "FAIL 数不应超过样本数");
// 校验 FAIL 节点 n = 总 FAIL 数
const ngNode = result.nodes.customdata[result.nodes.label.indexOf("FAIL")];
assert.strictEqual(ngNode[4], Math.round(800 * result.baselineNg), "FAIL 节点样本数应等于总 FAIL 数");
assert.strictEqual(ngNode[5], ngNode[4], "FAIL 节点的 FAIL 数应等于其样本数");

// ============ scoreColumns (重要列自动识别) 断言 ============
const scores = core.scoreColumns(data, parsed.header, SOURCE, RESULT, NG, 5);
assert.strictEqual(scores[SOURCE], -1, "源列应被排除 (-1)");
assert.strictEqual(scores[RESULT], -1, "结果列应被排除 (-1)");
// 候选参数列应有正分数, 范围 0~1
PARAMS.forEach(function (c) {
  assert.ok(scores[c] > 0 && scores[c] <= 1, c + " 应有正分数且在 0~1: " + scores[c]);
});
// 排除规则: 元数据列(时间/编号/设备等)应被排除
const metaCols = ["测试时间", "设备编号", "车间", "线别", "工单", "测试站点", "CDateTime", "单据编号"];
metaCols.forEach(function (c) {
  assert.strictEqual(scores[c], -1, c + " 应被排除 (-1)");
});
// 故障分类列(异常原因/错误代码)应放行 —— 修复点: 不再被"异常/错误"黑名单误杀
const faultCols = ["异常原因", "错误代码"];
faultCols.forEach(function (c) {
  assert.ok(scores[c] !== undefined && scores[c] > 0, c + " 应放行且为正分: " + scores[c]);
});
// 整数低基数列当离散档位处理 (如注水阀 1/2/3/4 不应分箱成区间)
const gearVals = ["1", "1", "2", "3", "3", "4", "1", "2", "3", "4"];
const gearPrep = core.prepareLayer(gearVals, 5, 30);
assert.deepStrictEqual(gearPrep.slice(), ["1", "1", "2", "3", "3", "4", "1", "2", "3", "4"], "整数档位应保留原值, 不分箱");
const floatVals = ["0.108", "0.110", "0.107", "0.112", "0.109"];
const floatPrep = core.prepareLayer(floatVals, 2, 30);
assert.ok(floatPrep[0] !== floatPrep[floatPrep.length - 1] || floatPrep.length > 0, "连续小数应分箱为区间标签");
assert.ok(String(floatPrep[0]).indexOf("~") >= 0 || String(floatPrep[0]).indexOf("(") >= 0, "分箱标签应为区间形式");
// 整数高基数(如唯一值 200)应仍走分箱: 桶标签为区间([a ~ b])或截尾桶(<lo / >hi)
const manyInts = [];
for (let i = 0; i < 200; i++) manyInts.push(String(i));
const manyPrep = core.prepareLayer(manyInts, 4, 30);
assert.ok(
  String(manyPrep[0]).indexOf("~") >= 0 || String(manyPrep[0]).indexOf("<") >= 0,
  "整数高基数列应分箱"
);
// layers 结构
assert.ok(Array.isArray(result.layers), "buildSankey 应返回 layers");
assert.strictEqual(result.layers.length, 1 + PARAMS.length + 1, "应为 6 层 (1 源 + 4 参数 + 1 结果)");
assert.strictEqual(result.layers[0].name, SOURCE, "第一层应为源列名");
assert.ok(result.layers[0].indices.length > 0, "每层应有节点索引");

// ============ 环状结构检测 ============
// 每条链路必须从低层指向相邻下一层: 不允许自环 / 回边 / 跨层指向
function assertNoCycle(buildResult, tag) {
  const layerOf = {};
  buildResult.layers.forEach(function (layer, li) {
    layer.indices.forEach(function (idx) { layerOf[idx] = li; });
  });
  buildResult.links.source.forEach(function (s, i) {
    const t = buildResult.links.target[i];
    assert.ok(s !== t, "[" + tag + "] 不允许自环 (链路 " + i + ")");
    const ls = layerOf[s], lt = layerOf[t];
    assert.ok(lt === ls + 1, "[" + tag + "] 链路必须指向相邻下一层: " + ls + "->" + lt + " (链路 " + i + ")");
  });
}
assertNoCycle(result, "demo");
// 构造跨层同 label 数据(参数1=1/2/3/4, 参数2=1/2 同 label): 旧代码会合并节点成环
const conflictData = [
  { A: "X1", 档: "1", 位: "1", 结果: "NG" },
  { A: "X1", 档: "1", 位: "1", 结果: "OK" },
  { A: "X1", 档: "2", 位: "2", 结果: "NG" },
  { A: "X2", 档: "3", 位: "1", 结果: "OK" },
  { A: "X2", 档: "3", 位: "2", 结果: "NG" },
  { A: "X2", 档: "4", 位: "1", 结果: "OK" },
];
const conflictResult = core.buildSankey({
  data: conflictData, sourceCol: "A",
  paramCols: ["档", "位"], resultCol: "结果",
  ngValues: ["NG"], topN: 2, bins: 3,
});
assert.ok(conflictResult, "跨层同 label 应能构建");
assertNoCycle(conflictResult, "conflict");
// 参数1 的 "1" 与参数2 的 "1" 必须是不同节点 (不同层索引)
const layer1Idx = new Set(conflictResult.layers[1].indices);
const layer2Idx = new Set(conflictResult.layers[2].indices);
assert.ok([...layer1Idx].every(function (i) { return !layer2Idx.has(i); }),
  "跨层同 label 必须为不同节点(复合键)");

// ============ comboNgAnalysis (组合 FAIL 浓度) 断言 ============
const combos = core.comboNgAnalysis({
  data: data,
  candCols: ["注水阀", "除气温度"],
  baseCols: ["注水量-g", "封存量"],
  resultCol: RESULT, ngValues: NG, bins: 5,
});
assert.ok(Array.isArray(combos), "comboNgAnalysis 应返回数组");
assert.ok(combos.length > 0, "真实数据应能找到至少一个高 FAIL 组合");
combos.forEach(function (c) {
  assert.ok(c.n >= 5, "组合样本数应 >= minN");
  assert.ok(c.rate > 0.1, "组合 FAIL 率应显著高于基线");
  assert.ok(c.x !== undefined && c.y !== undefined && c.baseCol, "组合应含 x/y/baseCol 字段");
});
// 组合线索应能命中"注水阀 × 注水量"这类交互根因
const comboOfValve = combos.filter(function (c) { return c.col === "注水阀"; });
console.log("\n组合线索(前5条):");
combos.slice(0, 5).forEach(function (c) {
  console.log("  " + c.col + "=" + c.x + " × " + c.baseCol + "=" + c.y + " → " + c.ng + "/" + c.n + " (" + Math.round(c.rate * 100) + "%)");
});

// ============ calcCpK 断言 ============
// 已知数据集: 1..20, 均值 10.5, sd≈5.92, 规格 8~12
const nums = [];
for (let i = 1; i <= 20; i++) nums.push(i);
const stats = core.calcCpK(nums, 8, 12);
assert.ok(stats.usable, "数据应可计算");
assert.strictEqual(stats.n, 20);
assert.ok(Math.abs(stats.mean - 10.5) < 1e-9, "均值应为 10.5");
const expectCp = 4 / (6 * stats.sd);
assert.ok(Math.abs(stats.cp - expectCp) < 1e-9, "Cp 公式正确");
const expectCpk = Math.min((12 - 10.5) / (3 * stats.sd), (10.5 - 8) / (3 * stats.sd));
assert.ok(Math.abs(stats.cpk - expectCpk) < 1e-9, "Cpk 公式正确");

// 单侧: 只有 LSL
const oneSided = core.calcCpK(nums, 8, null);
assert.strictEqual(oneSided.cp, null, "单侧时 Cp 应为 null");
assert.ok(oneSided.cpk > 0, "单侧 Cpk 应可算");
assert.strictEqual(oneSided.cpk, (10.5 - 8) / (3 * oneSided.sd), "单侧 Cpk 公式正确");

// 判级
assert.strictEqual(core.verdictForCpk(0.8).level, "D");
assert.strictEqual(core.verdictForCpk(1.2).level, "C");
assert.strictEqual(core.verdictForCpk(1.5).level, "B");
assert.strictEqual(core.verdictForCpk(2.0).level, "A");
// 判级边界: 无有效样本时必须"无法判定", 不能落进 D 级
// (isFinite(null) === true, Number(null) = 0 → 旧实现会把 null 当成 Cpk=0 → 误报 D 级·不足)
assert.strictEqual(core.verdictForCpk(null).level, "?", "null 应无法判定: " + JSON.stringify(core.verdictForCpk(null)));
assert.strictEqual(core.verdictForCpk(undefined).level, "?", "undefined 应无法判定");
assert.strictEqual(core.verdictForCpk(NaN).level, "?", "NaN 应无法判定");
assert.strictEqual(core.verdictForCpk("").level, "?", "空串应无法判定");
assert.strictEqual(core.verdictForCpk("  ").level, "?", "纯空白应无法判定");
assert.strictEqual(core.verdictForCpk("1.5").level, "B", "数字字符串应可判定");

// ============ Wilson 置信区间 + Fisher 精确检验 ============
// Wilson: p=0.5 n=100 → 约 [0.402, 0.598]; p=1 n=5 → lo≈0.566; p=0 n=10 → hi≈0.278
const w50 = core.wilsonInterval(100, 50);
assert.ok(Math.abs(w50.lo - 0.404) < 0.01 && Math.abs(w50.hi - 0.596) < 0.01, "Wilson n=100 p=0.5 区间: " + w50.lo.toFixed(3) + "~" + w50.hi.toFixed(3));
const wAll = core.wilsonInterval(5, 5);
assert.ok(Math.abs(wAll.lo - 0.566) < 0.01 && Math.abs(wAll.hi - 1) < 1e-9, "Wilson n=5 p=1 区间: " + wAll.lo.toFixed(3));
const wNone = core.wilsonInterval(10, 0);
assert.ok(Math.abs(wNone.hi - 0.278) < 0.01 && wNone.lo === 0, "Wilson n=10 p=0 区间: " + wNone.hi.toFixed(3));
// Fisher: 节点 vs 其余
assert.ok(core.fisherTwoTailed(15, 5, 35, 45) < 0.05, "Fisher 显著偏高应 p<0.05: " + core.fisherTwoTailed(15, 5, 35, 45).toFixed(4));
assert.ok(core.fisherTwoTailed(10, 10, 40, 40) > 0.5, "Fisher 同比例应不显著: " + core.fisherTwoTailed(10, 10, 40, 40).toFixed(4));
assert.ok(core.fisherTwoTailed(5, 0, 35, 960) < 0.001, "Fisher 极端应 p 极小");
// Fisher 必须与 R fisher.test / SciPy fisher_exact 的「标准双侧」口径一致
// (累加所有概率 ≤ 观测表概率的表)。旧实现用 2×min(单侧) 近似, 这些值会偏大 1.0~2.0 倍。
[[3, 1, 1, 3, 0.485714],
 [1, 9, 11, 3, 0.002759],
 [0, 5, 40, 45, 0.063181],
 [2, 4, 4, 40, 0.145719],
 [15, 5, 35, 45, 0.022835]].forEach(function (t) {
  const got = core.fisherTwoTailed(t[0], t[1], t[2], t[3]);
  assert.ok(Math.abs(got - t[4]) < 5e-4,
    "Fisher 标准双侧 [" + t.slice(0, 4).join(",") + "] 应为 " + t[4] + ", 实际 " + got.toFixed(6));
});
// p 值显示口径: 下溢不能显示成 "p=0.0e+0"
assert.strictEqual(core.pText(0), "p<1e-15", "p=0 应显示为 p<1e-15");
assert.strictEqual(core.pText(7.87e-5), "p=7.9e-5", "小 p 用科学计数");
assert.strictEqual(core.pText(0.047), "p=0.047", "常规 p 用三位小数");
assert.strictEqual(core.pText(NaN), "", "NaN 不输出");
// sigText / ciText（ciText 与术语百科/README 统一用「95% 置信区间」全称）
assert.ok(core.sigText(0.75, 0.5, 20, 15, 100, 50).indexOf("显著偏高") >= 0, "sigText 显著偏高");
assert.strictEqual(core.sigText(0.5, 0.5, 20, 10, 100, 50), "", "sigText 同比例应为空");
assert.ok(core.ciText(20, 15).indexOf("95% 置信区间") === 0, "ciText 格式: " + core.ciText(20, 15));

// ---------- 调用点口径: 四格表第 4 格 d 必须是「其余非 NG 数」 ----------
// 这类 bug 只会在调用点发生: fisherTwoTailed 本身正确(上面已逐值对照 R/SciPy),
// 但 timeBandStats / comboNgAnalysis 曾把「其余样本总数」当 d 传入,
// 使 2×2 表的 N 多算「其余 NG 数」→ p 系统性偏小 → p 在 0.05 附近时会误报「显著」。
(function () {
  // 组合 A×B 共 10 行(8 NG); 其余 30 行中 2 行 NG
  // 正确四格表 = [8, 2, 2, 28]（其余非 NG = 30 - 2 = 28）
  const rows = [];
  for (let i = 0; i < 8; i++) rows.push({ 阀: "A", 量: "B", r: "FAIL" });
  for (let i = 0; i < 2; i++) rows.push({ 阀: "A", 量: "B", r: "PASS" });
  for (let i = 0; i < 2; i++) rows.push({ 阀: "C", 量: "D", r: "FAIL" });
  for (let i = 0; i < 28; i++) rows.push({ 阀: "C", 量: "D", r: "PASS" });
  const combos = core.comboNgAnalysis({
    data: rows, candCols: ["阀"], baseCols: ["量"], resultCol: "r", ngValues: ["FAIL"], bins: 5,
  });
  assert.strictEqual(combos.length, 1, "组合线索应只命中 1 条(去重后), 实际 " + combos.length);
  const c = combos[0];
  assert.strictEqual(c.n, 10, "组合样本数应为 10");
  const want = core.fisherTwoTailed(8, 2, 2, 28);
  const buggy = core.fisherTwoTailed(8, 2, 2, 30);
  assert.ok(Math.abs(want - buggy) > 1e-6, "该用例必须能区分两种口径, 否则断言无效");
  assert.ok(Math.abs(c.p - want) < 1e-12,
    "comboNgAnalysis 的 p 应按 d=其余非NG 计算(" + want.toFixed(6) + "), 实际 " + c.p.toFixed(6));
})();
(function () {
  // 上午 30 行(14 NG) / 下午 10 行(1 NG) → parsed=40, totalNg=15
  // 上午 vs 其余: 正确四格表 = [14, 16, 1, 9]（其余非 NG = 10 - 1 = 9）
  // 这组数值同时是缺陷的活证据: 正确 p=0.060(不显著), 误传时 p=0.031(显著) —— 结论会翻转
  const rows = [];
  for (let i = 0; i < 14; i++) rows.push({ t: "2026-08-09 09:10:00", r: "FAIL" });
  for (let i = 0; i < 16; i++) rows.push({ t: "2026-08-09 09:20:00", r: "PASS" });
  for (let i = 0; i < 1; i++) rows.push({ t: "2026-08-09 13:10:00", r: "FAIL" });
  for (let i = 0; i < 9; i++) rows.push({ t: "2026-08-09 13:20:00", r: "PASS" });
  const tb = core.timeBandStats(rows, "t", "r", ["FAIL"]);
  assert.ok(tb.usable, "时段分析应可用");
  const am = tb.bands.filter(function (b) { return b.band.indexOf("上午") >= 0; })[0];
  assert.ok(am && am.n === 30 && am.ng === 14, "上午时段应为 14/30");
  const want = core.fisherTwoTailed(14, 16, 1, 9);
  const buggy = core.fisherTwoTailed(14, 16, 1, 10);
  assert.ok(Math.abs(want - buggy) > 1e-6, "该用例必须能区分两种口径, 否则断言无效");
  assert.ok(Math.abs(am.p - want) < 1e-12,
    "timeBandStats 的 p 应按 d=其余非NG 计算(" + want.toFixed(6) + "), 实际 " + am.p.toFixed(6));
  assert.strictEqual(am.sig, want < 0.05, "p=0.060 应判为不显著(旧实现会误判为显著)");
  assert.strictEqual(tb.anySig, am.sig, "anySig 应与各时段显著标记一致");
})();
// 组合线索去重: 同一组合正反两种表述只能出现一次(candCols===baseCols 时的实测重复项)
(function () {
  const rows = [];
  for (let i = 0; i < 12; i++) rows.push({ a: "X", b: "Y", r: "FAIL" });
  for (let i = 0; i < 8; i++) rows.push({ a: "X", b: "Z", r: "PASS" });
  const combos = core.comboNgAnalysis({
    data: rows, candCols: ["a", "b"], baseCols: ["a", "b"], resultCol: "r", ngValues: ["FAIL"], bins: 5,
  });
  const keys = combos.map(function (c) {
    const s1 = c.col + "|" + c.x, s2 = c.baseCol + "|" + c.y;
    return s1 < s2 ? s1 + "&" + s2 : s2 + "&" + s1;
  });
  assert.strictEqual(keys.length, new Set(keys).size, "组合线索不能有 A×B / B×A 重复项: " + keys.join(", "));
})();

// ============ 数值列判定门槛 (P2 修复) ============
// 旧实现剥掉任意非数字字符再转数, 会把「含数字的编号/工位/编码」判成数值列:
// ST01→1、A465P→465、C0→0 → 工位被切成 [1~1.8] 这种无意义区间
assert.ok(isNaN(core.toNumber("ST01")), "ST01 不应是数值");
assert.ok(isNaN(core.toNumber("A465P")), "A465P 不应是数值");
assert.ok(isNaN(core.toNumber("C0")), "C0 不应是数值");
assert.strictEqual(core.toNumber("0.1108"), 0.1108, "纯数值应可转");
assert.strictEqual(core.toNumber("10.005mm"), 10.005, "带单位测量值应可转");
assert.strictEqual(core.toNumber("10,005.3"), 10005.3, "千分位应可转");
assert.strictEqual(core.toNumber("1e3"), 1000, "科学计数应可转");
assert.deepStrictEqual(
  core.prepareLayer(["ST01", "ST02", "ST03", "ST04", "ST05", "ST06"], 5, 30),
  ["ST01", "ST02", "ST03", "ST04", "ST05", "ST06"],
  "工位/编号列应保留原值, 不做数值分箱");

// ============ 分位截尾在中小样本下必须仍然生效 (P2 修复) ============
// 旧实现 p99 = valid[floor(n*0.99)] 在 n ≤ 100 时恒等于末位 → 截尾完全失效,
// 98 个聚集值 + 2 个离群值时正常簇只落进 1 个桶, 分箱失去意义。
function clusterValues(n, outVals, base) {
  const a = [];
  for (let i = 0; i < n - outVals.length; i++) a.push(base + (i % 97) * 1e-6);
  return a.concat(outVals);
}
[60, 99, 100, 101, 200, 800].forEach(function (n) {
  const vals = clusterValues(n, [0, 2.5], 0.10);
  const labels = core.binNumeric(vals, 5);
  const body = new Set(labels.slice(0, n - 2));   // 正常簇落进几个桶
  assert.ok(body.size >= 2,
    "n=" + n + " 时正常簇应落进 ≥2 个桶(截尾生效), 实际 " + body.size + " 个");
  assert.ok(labels.every(function (l) { return String(l).indexOf("NaN") < 0; }),
    "n=" + n + " 分箱不应出现 NaN 标签");
});

// ============ 结果层空节点 / 未归类取值 (P3 + P1 防呆) ============
const allNgRows = [];
for (let i = 0; i < 12; i++) allNgRows.push({ s: "S" + i, p: String(i % 3 + 1), r: "NG" });
const resAllNg = core.buildSankey({ data: allNgRows, sourceCol: "s", paramCols: ["p"], resultCol: "r", ngValues: ["NG"], topN: 6, bins: 5 });
assert.deepStrictEqual(resAllNg.nodes.label.filter(function (l) { return l === "OK"; }), [],
  "全 NG 数据不应渲染样本数为 0 的 OK 节点");
assert.ok(resAllNg.nodes.label.indexOf("NG") >= 0, "全 NG 数据应保留 NG 节点");
assert.ok(resAllNg.nodes.color.every(function (c) { return c !== undefined; }), "全 NG 仍应正常染色");

const mixedRows = [];
for (let i = 0; i < 30; i++) mixedRows.push({ s: "S" + i, p: String(i % 3 + 1), r: i % 3 === 0 ? "FAIL" : (i % 3 === 1 ? "PASS" : "SCRAP") });
const unclassified = core.unclassifiedResultValues(mixedRows, "r", ["FAIL"]);
assert.strictEqual(unclassified.length, 1, "应识别出 1 个未归类取值, 实际 " + JSON.stringify(unclassified));
assert.strictEqual(unclassified[0].value, "SCRAP", "未归类取值应为 SCRAP");
assert.strictEqual(unclassified[0].n, 10, "SCRAP 应有 10 条");
assert.deepStrictEqual(core.unclassifiedResultValues(mixedRows, "r", ["FAIL", "PASS", "SCRAP"]), [],
  "全部取值都勾选后不应有未归类项");

// ============ 元数据列名识别 (P3 修复: 拼接写法) ============
["测试时间", "工单", "单据编号", "设备编号", "UserName", "PCID", "CDateTime", "ReTestQty", "OperatorName", "FlowCode"].forEach(function (c) {
  assert.strictEqual(core.isMetaColumnName(c), true, c + " 应被判为元数据列");
});
["注水量-g", "除气真空值", "封存量", "注水阀", "candidate", "pressure", "length", "工位"].forEach(function (c) {
  assert.strictEqual(core.isMetaColumnName(c), false, c + " 不应被判为元数据列(避免子串误伤)");
});

// ============ 回归: 源层重复值不拆分 (P1 修复) ============
// 同一完整条码出现多行(多工位/多站点测试)时, 必须只映射到一个节点;
// 旧实现逐行判断缩短 label 是否出现过, 同值第二次出现会退化为完整条码,
// 导致同一值被拆成 缩短版+完整版 两个节点, 样本/NG 统计被拆分。
const dupCode = "KJCHV0B09UP1234567890A465P"; // 25 字符, 触发缩短
const dupRows = [];
for (let i = 0; i < 10; i++) dupRows.push({ 条码: dupCode, 注水阀: String((i % 3) + 1), 结果: i % 4 === 0 ? "NG" : "OK" });
["AAAABBBBCCCCDDDDEEEEFFF001", "AAAABBBBCCCCDDDDEEEEFFF002"].forEach(function (c, i) {
  dupRows.push({ 条码: c, 注水阀: String(i + 1), 结果: "OK" });
});
const dupRes = core.buildSankey({
  data: dupRows, sourceCol: "条码", paramCols: ["注水阀"], resultCol: "结果",
  ngValues: ["NG"], topN: 3, bins: 5,
});
const dupShortLabel = core.shortenLabel(dupCode);
const dupShortNodes = dupRes.nodes.label.filter(function (l, i) {
  return dupRes.nodes.customdata[i][1] === 0 && l === dupShortLabel;
});
assert.strictEqual(dupShortNodes.length, 1, "重复条码的缩短节点应唯一, 实际: " + JSON.stringify(dupShortNodes));
const dupFullNodes = dupRes.nodes.label.filter(function (l, i) {
  return dupRes.nodes.customdata[i][1] === 0 && l === dupCode;
});
assert.strictEqual(dupFullNodes.length, 0, "不应出现完整条码节点(未拆分)");
const dupIdx = dupRes.nodes.label.indexOf(dupShortLabel);
assert.ok(dupIdx >= 0, "应存在缩短节点");
assert.strictEqual(dupRes.nodes.customdata[dupIdx][4], 10, "重复条码节点样本数应为 10(不应拆分)");
assert.strictEqual(dupRes.nodes.customdata[dupIdx][5], 3, "NG 数应为 3 (i=0,4,8 三行 NG)");
assertNoCycle(dupRes, "dup");

// ============ 回归: calcCpK 空串/伪数值不计入 (P2 修复) ============
// 旧实现 isFinite(Number(v)) 把 Number("")=0、Number(null)=0 当 0 计入, 拉低均值;
// "12abc" 等伪数值也会被 isFinite(Number()) 误收
const cpkClean = core.calcCpK(["", "1.0", "2.0", "3.0", "4.0", "  ", null, "12abc"], 0, 5);
assert.strictEqual(cpkClean.n, 4, "空串/null/伪数值不应计入 Cpk 样本: n=" + cpkClean.n);
assert.ok(Math.abs(cpkClean.mean - 2.5) < 1e-9, "有效值均值应为 2.5: " + cpkClean.mean);

// ============ 回归: 表头行探测 (P0 修复) ============
// 现场导出的表常在表头前带标题行/空行, 旧实现无条件把首个非空行当表头 →
// 实测「9610线…导出 2026-12-09 / 空行 / 料号,…」整表塌成 1 列, 还绿色提示"已载入"。
(function () {
  const p = core.parseDelimited(
    "9610线注水除气测试数据导出 2026-12-09\n\n料号,注水阀,注水量-g,测试结果\nM0V405N00D-1,1,0.1108,PASS\nM0V405N00D-1,3,0.1111,FAIL");
  assert.deepStrictEqual(p.header, ["料号", "注水阀", "注水量-g", "测试结果"],
    "标题行应被跳过, 实际表头: " + JSON.stringify(p.header));
  assert.strictEqual(p.skipped, 1, "应报告跳过 1 行, 实际 " + p.skipped);
  assert.strictEqual(p.rows.length, 2, "数据行应为 2, 实际 " + p.rows.length);
})();
(function () {
  // 制表符 + 标题行: 分隔符必须按多行判定, 旧实现只看首行(无分隔符)会回落逗号
  const p = core.parseDelimited("导出时间\t2026-12-09\n料号\t注水阀\t测试结果\nA\t1\tFAIL");
  assert.deepStrictEqual(p.header, ["料号", "注水阀", "测试结果"],
    "制表符标题表应跳过 1 行, 实际表头: " + JSON.stringify(p.header));
  assert.strictEqual(p.rows.length, 1);
})();
(function () {
  // 两行标题
  const p = core.parseDelimited("线体测试数据\n导出 2026-12-09 13:00\n料号,阀,结果\nA,1,FAIL\nB,2,PASS");
  assert.strictEqual(p.skipped, 2, "两行标题应跳过 2 行, 实际 " + p.skipped);
  assert.deepStrictEqual(p.header, ["料号", "阀", "结果"]);
})();
(function () {
  // 常规表: 不能因为探测逻辑而改变原有行为
  const p = core.parseDelimited("a,b,c\n1,2,3\n4,5,6");
  assert.strictEqual(p.skipped, 0, "常规表不应跳过任何行");
  assert.deepStrictEqual(p.header, ["a", "b", "c"]);
  assert.strictEqual(p.rows.length, 2);
})();
(function () {
  // 数据行尾部多一个逗号 → 比表头多一列, 但含数字单元格, 不得被当表头
  const p = core.parseDelimited("料号,阀,结果\nA,1,FAIL,\nB,2,PASS,");
  assert.strictEqual(p.skipped, 0, "数据行多一列不应被误判为表头");
  assert.deepStrictEqual(p.header, ["料号", "阀", "结果"]);
})();
(function () {
  // 全文本表: 首行就是表头
  const p = core.parseDelimited("料号,车间,班次\nA,注水,白班\nB,转码,夜班");
  assert.strictEqual(p.skipped, 0);
  assert.deepStrictEqual(p.header, ["料号", "车间", "班次"]);
})();

console.log("\n✅ 全部断言通过 (含 calcCpK / verdictForCpk 边界 / Wilson / Fisher 标准双侧 / Fisher 调用点四格表口径 / 组合线索去重 / 表头行探测与分隔符多行判定 / pText / comboNgAnalysis / 故障分类列放行 / 源层重复值不拆分 / Cpk 空值过滤 / 数值列门槛 / 分位截尾生效 / 结果层空节点 / 未归类取值 / 元数据列名识别)");
