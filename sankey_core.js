/**
 * sankey_core.js — 桑基图核心计算逻辑（纯 JS，无 DOM 依赖）
 *
 * 纯 JS 实现桑基图核心计算逻辑（浏览器 / Node 通用）：
 *   - 数值列等宽分箱
 *   - 离散列超过最大类别数时，低频合并为「其他」
 *   - 节点/链路按「相对基线 NG 占比」染色（tanh 映射到 [-1,1]）
 *
 * 可在 Node.js 中直接测试：node test_core.js
 */
(function (global) {
  "use strict";

  // ---------------------------------------------------------------------
  // 文本工具
  // ---------------------------------------------------------------------
  function shortenLabel(text, prefix, suffix) {
    prefix = prefix || 10;
    suffix = suffix || 6;
    if (text === null || text === undefined) return String(text);
    text = String(text);
    if (text.length <= prefix + suffix + 3) return text;
    return text.slice(0, prefix) + "..." + text.slice(-suffix);
  }

  // ---------------------------------------------------------------------
  // 分隔文本解析（自动识别逗号/制表符/分号，支持引号转义）
  // ---------------------------------------------------------------------
  function detectDelimiter(headerLine) {
    const candidates = [",", "\t", ";"];
    let best = ",";
    let bestCount = -1;
    candidates.forEach(function (d) {
      const count = headerLine.split(d).length;
      if (count > bestCount) {
        bestCount = count;
        best = d;
      }
    });
    return best;
  }

  function parseCell(text) {
    // 去掉首尾空白与引号
    let s = (text || "").trim();
    if (s.length >= 2 && s[0] === '"' && s[s.length - 1] === '"') {
      s = s.slice(1, -1).replace(/""/g, '"');
    }
    return s;
  }

  // 多行版分隔符探测: 逐行统计字段数取「众数」，选把行切得最细且最稳定的分隔符。
  // 原来的单行版只看第一行 —— 现场导出的表首行常是「标题/说明行」（没有分隔符），
  // 三个候选都切出 1 段，于是回落逗号，制表符文件整表解析成 1 列。
  function detectDelimiterLines(lines) {
    const order = ["\t", ",", ";"];   // 同分时优先制表符: 文本里出现 \t 的概率远低于逗号
    let best = ",", bestModal = 0, bestTimes = 0;
    order.forEach(function (d) {
      const freq = {};
      lines.forEach(function (line) {
        const c = line.split(d).length;
        freq[c] = (freq[c] || 0) + 1;
      });
      let modal = 1, times = 0;
      Object.keys(freq).forEach(function (k) {
        const n = freq[k], v = Number(k);
        if (n > times || (n === times && v > modal)) { times = n; modal = v; }
      });
      if (modal > bestModal || (modal === bestModal && times > bestTimes)) {
        best = d; bestModal = modal; bestTimes = times;
      }
    });
    return best;
  }

  function nonEmptyCount(cells) {
    let n = 0;
    for (let i = 0; i < cells.length; i++) if (String(cells[i]).trim() !== "") n++;
    return n;
  }

  // 该行像不像「表头」而不是「数据」: 非空单元格里 ≥60% 不是数字
  function textLikeRow(cells) {
    const nn = cells.filter(function (c) { return String(c).trim() !== ""; });
    if (!nn.length) return false;
    let text = 0;
    nn.forEach(function (c) { if (isNaN(toNumber(c))) text++; });
    return text / nn.length >= 0.6;
  }

  // 行内能做数值转换的非空单元格数。表头几乎不会有；用来挡「数据行比表头多一列」的误判
  function numericCellCount(cells) {
    let n = 0;
    cells.forEach(function (c) {
      if (String(c).trim() !== "" && !isNaN(toNumber(c))) n++;
    });
    return n;
  }

  /**
   * 选表头所在行（不是所有表的第一行都是表头）。
   * 判据: 在前 10 行里找「非空单元格最多」的最早一行，且必须同时满足
   *   ① 它不在第 0 行；② 第 0 行更窄；③ 该行以文本为主且没有任何数字单元格；
   *   ④ 跳过它之后仍有数据行。
   * ③ 里的「无数字单元格」是关键：常见脏数据是数据行尾部多一个逗号导致比表头多一列，
   * 只看「更宽 + 以文本为主」会把那行数据当表头（实测 "A,1,FAIL," 的文本占比 0.67 仍过闸）。
   * @returns {{index:number, skipped:number}}
   */
  function pickHeaderRow(rows) {
    const scan = Math.min(rows.length, 10);
    if (scan < 2) return { index: 0, skipped: 0 };
    const counts = [];
    for (let i = 0; i < scan; i++) counts.push(nonEmptyCount(rows[i]));
    const firstN = counts[0];
    let maxN = 0, maxIdx = 0;
    for (let i = 0; i < scan; i++) {
      if (counts[i] > maxN) { maxN = counts[i]; maxIdx = i; }
    }
    if (maxIdx === 0 || firstN >= maxN) return { index: 0, skipped: 0 };
    if (numericCellCount(rows[maxIdx]) > 0) return { index: 0, skipped: 0 };
    if (!textLikeRow(rows[maxIdx])) return { index: 0, skipped: 0 };
    if (rows.length - maxIdx - 1 < 1) return { index: 0, skipped: 0 };  // 跳过去就没有数据行了
    return { index: maxIdx, skipped: maxIdx };
  }

  function parseDelimited(text) {
    /** 解析 CSV/TSV，返回 { header: string[], rows: string[][], skipped: number } */
    // 剥离 UTF-8 BOM, 避免首列名带上 \uFEFF
    const lines = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").split("\n");
    // 跳过空行和注释行
    const dataLines = [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line || line.startsWith("#")) continue;
      dataLines.push(lines[i]);
    }
    if (dataLines.length === 0) return { header: [], rows: [], skipped: 0 };

    const delim = detectDelimiterLines(dataLines.slice(0, 10));
    const tokenize = function (line) {
      const cells = [];
      let cur = "";
      let inQuote = false;
      for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (inQuote) {
          if (ch === '"') {
            if (line[i + 1] === '"') {
              cur += '"';
              i++;
            } else {
              inQuote = false;
            }
          } else {
            cur += ch;
          }
        } else if (ch === '"') {
          inQuote = true;
        } else if (ch === delim) {
          cells.push(parseCell(cur));
          cur = "";
        } else {
          cur += ch;
        }
      }
      cells.push(parseCell(cur));
      return cells;
    };

    // 表头行不一定是第一行：现场导出的表常见「标题行 / 空行 / 表头 / 数据」
    const pick = pickHeaderRow(dataLines.slice(0, 10).map(tokenize));
    const headerIdx = pick.index;
    const header = tokenize(dataLines[headerIdx]).map(function (h) { return h.trim(); });
    const rows = [];
    for (let i = headerIdx + 1; i < dataLines.length; i++) {
      const cells = tokenize(dataLines[i]);
      if (cells.length > 0 && cells.some(function (c) { return c !== ""; })) {
        rows.push(cells);
      }
    }
    return { header: header, rows: rows, skipped: headerIdx };
  }

  // ---------------------------------------------------------------------
  // 类型推断 / 分箱
  // ---------------------------------------------------------------------
  function toNumber(v) {
    if (v === null || v === undefined) return NaN;
    const orig = String(v).trim();
    if (orig === "") return NaN;
    // 时间/日期类字符串不当作数值: "8:30" 去冒号后是 830, 会被误判为数值列
    if (/[:：]/.test(orig) || /^\d{4}[-/]\d{1,2}[-/]\d{1,2}/.test(orig)) return NaN;
    const compact = orig.replace(/[,\s]/g, "");
    const s = compact.replace(/[^\d.eE+-]/g, "");
    if (s === "") return NaN;
    // 数字占比门槛: 剥掉任意非数字字符再转数会把「含数字的编号/工位/编码」也变成数值
    // ("ST01"→1、"A465P"→465、"C0"→0), 导致这类列被误判为数值列并切成无意义的区间。
    // 只有当「保留下来的数字字符」占原文 ≥70% 时才认定为测量值。
    if (s.length / compact.length < 0.7) return NaN;
    const n = Number(s);
    return isFinite(n) ? n : NaN;
  }

  function isNumericColumn(values, minUnique) {
    /** 数值列：≥80% 可转数字 且 唯一值足够多 */
    minUnique = minUnique || 4;
    if (values.length < 2) return false;
    let numeric = 0;
    const uniq = new Set();
    values.forEach(function (v) {
      const n = toNumber(v);
      if (!isNaN(n)) {
        numeric++;
        uniq.add(n);
      }
    });
    return numeric / values.length >= 0.8 && uniq.size >= minUnique;
  }

  function binNumeric(values, nBins) {
    /**
     * 自适应分箱:
     * - 先做分位数截尾(Winsorize), 避免极端离群值(如 0 或 2.5 的测量异常)拉宽分箱
     * - 在截尾后的 [lo, hi] 内等宽分箱, 保证正常数据能分开
     * - 小于 lo 的归入下限桶, 大于 hi 的归入上限桶(标为异常区间)
     * 比纯等宽分箱对偏态数据更科学。
     *
     * ⚠ 截尾比例是自适应的: 旧实现固定取 valid[floor(n*0.01)] / valid[floor(n*0.99)],
     *   而 floor(n*0.99) = n-1 ⇔ n ≤ 100、floor(n*0.01) = 0 ⇔ n ≤ 99,
     *   即「n ≤ 100 行时截尾完全失效(退化为 min/max)」——实测 98 个聚集值 + 2 个离群值时,
     *   n=99/100 的正常簇只落进 1 个桶(全部挤成一个标签), n=101 起才恢复 5 个桶。
     *   现改为「每侧至少截 1 个」, 并按 1% → 5% → 10% 逐级加大,
     *   直到正常值能落进 ≥2 个桶为止, 保证"正常数据能分开"这个设计承诺在任意样本量下成立。
     */
    const nums = values.map(toNumber);
    const valid = nums.filter(function (n) { return !isNaN(n); });
    if (!valid.length) {
      return values.map(function () { return "(空值)"; });
    }
    valid.sort(function (a, b) { return a - b; });
    const nValid = valid.length;
    if (valid[nValid - 1] === valid[0]) {
      // 只有一个值，分箱无意义，直接返回原值
      return values.map(function (v) {
        const n = toNumber(v);
        return isNaN(n) ? "(空值)" : String(v);
      });
    }
    // fmt 必须先于下方分支定义, 避免 const 暂时性死区(TDZ)报错
    const fmt = function (x) {
      return String(Math.round(x * 1e5) / 1e5);
    };
    // 自适应截尾: 每侧至少截 1 个, 保证两端真的被削掉; 至少留 2 个样本
    const RATIOS = [0.01, 0.05, 0.10];
    let lo = valid[0], hi = valid[nValid - 1], width = (hi - lo) / nBins;
    for (let k = 0; k < RATIOS.length; k++) {
      const trim = Math.min(
        Math.max(1, Math.round(nValid * RATIOS[k])),
        Math.max(0, Math.floor((nValid - 2) / 2))
      );
      const l2 = valid[trim], h2 = valid[nValid - 1 - trim];
      const w2 = (h2 - l2) / nBins;
      lo = l2; hi = h2; width = w2;
      if (!(w2 > 0)) break;                     // 截尾后区间退化为一点 → 交给下方原值兜底分支
      const seen = new Set();
      for (let i = trim; i <= nValid - 1 - trim; i++) {
        let idx = Math.floor((valid[i] - lo) / width);
        if (idx >= nBins) idx = nBins - 1;
        if (idx < 0) idx = 0;
        seen.add(idx);
      }
      if (seen.size >= 2) break;                // 正常值已能落进 ≥2 个桶 → 不再加大截尾
    }
    if (!(width > 0)) {
      // p1===p99: 正常值高度集中(如 999 个 0 + 1 个离群), 分箱无意义;
      // 直接返回原值, 仅把截尾边界外的离群值标为 <lo / >hi, 避免 [NaN ~ NaN] 标签
      return values.map(function (v) {
        const n = toNumber(v);
        if (isNaN(n)) return "(空值)";
        if (n < lo) return "<" + fmt(lo);
        if (n > hi) return ">" + fmt(hi);
        return String(v);
      });
    }
    const labels = values.map(function (v) {
      const n = toNumber(v);
      if (isNaN(n)) return "(空值)";
      if (n < lo) return "<" + fmt(lo);              // 低于下限 → 异常低值桶
      if (n > hi) return ">" + fmt(hi);              // 高于上限 → 异常高值桶
      let idx = Math.floor((n - lo) / width);
      if (idx >= nBins) idx = nBins - 1;
      if (idx < 0) idx = 0;
      const l2 = lo + idx * width;
      const h2 = l2 + width;
      return "[" + fmt(l2) + " ~ " + fmt(h2) + "]";
    });
    return labels;
  }

  function collapseLowCardinality(values, maxCardinality) {
    /** 离散列类别数过多时，低频类别合并为「其他」 */
    const counts = new Map();
    values.forEach(function (v) {
      const key = v === "" || v === null || v === undefined ? "(空值)" : String(v);
      counts.set(key, (counts.get(key) || 0) + 1);
    });
    if (counts.size <= maxCardinality) {
      return values.map(function (v) {
        return v === "" || v === null || v === undefined ? "(空值)" : String(v);
      });
    }
    const top = Array.from(counts.entries())
      .sort(function (a, b) { return b[1] - a[1]; })
      .slice(0, maxCardinality - 1)
      .map(function (e) { return e[0]; });
    return values.map(function (v) {
      const key = v === "" || v === null || v === undefined ? "(空值)" : String(v);
      return top.indexOf(key) >= 0 ? key : "其他";
    });
  }

  // 整数低基数列(如档位 1/2/3/4)当离散处理, 不做连续分箱
  function isIntegerLowCardinality(values, maxCardinality) {
    const uniq = new Set();
    for (let i = 0; i < values.length; i++) {
      const v = values[i];
      if (v === "" || v === null || v === undefined) continue;
      const n = Number(v);
      if (!isFinite(n) || !Number.isInteger(n)) return false;
      uniq.add(n);
      if (uniq.size > maxCardinality) return false;
    }
    return uniq.size >= 2 && uniq.size <= maxCardinality;
  }

  function prepareLayer(values, nBins, maxCardinality) {
    /** 把一列变成适合做桑基图节点的离散标签 */
    if (isNumericColumn(values)) {
      // 整数档位(1/2/3/4)保留为离散节点, 连续数值才分箱
      if (isIntegerLowCardinality(values, maxCardinality)) {
        return collapseLowCardinality(values, maxCardinality);
      }
      return binNumeric(values, nBins);
    }
    return collapseLowCardinality(values, maxCardinality);
  }

  // ---------------------------------------------------------------------
  // 颜色
  // ---------------------------------------------------------------------
  function ngRatioToColorAxis(ngRatio, baseline) {
    // 全 OK(baseline=0) 或 全 NG(baseline=1) 时 diff 恒为 0 → 全灰, 失去红蓝语义;
    // 统一以 0.5 为参考: 全 OK 全蓝 / 全 NG 全红, 与正常数据的行为一致
    if (!(baseline > 0) || baseline >= 1) baseline = 0.5;
    const diff = (ngRatio - baseline) / Math.max(baseline, 0.05);
    return Math.tanh(diff * 1.5);
  }

  function mixColor(colorAxis) {
    colorAxis = Math.max(-1, Math.min(1, colorAxis));
    let r, g, b;
    if (colorAxis >= 0) {
      const t = colorAxis;
      r = Math.round(210 + (230 - 210) * t);
      g = Math.round(210 - 130 * t);
      b = Math.round(210 - 100 * t);
    } else {
      const t = -colorAxis;
      r = Math.round(210 - 60 * t);
      g = Math.round(210 - 40 * t);
      b = Math.round(210 + (230 - 210) * t);
    }
    return [r, g, b];
  }

  function colorForNode(axis) {
    const c = mixColor(axis);
    return "rgb(" + c[0] + "," + c[1] + "," + c[2] + ")";
  }

  function colorForLink(axis) {
    const c = mixColor(axis);
    return "rgba(" + c[0] + "," + c[1] + "," + c[2] + ",0.6)";
  }

  // ---------- JMP 风格二色模式: 以基线 NG 占比为界, 上红下蓝 ----------
  function colorForNodeBinary(axis) {
    return axis >= 0 ? "rgb(221,63,63)" : "rgb(58,110,205)";
  }

  function colorForLinkBinary(axis) {
    return axis >= 0 ? "rgba(221,63,63,0.6)" : "rgba(58,110,205,0.6)";
  }

  // ---------------------------------------------------------------------
  // 统计推断: Wilson 置信区间 + Fisher 精确检验
  // ---------------------------------------------------------------------
  function wilsonInterval(n, ng, z) {
    /**
     * 二项比例的 Wilson 95% 置信区间（小样本比正态近似更准）。
     * 返回 { lo, hi }（0~1）；n<1 返回 {lo:0, hi:0}。
     */
    z = z || 1.96;
    if (n < 1 || ng < 0 || ng > n) return { lo: 0, hi: 0 };
    const p = ng / n;
    const denom = 1 + z * z / n;
    const center = p + z * z / (2 * n);
    const margin = z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n));
    return {
      lo: Math.max(0, (center - margin) / denom),
      hi: Math.min(1, (center + margin) / denom),
    };
  }

  function logFact(n) {
    /** ln(n!)，Stirling 近似（n<=1 返回 0） */
    if (n < 0) return NaN;
    if (n <= 1) return 0;
    return n * Math.log(n) - n + 0.5 * Math.log(2 * Math.PI * n) + 1 / (12 * n) - 1 / (360 * n * n * n);
  }

  function fisherTableProbLog(x, N, K, n) {
    /** ln P(X = x)，X ~ 超几何(N 总体, K 成功数, n 抽签数) */
    return logFact(K) - logFact(x) - logFact(K - x)
      + logFact(N - K) - logFact(n - x) - logFact(N - K - n + x)
      - logFact(N) + logFact(n) + logFact(N - n);
  }

  function fisherTwoTailed(a, b, c, d) {
    /**
     * 2×2 表 Fisher 精确检验（双侧），与 R fisher.test / SciPy fisher_exact 同口径:
     *        NG  非NG
     * 节点   a    b
     * 其余   c    d
     * 返回 p 值(0~1)。用于判断节点 NG 率与整体基线是否有显著差异。
     *
     * 口径说明: 标准双侧 = 累加所有「表格概率 ≤ 观测表概率」的表概率之和。
     * 旧实现用 2×min(单侧) 近似, 实测系统性高估(某类别零 NG 时恰好 2.00×),
     * 大范围扫描中 2.41% 的 2×2 表会翻转 p<0.05 的显著性结论 → 已改为标准双侧。
     */
    const N = a + b + c + d;
    if (N <= 0) return 1;
    const K = a + c, n = a + b, k = a;
    const lo = Math.max(0, n - (N - K)), hi = Math.min(K, n);
    if (lo > hi || K < 0 || n < 0) return 1;
    const lObs = fisherTableProbLog(k, N, K, n);
    let p = 0;
    for (let x = lo; x <= hi; x++) {
      const l = fisherTableProbLog(x, N, K, n);
      // +1e-7 容差: 浮点误差下与观测表等概率的表必须计入
      if (l <= lObs + 1e-7) p += Math.exp(l);
    }
    return Math.max(0, Math.min(1, p));
  }

  function pText(p) {
    /**
     * p 值的统一显示口径（界面各处共用, 避免一处 "p<0.001"、一处 "p=7.9e-5"）。
     * p 下溢为 0 时输出 "p<1e-15", 而不是 "p=0.0e+0"（p 不可能恰好为 0）。
     */
    if (p === null || p === undefined || typeof p !== "number" || isNaN(p)) return "";
    if (!(p > 0)) return "p<1e-15";
    if (p < 0.001) return "p=" + p.toExponential(1);
    return "p=" + p.toFixed(3);
  }

  function erf(x) {
    /** 误差函数近似（Abramowitz & Stegun 7.1.26），用于相关系数 p 值的正态近似 */
    const s = x < 0 ? -1 : 1;
    x = Math.abs(x);
    const t = 1 / (1 + 0.3275911 * x);
    const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x);
    return s * y;
  }

  function normalTwoTail(z) {
    /** 标准正态双侧 p 值：P(|Z| >= |z|) */
    return Math.max(0, 1 - erf(Math.abs(z) / Math.SQRT2));
  }

  function ciText(n, ng) {
    /** hover 用置信区间文本（与术语百科/README 统一用「95% 置信区间」全称） */
    if (n < 1) return "";
    const c = wilsonInterval(n, ng);
    return "95% 置信区间: " + (c.lo * 100).toFixed(1) + "%~" + (c.hi * 100).toFixed(1) + "%";
  }

  function sigText(ngRatio, baseline, n, ng, totalN, totalNg) {
    /**
     * 节点 vs 整体基线的显著性文本。
     * 返回 "显著偏高 (p=0.004)" / "显著偏低 (p=0.021)" / ""(不显著)。
     * 用 Fisher 精确检验(2×2: 节点 vs 其余), p<0.05 视为显著。
     */
    if (n < 1 || totalN < 2) return "";
    const a = ng, b = n - ng;
    const c = totalNg - ng, d = totalN - n - (totalNg - ng);
    if (c < 0 || d < 0) return "";
    const p = fisherTwoTailed(a, b, c, d);
    if (!(p < 0.05)) return "";
    const dir = ngRatio >= baseline ? "偏高" : "偏低";
    return "显著" + dir + " (" + pText(p) + ")";
  }

  // ---------------------------------------------------------------------
  // Cpk 过程能力计算
  // ---------------------------------------------------------------------
  function meanStd(values) {
    /** values: 数值数组（已过滤 NaN），返回 {n, mean, sd(样本标准差)} */
    const n = values.length;
    if (n === 0) return { n: 0, mean: NaN, sd: NaN };
    const mean = values.reduce(function (a, b) { return a + b; }, 0) / n;
    let sum = 0;
    for (let i = 0; i < n; i++) {
      const d = values[i] - mean;
      sum += d * d;
    }
    const sd = n > 1 ? Math.sqrt(sum / (n - 1)) : 0;
    return { n: n, mean: mean, sd: sd };
  }

  function calcCpK(values, lsl, usl) {
    /**
     * 计算过程能力指数。lsl / usl 可传 null 表示单侧。
     * 返回 {n, mean, sd, cp, cpk, usable}；数据不足或 σ=0 时 usable=false。
     */
    // 严格数值清洗: 空串/null/undefined 及伪数值("12abc"/"0.5.5"/"8:30")不计入。
    // 旧实现 isFinite(Number(v)) 会把 Number("")=0、Number(null)=0 当 0 计入,
    // 空值会拉低均值/标准差, 使 Cpk 结果失真。
    const clean = [];
    values.forEach(function (v) {
      if (v === null || v === undefined) return;
      const s = String(v).trim();
      if (s === "") return;
      if (!/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(s)) return;
      const n = Number(s);
      if (isFinite(n)) clean.push(n);
    });
    const { n, mean, sd } = meanStd(clean);
    const base = { n: n, mean: mean, sd: sd, cp: null, cpk: null, usable: false };
    if (n < 2 || !(sd > 0)) return base;

    let cp = null;
    let cpk = null;
    if (lsl !== null && lsl !== undefined && usl !== null && usl !== undefined) {
      cp = (usl - lsl) / (6 * sd);
    }
    if (lsl !== null && lsl !== undefined) {
      cpk = (mean - lsl) / (3 * sd);
    }
    if (usl !== null && usl !== undefined) {
      const c = (usl - mean) / (3 * sd);
      cpk = cpk === null ? c : Math.min(cpk, c);
    }
    return { n: n, mean: mean, sd: sd, cp: cp, cpk: cpk, usable: true };
  }

  function verdictForCpk(cpk) {
    /**
     * 判级：与 cpk_calculator.html 保持一致的 A/B/C/D 分级。
     * ⚠ isFinite(null) === true（Number(null)=0），若只写 !isFinite(cpk) 会让"无有效样本"
     *   落进阈值比较 → null 当 0 用 → 误报 "D 级·不足"。必须显式拦住 null / 空串 / 非数值，
     *   与 undefined / NaN 一样返回"无法判定"。
     */
    let v = cpk;
    if (typeof v === "string") v = v.trim() === "" ? NaN : Number(v);
    if (v === null || v === undefined || !isFinite(v)) return { level: "?", text: "无法判定", color: "#64748b" };
    if (v >= 1.67) return { level: "A", text: "优秀", color: "#1a7f37" };
    if (v >= 1.33) return { level: "B", text: "合格", color: "#0969da" };
    if (v >= 1.0) return { level: "C", text: "边缘", color: "#9a6700" };
    return { level: "D", text: "不足", color: "#cf222e" };
  }

  // ---------------------------------------------------------------------
  // 核心：构造桑基图
  // ---------------------------------------------------------------------
  function buildSankey(opts) {
    /**
     * opts:
     *   data: object[]           行数据（每行是 { 列名: 值 }）
     *   sourceCol: string        源列
     *   paramCols: string[]      参数列（按顺序）
     *   resultCol: string        结果列
     *   ngValues: string[]       视为 NG 的值（忽略大小写）
     *   topN: number             源列保留数量，其余合并「其他」
     *   bins: number             数值分箱数
     *   maxCardinality: number   离散列最大类别数
     *   labels: object           { ng: 'NG', ok: 'OK' }
     * 返回:
     *   { nodes:{label[],color[],ngRatio[]}, links:{source[],target[],value[],color[]}, title }
     */
    const data = opts.data;
    const sourceCol = opts.sourceCol;
    const paramCols = opts.paramCols;
    const resultCol = opts.resultCol;
    const ngValues = (opts.ngValues || ["NG"]).map(function (v) {
      return String(v).trim().toUpperCase();
    });
    const topN = opts.topN || 6;
    const bins = opts.bins || 5;
    const maxCardinality = opts.maxCardinality || 30;
    const colorMode = opts.colorMode === "binary" ? "binary" : "gradient";
    const labelLen = opts.labelLen || {};
    const LABEL_NG = (opts.labels && opts.labels.ng) || "NG";
    const LABEL_OK = (opts.labels && opts.labels.ok) || "OK";

    if (!data.length || !paramCols.length) {
      return null;
    }

    // 1. 结果二元化
    const rows = data.map(function (r) {
      const raw = String(r[resultCol] === null || r[resultCol] === undefined ? "" : r[resultCol]).trim().toUpperCase();
      return {
        src: String(r[sourceCol] === null || r[sourceCol] === undefined ? "" : r[sourceCol]),
        params: paramCols.map(function (c) {
          return r[c] === null || r[c] === undefined ? "" : r[c];
        }),
        isNG: ngValues.indexOf(raw) >= 0 ? 1 : 0,
      };
    });
    const baselineNg = rows.reduce(function (s, r) { return s + r.isNG; }, 0) / rows.length;

    // 2. 源列 top-N: 按「NG 数优先、出现次数其次」排序, 保证单独显示的是最有问题的条码
    //    (以前只按出现次数, 唯一值全为 1 时等于随机挑前 N 行, 对"查 NG"没有意义)
    const srcAgg = new Map();  // src -> {n, ng}
    rows.forEach(function (r) {
      const e = srcAgg.get(r.src) || { n: 0, ng: 0 };
      e.n++;
      e.ng += r.isNG;
      srcAgg.set(r.src, e);
    });
    const topSrc = Array.from(srcAgg.entries())
      .sort(function (a, b) {
        if (b[1].ng !== a[1].ng) return b[1].ng - a[1].ng;   // NG 数多的优先
        return b[1].n - a[1].n;                                // 其次出现次数多
      })
      .slice(0, topN)
      .map(function (e) { return e[0]; });
    const isTop = new Set(topSrc);
    rows.forEach(function (r) {
      if (!isTop.has(r.src)) r.src = "其他";
    });

    // 3. 各层节点
    // 源层缩短 label 必须唯一: 两个不同完整条码缩短后相同(如前缀/后缀都相同)会被合并成
    // 同一节点, 且点击节点无法筛到第二个值; 同一完整值多次出现(多工位/多站点测试)时
    // 也必须只映射到一个 label——旧实现逐行判断"label 是否已出现过", 第二次出现同值会
    // 退化为完整条码, 导致同一值被拆成「缩短版 + 完整版」两个节点, 样本数/NG 数统计
    // 被拆分、完整 label 超长撑坏布局。修复: 先按「唯一完整值」分配 label(冲突才退化),
    // 行按完整值查表, 保证同一完整值永远只对应一个节点。
    const labelOfSrc = new Map();   // 完整值 → 最终 label
    const usedLabel = new Set();    // 已占用的 label
    const lbBudget = labelLen.max || 0;   // 横向字数预算(由渲染层按层间距算出, 0 = 不限制)
    rows.forEach(function (r) {
      if (!labelOfSrc.has(r.src)) {
        let s = shortenLabel(r.src, labelLen.prefix, labelLen.suffix);
        if (usedLabel.has(s)) {
          // 缩短后与已有 label 冲突(不同完整值前缀+后缀相同, 同一产线的条码很常见) →
          // 在字数预算内重新分配「前缀 / 后缀」的配比以区分, 而不是直接退化成完整值
          // (完整值往往 20+ 字符, 会撑破布局并压到相邻层的标签上)
          const budget = lbBudget || ((labelLen.prefix || 10) + (labelLen.suffix || 6) + 3);
          for (let pre = (labelLen.prefix || 10) + 2; pre <= Math.max(6, budget - 6); pre += 2) {
            const cand = shortenLabel(r.src, pre, Math.max(2, budget - 3 - pre));
            if (cand.length > budget) break;
            s = cand;
            if (!usedLabel.has(s)) break;
          }
          if (usedLabel.has(s)) s = r.src;   // 兜底: 同长同前后缀, 只能上完整值
        }
        labelOfSrc.set(r.src, s);
        usedLabel.add(s);
      }
    });
    const srcShort = rows.map(function (r) { return labelOfSrc.get(r.src); });
    const paramLayers = paramCols.map(function (_, i) {
      return prepareLayer(
        rows.map(function (r) { return r.params[i]; }),
        bins,
        maxCardinality
      );
    });

    // 结果层标签由真实数据生成(而不是固定 [NG, OK]) → 全 NG / 全 OK 时不再渲染
    // 样本数为 0 的孤立对侧节点(过去会出现一个没有链路的空 OK 节点)
    const resultList = rows.map(function (r) { return r.isNG ? LABEL_NG : LABEL_OK; });

    const layerLists = [srcShort].concat(paramLayers).concat([resultList]);

    // 4. 每层每个值的统计 {ratio, n, ng}（ratio = NG 占比）
    function layerStat(list) {
      const map = new Map();
      rows.forEach(function (r, i) {
        const key = list[i];
        const e = map.get(key) || { n: 0, ng: 0 };
        e.n++;
        e.ng += r.isNG;
        map.set(key, e);
      });
      const out = {};
      map.forEach(function (e, k) {
        out[k] = { ratio: e.n ? e.ng / e.n : 0, n: e.n, ng: e.ng };
      });
      return out;
    }

    const layerStats = [layerStat(srcShort)];
    paramLayers.forEach(function (list) { layerStats.push(layerStat(list)); });
    // 结果层统计: 键用 LABEL_NG / LABEL_OK(兼容自定义结果标签), 计数取自真实数据
    const resultStat = layerStat(resultList);
    if (!(LABEL_NG in resultStat)) resultStat[LABEL_NG] = { ratio: 1, n: 0, ng: 0 };
    if (!(LABEL_OK in resultStat)) resultStat[LABEL_OK] = { ratio: 0, n: 0, ng: 0 };
    layerStats.push(resultStat);

    // 去重; 层内按 NG 占比降序(红色热点聚在顶部), 作为初始布局提示, 比字符串排序更直观
    const layerNodes = layerLists.map(function (list, li) {
      const uniq = Array.from(new Set(list));
      uniq.sort(function (a, b) {
        const ra = layerStats[li][a] ? layerStats[li][a].ratio : 0;
        const rb = layerStats[li][b] ? layerStats[li][b].ratio : 0;
        return rb - ra;
      });
      return uniq;
    });

    // 5. 染色轴 + 节点索引
    // 关键: 节点索引用「层索引 + 值」复合键, 避免跨层同 label(如"其他"/"1")被合并成同一节点,
    //      否则链路会指回自身/前层, 形成环状结构
    const nodeIndex = {};
    const allNodes = [];
    const nodeKeys = [];
    const nodeNgRatio = {};
    const nodeNgCount = {};   // 每节点 NG 样本数
    const nodeNCount = {};    // 每节点样本数
    const nodeAxis = {};
    layerNodes.forEach(function (layer, li) {
      layer.forEach(function (n) {
        const key = li + "\u0000" + n;
        const st = layerStats[li][n];
        const nCnt = st ? st.n : 0;
        nodeNgRatio[key] = st ? st.ratio : 0;
        nodeNgCount[key] = st ? st.ng : 0;
        nodeNCount[key] = nCnt;
        // 小样本保护: n<5 的节点 NG 占比不可靠(如 2 条全 NG → 100% 深红), 会把偶然当根因;
        // 染色置灰(axis=0), hover 时另提示"样本不足"
        nodeAxis[key] = nCnt < 5 ? 0 : ngRatioToColorAxis(nodeNgRatio[key], baselineNg);
        if (!(key in nodeIndex)) {
          nodeIndex[key] = allNodes.length;
          allNodes.push(n);
          nodeKeys.push(key);
        }
      });
    });
    const nodeColors = nodeKeys.map(function (k) {
      return colorMode === "binary" ? colorForNodeBinary(nodeAxis[k]) : colorForNode(nodeAxis[k]);
    });

    // 6. 链路：相邻层两两计数
    const srcL = [], tgtL = [], valL = [], colorL = [];
    const colLists = [srcShort].concat(paramLayers);
    colLists.forEach(function (list, i) {
      const rightList = (i + 1 < colLists.length) ? colLists[i + 1] : resultList;
      const counts = new Map();
      list.forEach(function (l, r) {
        const key = l + "\u0000" + rightList[r];
        counts.set(key, (counts.get(key) || 0) + 1);
      });
      counts.forEach(function (cnt, key) {
        const idx = key.indexOf("\u0000");
        const l = key.slice(0, idx);
        const rt = key.slice(idx + 1);
        srcL.push(nodeIndex[i + "\u0000" + l]);
        tgtL.push(nodeIndex[(i + 1) + "\u0000" + rt]);
        valL.push(cnt);
        // 链路颜色 = 该链路下游(目标节点)的 NG 浓度: 流入 FAIL 的链路红, 流入 PASS 的链路蓝
        const axis = nodeAxis[(i + 1) + "\u0000" + rt] === undefined ? 0 : nodeAxis[(i + 1) + "\u0000" + rt];
        colorL.push(colorMode === "binary" ? colorForLinkBinary(axis) : colorForLink(axis));
      });
    });

    // 7. 标题: 取「NG 数最多」的源值(完整条码), 展示用缩短 label
    //    原实现用缩短后的 label 去查 srcAgg(完整 key), 几乎必 undefined → 排序失效 → pop() 取到数据最后一行
    let headRaw = "", headNg = -1;
    srcAgg.forEach(function (e, k) {
      if (e.ng > headNg) { headNg = e.ng; headRaw = k; }
    });
    const head = headRaw ? shortenLabel(headRaw) : "其他";
    const restSrc = Math.max(0, layerNodes[0].length - 1);
    // 只有一个源值时不写「& 0 more」（旧实现在单源列数据集上会输出「xxx & 0 more」）
    const title = restSrc > 0 ? (head + " & " + restSrc + " more") : head;

    // 节点所属层信息（供"点击节点 → 筛选数据子集"使用）
    // layerCols: 每一层对应的原始列名
    const layerCols = [sourceCol].concat(paramCols).concat([resultCol]);
    const nodeLayerIdx = [];
    const nodeColName = [];
    // 每个节点用于筛选的原始值: 源层用完整值, 参数层用分箱/合并后的标签
    const nodeFilterValue = [];
    // 源层: 缩短 label 之后无法直接匹配原始行, 需要映射回完整值。
    // 必须与 srcShort 数组索引对齐(同一 label 唯一, 冲突时 srcShort 已退化为完整值)
    const srcShortToRaw = {};
    rows.forEach(function (r, i) {
      const key = srcShort[i];
      if (!(key in srcShortToRaw)) srcShortToRaw[key] = r.src;
    });

    layerNodes.forEach(function (layer, li) {
      layer.forEach(function (n) {
        const idx = nodeIndex[li + "\u0000" + n];
        if (nodeLayerIdx[idx] === undefined) {
          nodeLayerIdx[idx] = li;
          nodeColName[idx] = layerCols[li];
          if (li === 0) {
            nodeFilterValue[idx] = srcShortToRaw[n] !== undefined ? srcShortToRaw[n] : n;
          } else {
            nodeFilterValue[idx] = n; // 参数层 / 结果层的标签即可直接匹配
          }
        }
      });
    });

    return {
      nodes: {
        label: allNodes,
        color: nodeColors,
        ngRatio: nodeKeys.map(function (k) { return nodeNgRatio[k]; }),
        // 每个节点: [NG占比, 层索引, 列名, 筛选用原始值, 样本数n, NG数, 完整取值,
        //           小样本警示, 置信区间文本, 显著性文本]
        // 完整取值: 源层是完整 FlowCode; 其余层同 label
        // 警示/区间/显著性都是 hover 用的预生成文本(空串不显示), 不能塞进 hovertemplate 数组:
        // Plotly sankey 的 node.hovertemplate 不支持数组, 数组会导致 hover 完全消失
        customdata: nodeKeys.map(function (k, i) {
          const nCnt = nodeNCount[k];
          const ngCnt = nodeNgCount[k];
          const ratio = nodeNgRatio[k];
          const totalN = rows.length;
          const totalNg = Math.round(baselineNg * totalN);
          const sig = sigText(ratio, baselineNg, nCnt, ngCnt, totalN, totalNg);
          return [
            ratio,
            nodeLayerIdx[i],
            nodeColName[i],
            nodeFilterValue[i],
            nCnt,
            ngCnt,
            nodeFilterValue[i],
            (nCnt >= 0 && nCnt < 5) ? "<br>⚠ 样本不足(n=" + nCnt + ")，颜色仅供参考" : "",
            "<br>" + ciText(nCnt, ngCnt),
            sig ? "<br>vs 整体: " + sig : "",
          ];
        }),
      },
      links: { source: srcL, target: tgtL, value: valL, color: colorL },
      title: title,
      baselineNg: baselineNg,
      // 逐行层标签(与传入 data 的行序一一对应, 第 0 层为源列原始值):
      // 供「点击节点 → 筛选子集」复用出图时的分箱结果。时间演化切片下切片与全量的
      // 分箱边界不同, 若筛选时用全量重算会得到与图上节点不同的标签 → 筛出 0 行。
      rowLayerLabels: [rows.map(function (r) { return r.src; })].concat(paramLayers),
      // 每层信息: {name: 字段名, indices: 该层节点索引} —— 用于 X 轴层标题
      layers: layerNodes.map(function (layer, li) {
        return {
          name: layerCols[li],
          indices: layer.map(function (n) { return nodeIndex[li + "\u0000" + n]; }),
        };
      }),
    };
  }

  // ---------------------------------------------------------------------
  // 结果列取值体检: 找出「未被勾选为不良」的取值
  // ---------------------------------------------------------------------
  const OK_ISH = ["OK", "PASS", "PASSED", "合格", "正常", "良品", "良好", "GOOD", "TRUE", "Y", "是", "1"];
  function unclassifiedResultValues(data, resultCol, ngValues) {
    /**
     * 返回结果列里「既没被勾选为不良、也不像常规合格值」的取值 + 计数。
     * 这些取值在 buildSankey 里会被按 OK 计入, 会让 NG 率偏低 —— 必须在界面上明确提示,
     * 否则用户会以为显示的 NG 率就是真实不良率。
     * 实测: 结果值 FAIL/PASS/REWORK 且只勾 FAIL 时, 界面显示 NG 占比 20.0%,
     *      而 FAIL+REWORK 的真实不良率是 40.0%。
     */
    const ngSet = {};
    (ngValues || []).forEach(function (v) { ngSet[String(v).trim().toUpperCase()] = true; });
    const agg = new Map();
    (data || []).forEach(function (r) {
      const raw = String(r[resultCol] === null || r[resultCol] === undefined ? "" : r[resultCol]).trim();
      if (raw === "") return;
      const up = raw.toUpperCase();
      if (ngSet[up]) return;
      if (OK_ISH.indexOf(up) >= 0) return;
      agg.set(raw, (agg.get(raw) || 0) + 1);
    });
    return Array.from(agg.entries())
      .map(function (e) { return { value: e[0], n: e[1] }; })
      .sort(function (a, b) { return b.n - a.n; });
  }

  // ---------------------------------------------------------------------
  // 重要列自动识别: 信息增益（相对 NG/OK 结果）
  // ---------------------------------------------------------------------
  function entropy(p) {
    if (!(p > 0) || p >= 1) return 0;
    return -p * Math.log2(p) - (1 - p) * Math.log2(1 - p);
  }

  // ---------------------------------------------------------------------
  // 时间列识别（全站唯一口径）
  // ---------------------------------------------------------------------
  // 曾经是三套口径: 数据质量报告用 /时间|时刻|日期|date|time/, 时间演化与时段分析用
  // /时间|时刻|date|time/ —— 结果列名叫「日期」时, 质量报告标它是"时间", 时间演化却不触发。
  const TIME_COL_RE = /时间|时刻|日期|date|time/i;
  function isTimeColumnName(name) {
    return TIME_COL_RE.test(String(name === null || name === undefined ? "" : name));
  }

  // ---------------------------------------------------------------------
  // 元数据列名识别（scoreColumns 与 Cpk 参数列共用同一套口径, 避免两处不一致）
  // ---------------------------------------------------------------------
  const META_KW_CN = [
    "时间", "时刻", "日期", "cdate", "datetime",
    "编号", "单据", "工单", "批次", "批号", "pcd",
    "设备", "车间", "线别", "部门", "站点", "通道",
    "异常", "错误", "retest", "rework", "复测", "返工", "操作员",
  ];
  // 英文元数据词分三档匹配, 兼顾"不漏排拼接写法(UserName/PCID)"与"不误杀普通英文词(candidate)":
  //   短缩写(id/no/sn): 词边界 or 整词 or 「≤6 字符且以 id 结尾」(PCID/UUID)
  //   长实词(user/name/code/operator): 允许在单词内子串匹配(用户名/文件名/条码码值都含它们)
  //   时间词(time/date): 只认词边界或驼峰切词后的整词
  //     —— 若也对子串放行, "candidate" 会因为结尾恰好是 "date" 而被误排。
  const EX_EN_SHORT = ["id", "no", "sn"];
  const EX_EN_SUB = ["user", "name", "code", "operator"];
  const EX_EN_WORD = ["time", "date"];
  function camelWords(s) {
    return String(s)
      .replace(/([a-z0-9])([A-Z])/g, "$1 $2")          // userName → user Name
      .replace(/([A-Z]{2,})([A-Z][a-z])/g, "$1 $2")    // PCIDValue → PCID Value
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter(function (w) { return !!w; });
  }
  function hitExcludeEn(low) {
    const parts = camelWords(low);
    const flat = parts.join(" ");
    if (!flat) return false;
    if (EX_EN_SHORT.some(function (k) {
      return new RegExp("(^|[^a-z0-9])" + k + "([^a-z0-9]|$)").test(flat) ||
        parts.indexOf(k) >= 0 ||
        (k === "id" && /id$/.test(flat) && flat.length <= 6);
    })) return true;
    if (EX_EN_SUB.some(function (k) { return flat.indexOf(k) >= 0; })) return true;
    return EX_EN_WORD.some(function (k) {
      return new RegExp("(^|[^a-z0-9])" + k + "([^a-z0-9]|$)").test(flat) || parts.indexOf(k) >= 0;
    });
  }
  function isMetaColumnName(name, extraKw) {
    /** 列名是否属于「时间 / 编号 / 设备 / 工位」这类不该当分析参数的元数据 */
    const low = String(name === null || name === undefined ? "" : name).toLowerCase();
    if (!low) return false;
    if (META_KW_CN.concat(extraKw || []).some(function (k) { return low.indexOf(k) >= 0; })) return true;
    return hitExcludeEn(low);
  }

  // ---------------------------------------------------------------------
  // 故障分类列识别（异常原因 / 错误代码 / 不良类别 …）
  // 这类列是"问题出在哪一步"的直接记录 —— 但它们是 NG 判定**之后**才填的后置标注,
  // IG 恒等于 1.000。因此:
  //   · 推荐面板要放行(能被看到、能手动勾选), 不能被元数据黑名单一刀切排除;
  //   · 但不能默认勾进参数层 —— 进了参数层会在贪心分裂里第一时间被选中,
  //     把真正能调的工艺参数全压在后面(实测决策树只吐出「若异常原因∈{…}→100% FAIL」)。
  // 一处定义, 三处共用(scoreColumns / 推荐默认勾选 / 决策树与组合候选), 避免口径漂移。
  const FAULT_CLASS_KW = ["原因", "代码", "类别", "分类", "说明", "描述", "备注", "类型"];
  const FAULT_SIGNAL_KW = ["异常", "错误", "不良", "ng", "fail", "reject", "defect", "缺陷", "rework", "复测"];
  function isFaultClassColumn(name) {
    const low = String(name === null || name === undefined ? "" : name).toLowerCase();
    if (!low) return false;
    return FAULT_CLASS_KW.some(function (k) { return low.indexOf(k) >= 0; }) &&
           FAULT_SIGNAL_KW.some(function (k) { return low.indexOf(k) >= 0; });
  }

  function scoreColumns(data, header, sourceCol, resultCol, ngValues, bins, maxRows) {
    /**
     * 评估每个候选参数列"区分 NG/OK"的信息增益(0~1)。
     * 返回 { 列名: 分数 }, 排除规则命中的列得 -1。
     * - 数值列: 分箱后按组计算 IG
     * - 离散列: 高基数(唯一值过多)排除, 否则按类别计算 IG
     * - 时间/编号/设备等元数据列: 按列名启发式排除
     * maxRows: 大数据集评估采样上限(默认 3000, 保持分布采样)
     */
    bins = bins || 5;
    if (data.length > (maxRows || 3000)) {
      const step = Math.ceil(data.length / (maxRows || 3000));
      data = data.filter(function (_, i) { return i % step === 0; });
    }
    const ngSet = {};
    (ngValues || []).forEach(function (v) {
      ngSet[String(v).trim().toUpperCase()] = true;
    });
    const n = data.length;
    if (!n) return {};
    const isNg = data.map(function (r) {
      const key = String(r[resultCol] === null || r[resultCol] === undefined ? "" : r[resultCol]).trim().toUpperCase();
      return ngSet[key] ? 1 : 0;
    });
    const ngCount = isNg.reduce(function (a, b) { return a + b; }, 0);
    const baseP = ngCount / n;
    const baseEntropy = entropy(baseP);
    if (!(baseEntropy > 0)) {
      // 结果没有区分度（全 NG 或全 OK），无法用 IG，全部给 0
      const flat = {};
      header.forEach(function (c) { flat[c] = 0; });
      return flat;
    }

    // 元数据列名启发式排除 → 统一走 isMetaColumnName(与 Cpk 参数列同一套口径)
    // 故障分类列例外: 由 isFaultClassColumn 统一判定(与推荐默认勾选/决策树候选共用同一套口径)
    // 这类列是"问题到底出在哪"的直接证据, 不能被黑名单一刀切排除。
    const scores = {};
    header.forEach(function (col) {
      if (col === sourceCol || col === resultCol) { scores[col] = -1; return; }
      const isFaultClass = isFaultClassColumn(col);
      const hitExclude = isMetaColumnName(col);
      if (!isFaultClass && hitExclude) { scores[col] = -1; return; }

      const vals = data.map(function (r) {
        return r[col] === null || r[col] === undefined ? "" : r[col];
      });
      let labels;
      if (isNumericColumn(vals)) {
        // 与 prepareLayer 一致: 整数档位当离散, 连续值才分箱
        labels = isIntegerLowCardinality(vals, 30)
          ? collapseLowCardinality(vals, 30)
          : binNumeric(vals, bins);
      } else {
        const uniq = new Set(vals.map(String));
        // 离散列唯一值太多 → 每值一例, 无共性意义, 排除
        if (uniq.size > 40 || uniq.size > n * 0.3) { scores[col] = -1; return; }
        labels = collapseLowCardinality(vals, 30);
      }
      // 信息增益
      const groups = {};
      labels.forEach(function (lab, i) {
        const g = groups[lab] || (groups[lab] = { n: 0, ng: 0 });
        g.n++;
        if (isNg[i]) g.ng++;
      });
      let cond = 0;
      Object.keys(groups).forEach(function (k) {
        const g = groups[k];
        if (g.n > 0) cond += (g.n / n) * entropy(g.ng / g.n);
      });
      scores[col] = baseEntropy > 0 ? (baseEntropy - cond) / baseEntropy : 0;
    });
    return scores;
  }

  // ---------------------------------------------------------------------
  // 组合 FAIL 浓度分析: 找出「单看都不高、合在一起 FAIL 率飙升」的交互根因
  // ---------------------------------------------------------------------
  function comboNgAnalysis(opts) {
    /**
     * 对「候选列 X 的每个类别 × 基准列 Y 的每个标签」统计组合 FAIL 浓度。
     * 用于把被信息增益漏掉的"组合/交互根因"捞回来 —— 例如注水阀=1/2档本身
     * FAIL 率分别只有 4.7%/9.9%, 注水量低桶 100% FAIL, 但"注水阀=2档 × 注水量低桶"
     * 的组合会以 100% FAIL 浓度出现, 且与任一单列都有可观测差异。
     *
     * opts:
     *   data: object[]          行数据
     *   candCols: string[]      候选列(通常是未勾选的参数列)
     *   baseCols: string[]      基准列(通常是已勾选的参数列)
     *   resultCol: string       结果列
     *   ngValues: string[]      视为 NG 的值
     *   bins: number            数值分箱数(默认 5)
     *   maxCardinality: number  离散列最大类别数(默认 30)
     *   minN: number            组合最小样本数, 低于此不提示(默认 5)
     *   rateThr: number         基准列"危险标签"阈值: FAIL 率 >= max(rateThr, 基线×2) 才参与组合(默认 0.15)
     *   maxResults: number      返回组合数上限(默认 12)
     * 返回: [{x, y, baseCol, n, ng, rate, xRate, yRate}]
     *   x = 候选列类别, y = 基准列标签, xRate = 该 x 单独 FAIL 率, yRate = 该 y 单独 FAIL 率
     */
    const data = opts.data;
    const candCols = opts.candCols || [];
    const baseCols = opts.baseCols || [];
    const resultCol = opts.resultCol;
    const ngValues = (opts.ngValues || ["NG"]).map(function (v) { return String(v).trim().toUpperCase(); });
    const bins = opts.bins || 5;
    const maxCardinality = opts.maxCardinality || 30;
    const minN = opts.minN || 5;
    const rateThr = opts.rateThr || 0.15;
    if (!data.length || !candCols.length || !baseCols.length || !resultCol) return [];

    const n = data.length;
    const isNg = data.map(function (r) {
      const key = String(r[resultCol] === null || r[resultCol] === undefined ? "" : r[resultCol]).trim().toUpperCase();
      return ngValues.indexOf(key) >= 0 ? 1 : 0;
    });
    const baseline = isNg.reduce(function (a, b) { return a + b; }, 0) / n;
    const totalNg = Math.round(baseline * n);
    const dangerThr = Math.max(rateThr, baseline * 2);

    function prep(col) {
      const vals = data.map(function (r) { return r[col] === null || r[col] === undefined ? "" : r[col]; });
      return prepareLayer(vals, bins, maxCardinality);
    }
    function stat(list) {
      const map = new Map();
      list.forEach(function (lab, i) {
        const e = map.get(lab) || { n: 0, ng: 0 };
        e.n++;
        e.ng += isNg[i];
        map.set(lab, e);
      });
      return map;
    }

    const out = [];
    // A×B 与 B×A 是同一个组合: 用「无序对」去重, 否则 candCols===baseCols 时
    // 每条线索会成对出现(报告里实测重复占掉一半名额)
    const seenPair = Object.create(null);
    candCols.forEach(function (cc) {
      const cLabels = prep(cc);
      const cStat = stat(cLabels);
      baseCols.forEach(function (bc) {
        if (cc === bc) return;
        const bLabels = prep(bc);
        const bStat = stat(bLabels);
        // 基准列里 FAIL 浓度达标的"危险标签"
        const dangerY = [];
        bStat.forEach(function (e, y) {
          if (e.n >= minN && e.ng / e.n >= dangerThr) dangerY.push(y);
        });
        if (!dangerY.length) return;
        // 候选列类别 × 危险标签 组合计数
        const combo = new Map();
        cLabels.forEach(function (x, i) {
          const y = bLabels[i];
          if (dangerY.indexOf(y) < 0) return;
          const key = x + "\u0000" + y;
          const e = combo.get(key) || { n: 0, ng: 0 };
          e.n++;
          e.ng += isNg[i];
          combo.set(key, e);
        });
        combo.forEach(function (e, key) {
          if (e.n < minN || e.ng / e.n < dangerThr) return;
          const idx = key.indexOf("\u0000");
          const x = key.slice(0, idx), y = key.slice(idx + 1);
          // 同一组合正反两种表述只保留一条（按两侧 (列,值) 排序后作无序键）
          const sideA = cc + "\u0001" + x;
          const sideB = bc + "\u0001" + y;
          const pairKey = sideA < sideB ? sideA + "\u0002" + sideB : sideB + "\u0002" + sideA;
          if (seenPair[pairKey]) return;
          seenPair[pairKey] = true;
          const xs = cStat.get(x), ys = bStat.get(y);
          // 组合 vs 其余 的 Fisher 精确检验（2×2），避免小样本偶然被当交互根因。
          // 四格表: a=组合NG  b=组合非NG  c=其余NG  d=其余非NG
          // d 必须是「其余样本中的非 NG 数」= restN - restNg ——
          // 曾误传 restN（其余总数）, 会让 N 多算 restNg, p 系统性偏小、边界处误报「显著」。
          const restN = n - e.n, restNg = totalNg - e.ng;
          const p = fisherTwoTailed(e.ng, e.n - e.ng, restNg, restN - restNg);
          out.push({
            col: cc, x: x, y: y, baseCol: bc,
            n: e.n, ng: e.ng, rate: e.ng / e.n,
            xRate: xs ? xs.ng / xs.n : 0,
            yRate: ys ? ys.ng / ys.n : 0,
            // 空值参与的组合属于「数据缺失模式」, 不是工艺交互 —— 交给界面/报告分开呈现
            missing: x === "(空值)" || y === "(空值)",
            p: p, sig: p < 0.05,
          });
        });
      });
    });
    out.sort(function (a, b) { return b.rate - a.rate; });
    return out.slice(0, opts.maxResults || 12);
  }

  // ---------------------------------------------------------------------
  // 数据质量报告: 空值率 / 唯一值 / 类型 / NG 率
  // ---------------------------------------------------------------------
  function dataQualityReport(data, header, resultCol, ngValues) {
    /** 返回 { n, ngRate, cols: [{name, type, missingRate, uniq, sample}] } type: num|int|text|time */
    const n = data.length;
    const ngSet = {};
    (ngValues || ["NG"]).forEach(function (v) { ngSet[String(v).trim().toUpperCase()] = true; });
    let ngCount = 0;
    const cols = header.map(function (col) {
      const vals = data.map(function (r) { return r[col] === null || r[col] === undefined ? "" : r[col]; });
      let missing = 0;
      const uniq = new Set();
      vals.forEach(function (v) {
        const s = String(v).trim();
        // 缺失标记大小写不敏感: NaN/NAN/Null/NULL/none/NA 都算缺失
        if (s === "" || /^(nan|null|undefined|none|na)$/i.test(s)) missing++;
        else uniq.add(s);
      });
      let type = "text";
      const low = String(col).toLowerCase();
      if (isTimeColumnName(low)) type = "time";
      else if (isNumericColumn(vals)) type = isIntegerLowCardinality(vals, 30) ? "int" : "num";
      return { name: col, type: type, missingRate: n ? missing / n : 0, uniq: uniq.size, sample: vals.length ? String(vals[0]).slice(0, 14) : "" };
    });
    if (resultCol) {
      data.forEach(function (r) {
        const key = String(r[resultCol] === null || r[resultCol] === undefined ? "" : r[resultCol]).trim().toUpperCase();
        if (ngSet[key]) ngCount++;
      });
    }
    return { n: n, ngRate: n ? ngCount / n : 0, cols: cols };
  }

  // ---------------------------------------------------------------------
  // 时段 / 班次效应: 时间列 → 时段分布, 判断 NG 是否集中在某时段
  // ---------------------------------------------------------------------
  function timeBandStats(data, timeCol, resultCol, ngValues) {
    /** 返回 { usable, bands: [{band, hours, n, ng, rate}], peakBand } */
    function bandOf(s) {
      const m = String(s).match(/(\d{1,2})[:：](\d{2})/);
      if (!m) return null;
      const h = parseInt(m[1], 10);
      if (h >= 8 && h < 12) return { band: "上午(8-12)", hours: "8-11" };
      if (h >= 12 && h < 18) return { band: "下午(12-18)", hours: "12-17" };
      if (h >= 18 && h < 22) return { band: "晚班(18-22)", hours: "18-21" };
      return { band: "夜班(22-8)", hours: "22-7" };
    }
    const ngSet = {};
    (ngValues || ["NG"]).forEach(function (v) { ngSet[String(v).trim().toUpperCase()] = true; });
    const agg = new Map();
    let parsed = 0, totalNg = 0;
    data.forEach(function (r) {
      const b = bandOf(r[timeCol]);
      if (!b) return;
      parsed++;
      const e = agg.get(b.band) || { n: 0, ng: 0, hours: b.hours };
      e.n++;
      const k = String(r[resultCol] === null || r[resultCol] === undefined ? "" : r[resultCol]).trim().toUpperCase();
      if (ngSet[k]) { e.ng++; totalNg++; }
      agg.set(b.band, e);
    });
    if (parsed < 20) return { usable: false };
    const bands = [];
    ["上午(8-12)", "下午(12-18)", "晚班(18-22)", "夜班(22-8)"].forEach(function (k) {
      if (agg.has(k)) {
        const e = agg.get(k);
        // 该时段 vs 其余时段的 Fisher 精确检验，避免把正常波动当班次效应。
        // 四格表: a=该时段NG  b=该时段非NG  c=其余时段NG  d=其余时段非NG
        // d 必须是「其余时段中的非 NG 数」= (parsed-totalNg)-(e.n-e.ng) ——
        // 曾误传 parsed-e.n（其余行总数）, 会让 N 多算「其余 NG 数」, p 偏小、
        // 恰好在 0.05 附近时把「不显著」误报成「显著」（实测翻转例 0.0528→0.0494）。
        const bp = fisherTwoTailed(e.ng, e.n - e.ng, totalNg - e.ng, (parsed - totalNg) - (e.n - e.ng));
        bands.push({ band: k, hours: e.hours, n: e.n, ng: e.ng, rate: e.n ? e.ng / e.n : 0, p: bp, sig: bp < 0.05 });
      }
    });
    bands.sort(function (a, b) { return b.rate - a.rate; });
    return {
      usable: true, bands: bands, peakBand: bands.length ? bands[0] : null,
      // 没有任何时段达到显著 → 结论应直接写「不支持班次效应」，而不是把判断推给用户
      anySig: bands.some(function (b) { return b.sig; }),
    };
  }

  // ---------------------------------------------------------------------
  // 贪心决策树规则挖掘: 输出「什么条件下最可能 NG」的可读规则
  // ---------------------------------------------------------------------
  function buildDecisionRules(data, header, paramCols, resultCol, ngValues, opts) {
    /**
     * 简化 CART: 每层在候选列里选信息增益最大的二分裂
     * (数值列取最佳阈值, 离散列按「FAIL 浓度最高的类别组 vs 其余」),
     * 递归至深度上限 / 纯度达标。返回 [{conds:[{col,text,sign}], n, ng, rate}]
     * opts: { maxDepth=3, minLeaf=5, pureThr=0.8, maxRules=8 }
     */
    opts = opts || {};
    const maxDepth = opts.maxDepth || 3;
    const minLeaf = opts.minLeaf || 5;
    const pureThr = opts.pureThr || 0.8;
    const ngSet = {};
    (ngValues || ["NG"]).forEach(function (v) { ngSet[String(v).trim().toUpperCase()] = true; });
    const rules = [];
    if (!paramCols.length) return rules;

    function ngOf(r) {
      const k = String(r[resultCol] === null || r[resultCol] === undefined ? "" : r[resultCol]).trim().toUpperCase();
      return ngSet[k] ? 1 : 0;
    }
    // 生成条件对象: {col, text(展示), fn(判定)}
    function makeCond(col, text, fn) { return { col: col, text: text, fn: fn }; }

    function bestSplit(col, idxs) {
      const vals = idxs.map(function (i) { return data[i][col] === null || data[i][col] === undefined ? "" : data[i][col]; });
      const n = idxs.length;
      let ngTotal = 0;
      idxs.forEach(function (i) { ngTotal += ngOf(data[i]); });
      const p0 = ngTotal / n;
      const ent0 = entropy(p0);
      if (ent0 <= 0) return null;
      let best = null;
      function evalSplit(cond) {
        const left = [], right = [];
        vals.forEach(function (v, k) { if (cond.fn(v)) left.push(idxs[k]); else right.push(idxs[k]); });
        if (left.length < minLeaf || right.length < minLeaf) return;
        let ngl = 0;
        left.forEach(function (i) { ngl += ngOf(data[i]); });
        const pl = ngl / left.length, pr = (ngTotal - ngl) / right.length;
        const condE = (left.length / n) * entropy(pl) + (right.length / n) * entropy(pr);
        const gain = ent0 - condE;
        if (!best || gain > best.gain) best = { gain: gain, cond: cond, left: left, right: right };
      }
      if (isNumericColumn(vals)) {
        const nums = idxs.map(function (i, k) { return { v: toNumber(vals[k]), i: i }; }).filter(function (p) { return !isNaN(p.v); });
        nums.sort(function (a, b) { return a.v - b.v; });
        const uniq = [];
        nums.forEach(function (p) { if (!uniq.length || uniq[uniq.length - 1].v !== p.v) uniq.push(p); });
        for (let t = 0; t < uniq.length - 1; t++) {
          const th = (uniq[t].v + uniq[t + 1].v) / 2;
          const txt = col + "<=" + String(Math.round(th * 1e5) / 1e5);
          evalSplit(makeCond(col, txt, function (v) { const nv = toNumber(v); return !isNaN(nv) && nv <= th; }));
        }
      } else {
        const cat = {};
        vals.forEach(function (v, k) { const key = v === "" ? "(空值)" : String(v); (cat[key] = cat[key] || []).push(k); });
        const catRates = Object.keys(cat).map(function (k) {
          let ng = 0;
          cat[k].forEach(function (ci) { ng += ngOf(data[idxs[ci]]); });
          return { key: k, n: cat[k].length, ng: ng, rate: ng / cat[k].length };
        }).sort(function (a, b) { return b.rate - a.rate; });
        const top = catRates[0];
        if (top && top.n >= minLeaf && n - top.n >= minLeaf) {
          const hotKeys = {};
          catRates.forEach(function (c) { if (c.rate >= top.rate - 1e-9) hotKeys[c.key] = true; });
          const txt = col + "∈{" + Object.keys(hotKeys).join(",") + "}";
          evalSplit(makeCond(col, txt, function (v) { return hotKeys[v === "" ? "(空值)" : String(v)] ? true : false; }));
        }
      }
      return best;
    }

    function grow(idxs, conds, depth) {
      const n = idxs.length;
      let ngTotal = 0;
      idxs.forEach(function (i) { ngTotal += ngOf(data[i]); });
      const rate = ngTotal / n;
      // 停止: 样本太少 / 深度上限 / NG 浓度已达高纯阈值
      if (n < minLeaf || depth >= maxDepth || rate >= pureThr) {
        if (rate > 0.5 && ngTotal >= minLeaf) rules.push({ conds: conds.slice(), n: n, ng: ngTotal, rate: rate });
        return;
      }
      let bestCol = null, bestGain = 0;
      paramCols.forEach(function (col) {
        const s = bestSplit(col, idxs);
        if (s && s.gain > bestGain) { bestGain = s.gain; bestCol = s; }
      });
      if (!bestCol || bestGain <= 0) {
        if (rate > 0.5 && ngTotal >= minLeaf) rules.push({ conds: conds.slice(), n: n, ng: ngTotal, rate: rate });
        return;
      }
      let lNg = 0;
      bestCol.left.forEach(function (i) { lNg += ngOf(data[i]); });
      const rNg = ngTotal - lNg;
      const lRate = bestCol.left.length ? lNg / bestCol.left.length : 0;
      const rRate = bestCol.right.length ? rNg / bestCol.right.length : 0;
      const condL = conds.concat({ col: bestCol.cond.col, text: bestCol.cond.text, sign: true });
      const condR = conds.concat({ col: bestCol.cond.col, text: bestCol.cond.text, sign: false });
      if (lRate >= rRate) { grow(bestCol.left, condL, depth + 1); grow(bestCol.right, condR, depth + 1); }
      else { grow(bestCol.right, condR, depth + 1); grow(bestCol.left, condL, depth + 1); }
    }

    grow(data.map(function (_, i) { return i; }), [], 0);
    rules.sort(function (a, b) { return b.rate - a.rate; });
    return rules.slice(0, opts.maxRules || 8);
  }

  // ---------------------------------------------------------------------
  // 参数两两相关(数值化标签的 Pearson): 提示"同源下游参数"
  // ---------------------------------------------------------------------
  function pairCorrelation(data, cols, bins, maxCardinality) {
    /**
     * 返回 [{a, b, r, p}] 强相关对(|r|>=0.5), 按 |r| 降序。
     * 仅对「数值列」计算 Pearson：名义/分类型列无顺序意义，任意整数编码会
     * 隐含错误的顺序假设，相关系数不可靠，故直接从相关分析里剔除。
     * p 用 Fisher z 变换 + 正态近似（检验 ρ=0），n 较小时仍可作显著性提示。
     */
    bins = bins || 5;
    maxCardinality = maxCardinality || 30;
    const isNum = {};
    const enc = {};
    cols.forEach(function (col) {
      const vals = data.map(function (r) { return r[col] === null || r[col] === undefined ? "" : r[col]; });
      if (isNumericColumn(vals)) {
        isNum[col] = true;
        enc[col] = vals.map(toNumber);
      } else {
        // 类别列: 标记为不参与相关计算
        isNum[col] = false;
        enc[col] = null;
      }
    });
    const out = [];
    for (let i = 0; i < cols.length; i++) {
      if (!isNum[cols[i]]) continue;
      for (let j = i + 1; j < cols.length; j++) {
        if (!isNum[cols[j]]) continue;
        const a = enc[cols[i]], b = enc[cols[j]];
        const n = Math.min(a.length, b.length);
        let cnt = 0, ma = 0, mb = 0;
        for (let k = 0; k < n; k++) {
          if (isNaN(a[k]) || isNaN(b[k])) continue;
          ma += a[k]; mb += b[k]; cnt++;
        }
        if (cnt < 5) continue;
        ma /= cnt; mb /= cnt;
        let sxy = 0, sxx = 0, syy = 0;
        for (let k = 0; k < n; k++) {
          if (isNaN(a[k]) || isNaN(b[k])) continue;
          const da = a[k] - ma, db = b[k] - mb;
          sxy += da * db; sxx += da * da; syy += db * db;
        }
        if (sxx === 0 || syy === 0) continue;
        const r = sxy / Math.sqrt(sxx * syy);
        if (Math.abs(r) >= 0.5) {
          // Fisher z 变换近似 p 值(检验 ρ=0)
          let p = NaN;
          if (cnt >= 4) {
            const z = 0.5 * Math.log((1 + r) / (1 - r)) * Math.sqrt(cnt - 3);
            p = normalTwoTail(z);
          }
          out.push({ a: cols[i], b: cols[j], r: Math.round(r * 100) / 100, p: p });
        }
      }
    }
    out.sort(function (x, y) { return Math.abs(y.r) - Math.abs(x.r); });
    return out.slice(0, 8);
  }

  // ---------------------------------------------------------------------
  // 导出（浏览器 window 或 Node module）
  // ---------------------------------------------------------------------
  const api = {
    parseDelimited: parseDelimited,
    detectDelimiter: detectDelimiter,
    detectDelimiterLines: detectDelimiterLines,
    pickHeaderRow: pickHeaderRow,
    isNumericColumn: isNumericColumn,
    binNumeric: binNumeric,
    collapseLowCardinality: collapseLowCardinality,
    prepareLayer: prepareLayer,
    buildSankey: buildSankey,
    scoreColumns: scoreColumns,
    comboNgAnalysis: comboNgAnalysis,
    dataQualityReport: dataQualityReport,
    timeBandStats: timeBandStats,
    buildDecisionRules: buildDecisionRules,
    pairCorrelation: pairCorrelation,
    entropy: entropy,
    ngRatioToColorAxis: ngRatioToColorAxis,
    mixColor: mixColor,
    colorForNodeBinary: colorForNodeBinary,
    colorForLinkBinary: colorForLinkBinary,
    shortenLabel: shortenLabel,
    meanStd: meanStd,
    calcCpK: calcCpK,
    verdictForCpk: verdictForCpk,
    wilsonInterval: wilsonInterval,
    fisherTwoTailed: fisherTwoTailed,
    pText: pText,
    ciText: ciText,
    sigText: sigText,
    unclassifiedResultValues: unclassifiedResultValues,
    isMetaColumnName: isMetaColumnName,
    isFaultClassColumn: isFaultClassColumn,
    isTimeColumnName: isTimeColumnName,
    toNumber: toNumber,
  };

  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
  if (typeof global !== "undefined" && !global.SankeyCore) {
    global.SankeyCore = api;
  }
  // 双保险: 某些环境 window/global 分离, 显式挂到 window 保证浏览器内全局可访问
  if (typeof window !== "undefined" && !window.SankeyCore) {
    window.SankeyCore = api;
  }
})(typeof window !== "undefined" ? window : this);
