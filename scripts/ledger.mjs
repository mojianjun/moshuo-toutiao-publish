// ledger.mjs —— 选题台账：append 占位、update 改状态与列、list 看最近几天。
//
// 用法：
//   node ledger.mjs append --root <目录> --row "<一行>"
//   node ledger.mjs update --root <目录> --date <日期> --line <线> --file <文件列的值或选题编号> --status <状态> [--set 列名=值 …]
//   node ledger.mjs list   --root <目录> [--days N]
// 退出码：0 正常；1 数据不合规、重复占位、定位不到行；2 用法或文件错误。

import path from 'node:path';
import {
  ABANDONED,
  HOT_LINE,
  LEDGER_COLUMNS,
  PENDING,
  STATUSES,
  dayIndex,
  findRoot,
  findLedgerTable,
  isMain,
  normalizeText,
  parseCliArgs,
  parseDate,
  parseLedger,
  readTextFile,
  renderLedgerRow,
  splitTableRow,
  toArray,
  todayLocal,
  writeTextFile,
} from './track.mjs';

const USAGE = [
  '用法：',
  '  node ledger.mjs append --root <目录> --row "<pick 输出的那一行>"',
  '  node ledger.mjs update --root <目录> --date <日期> --line <线> --file <文件列的值或选题编号> --status <状态> [--set 列名=值 …]',
  '  node ledger.mjs list --root <目录> [--days N] [--as-of YYYY-MM-DD]',
  '  --root 缺省时从当前目录向上找含 persona.md 的目录；--set 可改：标题、文件、机检、盲测、草稿 pgc_id、备注',
  '  热点稿（线为 H）的行骨架 / 开头 / 钩子允许写「待定」，--set 另外可改「选题」（取证后把「待定-<类别>」改成主角名）',
  '退出码：0 正常；1 数据不合规、重复占位、定位不到行；2 用法或文件错误。',
].join('\n');

/** update 允许用 --set 修改的列（所有线）。 */
export const SETTABLE_COLUMNS = Object.freeze(['标题', '文件', '机检', '盲测', '草稿 pgc_id', '备注']);
/** 热点稿（线为 H）的行额外允许用 --set 修改的列：取证后把「待定-<类别>」改成主角名。 */
export const HOT_SETTABLE_COLUMNS = Object.freeze(['选题']);

/** 某条线的行允许 --set 的列。 */
export function settableColumnsFor(line) {
  return line === HOT_LINE ? [...SETTABLE_COLUMNS, ...HOT_SETTABLE_COLUMNS] : [...SETTABLE_COLUMNS];
}

// ---------- 纯函数 ----------

/** 把一行的文本拆成单元格数组（两侧竖线可有可没有）。 */
export function parseRowString(text) {
  return splitTableRow(text);
}

/**
 * 校验一行台账（已是 14 个单元格）：14 列、日期格式、线为单个大写字母、骨架 J1~J6、开头 K1~K6、钩子 G1~G6、状态在允许范围。
 * 线为 H（热点稿）的行，骨架 / 开头 / 钩子三列允许写「待定」（取题时还没定）。
 * @returns {string[]} 不合规之处，每条一句中文说明；空数组表示合规。
 */
export function validateRow(cells) {
  if (cells.length !== LEDGER_COLUMNS.length) {
    return [`列数为 ${cells.length}，应为 ${LEDGER_COLUMNS.length}：${cells.join(' | ') || '（空）'}`];
  }
  const row = {};
  LEDGER_COLUMNS.forEach((col, i) => {
    row[col] = cells[i];
  });
  const errors = [];
  const get = (col) => String(row[col] ?? '').trim();
  const isHot = get('线') === HOT_LINE;
  const codeError = (col, prefix, max) => {
    const v = get(col);
    const ok = isHot && v === PENDING ? true : new RegExp(`^${prefix}[1-${max}]$`).test(v);
    return ok ? null : `${col}「${v}」${isHot ? `必须是 ${prefix}1 到 ${prefix}${max} 或「${PENDING}」` : `必须是 ${prefix}1 到 ${prefix}${max}`}`;
  };
  if (!parseDate(get('日期'))) errors.push(`日期「${get('日期')}」不是有效的 YYYY-MM-DD 日期`);
  if (!/^[A-Z]$/.test(get('线'))) errors.push(`线「${get('线')}」必须是单个大写字母`);
  if (!get('选题')) errors.push('选题不能为空');
  for (const [col, prefix] of [
    ['骨架', 'J'],
    ['开头', 'K'],
    ['钩子', 'G'],
  ]) {
    const e = codeError(col, prefix, 6);
    if (e) errors.push(e);
  }
  if (!STATUSES.includes(get('状态'))) {
    errors.push(`状态「${get('状态')}」不在允许范围：${STATUSES.join(' / ')}`);
  }
  return errors;
}

