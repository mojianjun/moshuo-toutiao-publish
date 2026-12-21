// track.mjs —— 常青稿轨道脚本的共用部分：常量、纯函数（解析 / 渲染 / 日期 / 命令行参数）与文件读写。
// 只用 Node 内置模块；不联网；除 init.mjs 读技能自己的模板外，只读写轨道目录内的路径。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// ---------- 常量 ----------

/** 台账表的 14 列，数组顺序即列序。 */
export const LEDGER_COLUMNS = Object.freeze([
  '日期', '线', '选题', '小主题组', '骨架', '开头', '钩子',
  '标题', '文件', '机检', '盲测', '草稿 pgc_id', '状态', '备注',
]);

/** 状态列允许的取值。 */
export const STATUSES = Object.freeze(['写作中', '已过闸待入箱', '已入草稿', '已发布', '放弃']);

/** 「放弃」状态：不占选题名额，不计入连续天数。 */
export const ABANDONED = '放弃';

/** 热点稿车道的线代码。 */
export const HOT_LINE = 'H';
/** 热点稿取题时还没定主角，骨架 / 开头 / 钩子 / 标题 / 文件先写这个占位。 */
export const PENDING = '待定';
/** 热点稿台账行「选题」列的占位：待定-<类别>。 */
export const HOT_TOPIC_PREFIX = '待定-';
/** 热点稿台账行「备注」列的固定提醒。 */
export const HOT_ROW_NOTE = '热点稿：先联网取证、写事实卡，再定主角';

/** 结构池编号（见 rules.md 第 7 节）。 */
export const SKELETONS = Object.freeze(['J1', 'J2', 'J3', 'J4', 'J5', 'J6']);
export const OPENINGS = Object.freeze(['K1', 'K2', 'K3', 'K4', 'K5', 'K6']);
export const HOOKS = Object.freeze(['G1', 'G2', 'G3', 'G4', 'G5', 'G6']);

/** 结构池编号对应的中文名称，供人读输出使用。 */
export const SKELETON_NAMES = Object.freeze({
  J1: '提问拆解体', J2: '现象归因体', J3: '清单操作体',
  J4: '对比算账体', J5: '踩坑复盘体', J6: '概念翻译体',
});
export const OPENING_NAMES = Object.freeze({
  K1: '读者提问', K2: '反常识断言', K3: '场景代入',
  K4: '结论先行', K5: '假设算例', K6: '误区纠正',
});
export const HOOK_NAMES = Object.freeze({
  G1: '利益承诺', G2: '提问', G3: '反常识',
  G4: '身份点名', G5: '场景共鸣', G6: '算账',
});

/** 默认轨道参数，与 templates/config.example.json 相同；hot 段是热点稿车道，模板里没写时也按这里的默认值。 */
export const DEFAULT_CONFIG = Object.freeze({
  perLine: Object.freeze({ A: 1, B: 1 }),
  reuse: Object.freeze({ topicDays: 90, groupDays: 7, streakDays: 2 }),
  hot: Object.freeze({
    /** 每天几篇热点稿 */
    perDay: 2,
    /** 类别清单，顺序即轮换顺序 */
    categories: Object.freeze([
      'AI 大模型热点',
      'AI 编程工具',
      '开源仓库',
      '效率软件',
      '本地模型',
      'AI 视频图片',
    ]),
    /** 同一类别几天内不重复写 */
    categoryRepeatDays: 3,
    /** 事实卡里至少一条要落在这个天数内（写稿用，取题不读） */
    freshDays: 7,
    /** 事实卡最少条数（写稿用，取题不读） */
    minFacts: 3,
  }),
  titleMin: 2,
  titleMax: 30,
  bodyMin: 1200,
  bodyMax: 2200,
});

// ---------- 日期 ----------

const DAY_MS = 86400000;
const pad2 = (n) => String(n).padStart(2, '0');

/**
 * 解析 YYYY-MM-DD，并校验是真实存在的日历日期。
 * @returns {{ year: number, month: number, day: number, index: number } | null}
 *   index 是距 1970-01-01 的天数（按 UTC 计，不受时区影响）；格式不对或日期不存在时返回 null。
 */