/**
 * 在台账表格末尾追加一行。
 * @returns {{ errors?: string[], text?: string, row?: object, line?: string }}
 *   有 errors 时其它字段不带；text 是追加后的全文（以换行结尾）。
 */
export function appendRow(text, cells) {
  const errors = validateRow(cells);
  if (errors.length) return { errors };

  const row = {};
  LEDGER_COLUMNS.forEach((col, i) => {
    row[col] = cells[i];
  });

  const { rows } = parseLedger(text);
  const dup = rows.find(
    (r) =>
      r['日期'] === row['日期'] && r['线'] === row['线'] && r['选题'] === row['选题'] && r['状态'] !== ABANDONED,
  );
  if (dup) {
    return {
      errors: [
        `台账第 ${dup.lineNo} 行已是同一天、同一线、同一选题的非「放弃」记录（状态「${dup['状态']}」），拒绝重复占位；要重取请先把那一行改成「放弃」`,
      ],
    };
  }

  const normalized = normalizeText(text);
  const table = findLedgerTable(normalized);
  if (!table) {
    return { errors: ['台账里没有 14 列的 Markdown 表格，无法追加；请先用 init.mjs 初始化轨道目录'] };
  }
  const line = renderLedgerRow(row);
  const lines = normalized.split('\n');
  lines.splice(table.lastIndex + 1, 0, line);
  const out = lines.join('\n');
  return { text: out.endsWith('\n') ? out : `${out}\n`, row, line };
}

/**
 * 定位并修改一行：日期与线都相同，且「文件」列等于 file 或「选题」列等于 file。匹配到 0 行或多行都报错。
 * @param {string} text 台账全文
 * @param {{ date: string, line: string, file: string, status: string, set?: Record<string, string> }} criteria
 * @returns {{ errors?: string[], text?: string, row?: object, line?: string }}
 */
export function updateRow(text, { date, line, file, status, set = {} }) {
  const errors = [];
  if (!parseDate(date)) errors.push(`--date「${date}」不是有效的 YYYY-MM-DD 日期`);
  if (!/^[A-Z]$/.test(String(line ?? ''))) errors.push(`--line「${line}」必须是单个大写字母`);
  if (!file) errors.push('必须用 --file 指定「文件」列的值或选题编号');
  if (!STATUSES.includes(status)) errors.push(`--status「${status}」不在允许范围：${STATUSES.join(' / ')}`);
  // 线为 H（热点稿）的行额外允许改「选题」：取证后把「待定-<类别>」改成主角名
  const allowed = settableColumnsFor(String(line ?? ''));
  const badCols = Object.keys(set).filter((c) => !allowed.includes(c));
  if (badCols.length) {
    errors.push(`--set 只允许改这些列：${allowed.join('、')}；不认识：${badCols.join('、')}`);
  }
  if ('选题' in set && !String(set['选题'] ?? '').trim()) errors.push('--set 选题不能为空');
  if (errors.length) return { errors };

  const { rows } = parseLedger(text);
  const matches = rows.filter(
    (r) => r['日期'] === date && r['线'] === line && (r['文件'] === file || r['选题'] === file),
  );
  if (matches.length === 0) {
    return { errors: [`没有匹配的行：日期 ${date}、线 ${line}、文件或选题「${file}」`] };
  }
  if (matches.length > 1) {
    return {
      errors: [
        `匹配到 ${matches.length} 行（日期 ${date}、线 ${line}、文件或选题「${file}」），无法确定改哪一行；请改用「文件」列的完整值定位`,
      ],
    };
  }

  const matched = matches[0];
  const next = { ...matched, '状态': status, ...set };
  const newLine = renderLedgerRow(next);
  const lines = normalizeText(text).split('\n');
  lines[matched.lineNo - 1] = newLine;
  return { text: lines.join('\n'), row: next, line: newLine };
}

/**
 * 最近 N 天的行：日期 ≥ asOf - (N - 1)；晚于 asOf 的占位行也列出。
 * @returns {object[]}
 */
export function listRows(text, { days = 7, asOf = todayLocal() } = {}) {
  const lower = dayIndex(asOf) - (days - 1);
  return parseLedger(text).rows.filter((r) => {
    const d = dayIndex(r['日期']);
    return !Number.isNaN(d) && d >= lower;
  });
}

// ---------- 命令行 ----------

/** 跑一次命令行；io 用来接管输出（测试用），返回退出码。 */
export function run(argv, io = {}) {
  const out = io.stdout || ((s) => process.stdout.write(`${s}\n`));
  const err = io.stderr || ((s) => process.stderr.write(`${s}\n`));
  const args = parseCliArgs(argv, { booleanKeys: ['help'] });
  const [cmd] = args._;

  if (args.help && !cmd) {
    out(USAGE);
    return 0;
  }
  if (!cmd || !['append', 'update', 'list'].includes(cmd)) {
    err(cmd ? `不认识的子命令：${cmd}` : '缺少子命令（append / update / list）');
    err(USAGE);
    return 2;
  }

  let root = typeof args.root === 'string' ? args.root.trim() : '';
  if (!root) {
    root = findRoot(process.cwd());
    if (!root) {
      err('找不到轨道目录（从当前目录向上没有 persona.md），请用 --root 指定');
      return 2;
    }
  }
  const ledgerPath = path.join(root, 'ledger.md');

  try {
    if (cmd === 'list') {
      const days = Number(args.days ?? 7);
      if (!Number.isInteger(days) || days < 1) {
        err(`--days 必须是正整数，现在是 ${args.days}`);
        return 2;
      }
      const asOf = typeof args['as-of'] === 'string' ? args['as-of'] : todayLocal();
      if (!parseDate(asOf)) {
        err(`--as-of「${asOf}」不是有效的 YYYY-MM-DD 日期`);
        return 2;
      }
      const { text } = readTextFile(ledgerPath);
      listRows(text, { days, asOf }).forEach((r) => out(renderLedgerRow(r)));
      return 0;
    }

    if (cmd === 'append') {
      const raw = typeof args.row === 'string' ? args.row : '';
      if (!raw.trim()) {
        err('必须用 --row 给出要追加的一行');
        err(USAGE);
        return 2;
      }
      const cells = parseRowString(raw);
      // 先只看列数，列数不对时不用读文件就能报错
      if (cells.length !== LEDGER_COLUMNS.length) {
        validateRow(cells).forEach((e) => err(`- ${e}`));
        return 1;
      }
      const { text, eol } = readTextFile(ledgerPath);
      const res = appendRow(text, cells);
      if (res.errors) {
        res.errors.forEach((e) => err(`- ${e}`));
        return 1;
      }
      writeTextFile(ledgerPath, res.text, eol);
      out(`已追加到 ${ledgerPath}：`);
      out(res.line);
      return 0;
    }

    // update
    const set = {};
    for (const item of toArray(args.set)) {
      const eq = item.indexOf('=');
      if (eq === -1) {
        err(`--set 格式应为 列名=值，现在是「${item}」`);
        return 2;
      }
      set[item.slice(0, eq).trim()] = item.slice(eq + 1).trim();
    }
    const { text, eol } = readTextFile(ledgerPath);
    const res = updateRow(text, {
      date: String(args.date ?? '').trim(),
      line: String(args.line ?? '').trim(),
      file: String(args.file ?? '').trim(),
      status: String(args.status ?? '').trim(),
      set,
    });
    if (res.errors) {
      res.errors.forEach((e) => err(`- ${e}`));
      return 1;
    }
    writeTextFile(ledgerPath, res.text, eol);
    out(`已更新第 ${res.row.lineNo} 行：`);
    out(res.line);
    return 0;
  } catch (e) {
    err(e.message);
    return 2;
  }
}

if (isMain(import.meta.url)) {
  process.exitCode = run(process.argv.slice(2));
}