export function parseDate(value) {
  if (typeof value !== 'string') return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const ts = Date.UTC(year, month - 1, day);
  const d = new Date(ts);
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) return null;
  return { year, month, day, index: Math.round(ts / DAY_MS) };
}

/** 日期距 1970-01-01 的天数；日期不合法时返回 NaN。 */
export function dayIndex(value) {
  const p = parseDate(value);
  return p ? p.index : NaN;
}

/** 日期加减 n 天，返回 YYYY-MM-DD；日期不合法时返回 null。 */
export function addDays(value, n) {
  const p = parseDate(value);
  if (!p) return null;
  const d = new Date(Date.UTC(p.year, p.month - 1, p.day) + n * DAY_MS);
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
}

/** 本机本地时区的今天，YYYY-MM-DD。 */
export function todayLocal() {
  const d = new Date();
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

// ---------- 文本 ----------

/** 去掉 BOM，统一换行为 \n。 */
export function normalizeText(text) {
  return String(text ?? '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
}

/** 判断文本原本用的换行符（\r\n 或 \n）。 */
export function detectEol(text) {
  return String(text ?? '').includes('\r\n') ? '\r\n' : '\n';
}

/**
 * 拆一行 Markdown 表格为单元格数组：两侧竖线可有可没有，单元格两侧空白去掉，`\|` 还原为 `|`。
 */
export function splitTableRow(line) {
  let s = String(line ?? '').trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
  return s.split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|'));
}

/** 是否是表头下的分隔行，如 `|---|---|` 或 `|:---:|---:|`。 */
export function isSeparatorRow(cells) {
  return cells.length > 0 && cells.every((c) => /^:?-{3,}:?$/.test(c));
}

// ---------- 选题库 ----------

const RE_LINE = /^##\s*([A-Z])\s*线\s*[·•]\s*(.+)$/;
const RE_HEADING2 = /^##\s+/;
const RE_GROUP = /^####\s+(.+)$/;
const RE_TOPIC = /^###\s+([A-Z]\d+)\s+(.*)$/;
const RE_FIELD = /^-\s*([^：:]+)[：:]\s*(.*)$/;

/** 参考标题一栏：优先取「…」里的内容；没有「」时按分号拆。 */
function parseReferenceTitles(value) {
  const quoted = value.match(/「[^」]*」/g);
  if (quoted) return quoted.map((s) => s.slice(1, -1));
  return value.split(/[；;]/).map((s) => s.trim()).filter(Boolean);
}

/**
 * 解析选题库文本。结构固定：
 *   ## A 线 · 名称            一条线
 *   #### 第 N 组 · 名称        小主题组
 *   ### A01 主题名             一条选题，下面的 `- 字段：值` 各占一行
 * 解析不了的行直接忽略，不抛错。
 *
 * @returns {{ lines: Record<string, { code: string, name: string, groups: Array<{ name: string, topics: object[] }> }>, byId: Record<string, object> }}
 */
export function parseTopics(text) {
  /** @type {Record<string, { code: string, name: string, groups: Array<{ name: string, topics: object[] }> }>} */
  const lines = {};
  /** @type {Record<string, object>} */
  const byId = {};
  let lineCode = null;
  let group = null;
  let topic = null;

  for (const raw of normalizeText(text).split('\n')) {
    const s = raw.trim();
    if (!s) continue;

    let m = RE_LINE.exec(s);
    if (m) {
      lineCode = m[1];
      if (!lines[lineCode]) lines[lineCode] = { code: lineCode, name: m[2].trim(), groups: [] };
      group = null;
      topic = null;
      continue;
    }
    if (RE_HEADING2.test(s)) {
      // 其它二级标题：不在任何线下面，后面的内容不再算选题
      lineCode = null;
      group = null;
      topic = null;
      continue;
    }

    m = RE_GROUP.exec(s);
    if (m) {
      topic = null;
      if (!lineCode) continue;
      group = { name: m[1].trim(), topics: [] };
      lines[lineCode].groups.push(group);
      continue;
    }

    m = RE_TOPIC.exec(s);
    if (m) {
      if (!lineCode) continue;
      if (!group) {
        // 选题出现在任何小主题组之前：归入一个无名组
        group = { name: '', topics: [] };
        lines[lineCode].groups.push(group);
      }
      topic = {
        id: m[1],
        name: m[2].trim(),
        line: lineCode,
        group: group.name,
        readers: '',
        value: '',
        angles: '',
        forbid: '',
        skeletons: [],
        referenceTitles: [],
      };
      group.topics.push(topic);
      if (!byId[topic.id]) byId[topic.id] = topic;
      continue;
    }
    if (/^###\s/.test(s)) {
      // 其它三级标题：不是合法选题，后面的字段行不能串到上一题
      topic = null;
      continue;
    }

    m = RE_FIELD.exec(s);
    if (m && topic) {
      const key = m[1].trim();
      const value = m[2].trim();
      switch (key) {
        case '读者':
          topic.readers = value;
          break;
        case '一句话价值':
          topic.value = value;
          break;
        case '可写角度':
          topic.angles = value;
          break;
        case '禁写':
          topic.forbid = value;
          break;
        case '建议骨架':
          topic.skeletons = value.split(/[、,，;；\s]+/).filter((t) => /^[A-Z]\d+$/.test(t));
          break;
        case '参考标题':
          topic.referenceTitles = parseReferenceTitles(value);
          break;
        default:
          break; // 不认识的字段忽略
      }
    }
    // 其它行（说明文字、解析不了的）忽略
  }

  return { lines, byId };
}

/** 按编号排序用的比较函数：先比字母，再比数字（A02 排在 A10 前面）。 */
export function compareTopicIds(a, b) {
  const pa = /^([A-Z]+)(\d+)$/.exec(a);
  const pb = /^([A-Z]+)(\d+)$/.exec(b);
  if (pa && pb) {
    if (pa[1] !== pb[1]) return pa[1] < pb[1] ? -1 : 1;
    return Number(pa[2]) - Number(pb[2]);
  }
  return a < b ? -1 : a > b ? 1 : 0;
}

// ---------- 台账 ----------

/** 找到台账表：返回表头行与表格最后一行的下标（按 \n 切分后的数组下标）；找不到返回 null。 */
export function findLedgerTable(text) {
  const lines = normalizeText(text).split('\n');
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].trim().startsWith('|')) continue;
    const cells = splitTableRow(lines[i]);
    if (cells.length === LEDGER_COLUMNS.length && cells.every((c, k) => c === LEDGER_COLUMNS[k])) {
      let last = i;
      for (let j = i + 1; j < lines.length; j++) {
        const t = lines[j].trim();
        if (!t) continue; // 表格中间的空行：容忍
        if (!t.startsWith('|')) break; // 其它内容：表格到此为止
        last = j;
      }
      return { headerIndex: i, lastIndex: last };
    }
  }
  return null;
}

/**
 * 解析台账 Markdown 表。
 * @returns {{ rows: Array<Record<string, string>>, warnings: string[] }}
 *   行对象的键是 14 个列名，另带 lineNo（在文本里的行号，从 1 起）；列数不对的行跳过并写进 warnings。
 */
export function parseLedger(text) {
  /** @type {Array<Record<string, string>>} */
  const rows = [];
  /** @type {string[]} */
  const warnings = [];
  const normalized = normalizeText(text);
  const table = findLedgerTable(normalized);
  if (!table) {
    warnings.push('没有找到 14 列的台账表头，按空台账处理');
    return { rows, warnings };
  }
  const lines = normalized.split('\n');
  for (let i = table.headerIndex + 1; i <= table.lastIndex; i++) {
    const cells = splitTableRow(lines[i]);
    if (isSeparatorRow(cells)) continue;
    if (cells.length !== LEDGER_COLUMNS.length) {
      warnings.push(`第 ${i + 1} 行有 ${cells.length} 列，应为 ${LEDGER_COLUMNS.length} 列，已跳过`);
      continue;
    }
    /** @type {Record<string, any>} */
    const row = { lineNo: i + 1 };
    LEDGER_COLUMNS.forEach((col, k) => {
      row[col] = cells[k];
    });
    rows.push(row);
  }
  return { rows, warnings };
}

/**
 * 把行对象渲染成 `| a | b | … |` 一行（14 列）。单元格两侧空白去掉；单元格里的竖线换成全角「｜」以免撑破表格。
 */
export function renderLedgerRow(row) {
  const cells = LEDGER_COLUMNS.map((col) => String(row?.[col] ?? '').trim().replace(/(?<!\\)\|/g, '｜'));
  return `| ${cells.join(' | ')} |`;
}

// ---------- 轨道参数 ----------

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * 把使用者的 config.json 内容与默认值合并，并校验类型；不合法时抛带中文说明的 Error。
 * 字段缺失用默认值；perLine 里可以写默认值没有的线。
 */
export function resolveConfig(raw) {
  const src = isPlainObject(raw) ? raw : {};
  const fail = (msg) => {
    throw new Error(`config.json 不合法：${msg}`);
  };

  // perLine 整体缺失才用默认值；写了就按写的算（没写的线不取）
  let perLine = { ...DEFAULT_CONFIG.perLine };
  if (src.perLine !== undefined && src.perLine !== null) {
    if (!isPlainObject(src.perLine)) fail('perLine 必须是对象，例如 { "A": 1, "B": 1 }');
    perLine = { ...src.perLine };
    for (const [k, v] of Object.entries(perLine)) {
      if (!/^[A-Z]$/.test(k)) fail(`perLine 的键「${k}」必须是单个大写字母（线代码）`);
      if (!Number.isInteger(v) || v < 0) fail(`perLine.${k} 必须是非负整数，现在是 ${JSON.stringify(v)}`);
    }
  }

  const reuse = { ...DEFAULT_CONFIG.reuse };
  if (src.reuse !== undefined) {
    if (!isPlainObject(src.reuse)) fail('reuse 必须是对象，例如 { "topicDays": 90, "groupDays": 7, "streakDays": 2 }');
    for (const [k, v] of Object.entries(src.reuse)) {
      if (!(k in DEFAULT_CONFIG.reuse)) fail(`reuse 里有不认识的字段「${k}」`);
      if (!Number.isInteger(v) || v < 1) fail(`reuse.${k} 必须是正整数，现在是 ${JSON.stringify(v)}`);
      reuse[k] = v;
    }
  }

  // hot：热点稿车道。逐项补默认值；categories 写了就整体替换（顺序即轮换顺序）
  const hot = {};
  for (const [k, v] of Object.entries(DEFAULT_CONFIG.hot)) {
    hot[k] = Array.isArray(v) ? [...v] : v;
  }
  if (src.hot !== undefined && src.hot !== null) {
    if (!isPlainObject(src.hot)) {
      fail('hot 必须是对象，例如 { "perDay": 2, "categories": ["类别一", "类别二"], "categoryRepeatDays": 3 }');
    }
    for (const [k, v] of Object.entries(src.hot)) {
      if (!(k in DEFAULT_CONFIG.hot)) fail(`hot 里有不认识的字段「${k}」`);
      if (k === 'categories') {
        const bad = !Array.isArray(v) || v.length === 0 || v.some((c) => typeof c !== 'string' || !c.trim());
        if (bad) fail('hot.categories 必须是非空的字符串数组');
        const names = v.map((c) => c.trim());
        if (new Set(names).size !== names.length) fail('hot.categories 里有重复的类别名');
        hot.categories = names;
      } else if (!Number.isInteger(v) || v < (k === 'perDay' ? 0 : 1)) {
        fail(`hot.${k} 必须是${k === 'perDay' ? '非负' : '正'}整数，现在是 ${JSON.stringify(v)}`);
      } else {
        hot[k] = v;
      }
    }
  }

  const scalars = {};
  for (const k of ['titleMin', 'titleMax', 'bodyMin', 'bodyMax']) {
    const v = src[k];
    if (v === undefined || v === null) {
      scalars[k] = DEFAULT_CONFIG[k];
      continue;
    }
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) fail(`${k} 必须是非负数字，现在是 ${JSON.stringify(v)}`);
    scalars[k] = v;
  }

  return { perLine, reuse, hot, ...scalars };
}

/**
 * 读 root/config.json。文件不存在或字段缺失时用默认值（与 templates/config.example.json 相同）。
 * 文件存在但不是合法 JSON、或字段类型不对时抛错。
 */
export function loadConfig(root) {
  const file = path.join(root, 'config.json');
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e && e.code === 'ENOENT') return resolveConfig({});
    throw new Error(`读取 config.json 失败：${file}（${e.message}）`);
  }
  let data;
  try {
    data = JSON.parse(normalizeText(raw));
  } catch (e) {
    throw new Error(`config.json 不是合法 JSON：${file}（${e.message}）`);
  }
  return resolveConfig(data);
}

// ---------- 文件读写 ----------

/**
 * 读 UTF-8 文本文件。返回 { raw, text, eol }：text 已去 BOM、统一为 \n；eol 是原文件的换行符。
 * 文件读不了时抛带中文说明的 Error。
 */
export function readTextFile(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (e) {
    const reason = e && e.code === 'ENOENT' ? '文件不存在' : e.message;
    const err = new Error(`读取文件失败：${file}（${reason}）`);
    if (e && e.code) err.code = e.code;
    throw err;
  }
  return { raw, text: normalizeText(raw), eol: detectEol(raw) };
}

/** 读 UTF-8 文本文件；文件不存在时返回 null，其它读错照常抛错。 */
export function readTextIfExists(file) {
  try {
    return readTextFile(file).text;
  } catch (e) {
    if (e && e.code === 'ENOENT') return null;
    throw e;
  }
}

/** 写 UTF-8 文本文件；eol 为 '\r\n' 时把换行转成 CRLF。写不了时抛带中文说明的 Error。 */
export function writeTextFile(file, text, eol = '\n') {
  const out = eol === '\r\n' ? String(text).replace(/\r?\n/g, '\r\n') : String(text);
  try {
    fs.writeFileSync(file, out, 'utf8');
  } catch (e) {
    throw new Error(`写入文件失败：${file}（${e.message}）`);
  }
}

/**
 * 从 startPath（文件或目录）向上找第一个含 persona.md 的目录，返回绝对路径；找不到返回 null。
 */
export function findRoot(startPath) {
  let current = path.resolve(String(startPath));
  try {
    if (fs.statSync(current).isFile()) current = path.dirname(current);
  } catch {
    // 路径不存在：就当它是目录，从它开始向上找
  }
  for (;;) {
    if (fs.existsSync(path.join(current, 'persona.md'))) return current;
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

// ---------- 命令行参数 ----------

/**
 * 解析命令行参数：支持 `--key value`、`--key=value`、短选项 `-k value`，以及 booleanKeys 里的开关（如 `--json`）。
 * 同一个 key 出现多次时值收成数组。`--` 之后的内容都算位置参数。
 *
 * @returns {Record<string, any>} 位置参数在 `_` 数组里，其余键是选项名（不带横线）。
 */
export function parseCliArgs(argv, { booleanKeys = [] } = {}) {
  /** @type {Record<string, any>} */
  const out = { _: [] };
  const push = (key, value) => {
    if (!(key in out)) out[key] = value;
    else if (Array.isArray(out[key])) out[key].push(value);
    else out[key] = [out[key], value];
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') {
      out._.push(...argv.slice(i + 1));
      break;
    }
    const m = typeof a === 'string' ? /^(-+)([A-Za-z][\w-]*)(?:=([\s\S]*))?$/.exec(a) : null;
    if (m) {
      const key = m[2];
      if (m[3] !== undefined) {
        push(key, m[3]);
        continue;
      }
      const next = argv[i + 1];
      if (booleanKeys.includes(key) || next === undefined || (typeof next === 'string' && /^-[A-Za-z]/.test(next))) {
        push(key, true);
      } else {
        push(key, next);
        i++;
      }
      continue;
    }
    out._.push(a);
  }
  return out;
}

/** 把 parseCliArgs 的值统一成数组（开关给 true 时返回空数组）。 */
export function toArray(value) {
  if (value === undefined || value === null || value === true || value === false) return [];
  return Array.isArray(value) ? value : [value];
}

/** 本文件是否被 node 直接执行（而不是被 import）。 */
export function isMain(importMetaUrl) {
  const entry = process.argv[1];
  if (!entry) return false;
  const a = path.resolve(entry);
  const b = fileURLToPath(importMetaUrl);
  return a === b || (process.platform === 'win32' && a.toLowerCase() === b.toLowerCase());
}
