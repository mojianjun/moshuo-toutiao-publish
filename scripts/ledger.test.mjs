// ledger.test.mjs —— 台账脚本的单元测试：append 的校验与重复占位拒绝、update 的定位与 --set、list 的时间窗、命令行退出码。
// 夹具放系统临时目录，跑完即删；不联网。

import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { HOT_ROW_NOTE, LEDGER_COLUMNS, addDays, parseLedger, renderLedgerRow } from './track.mjs';
import {
  HOT_SETTABLE_COLUMNS,
  SETTABLE_COLUMNS,
  appendRow,
  listRows,
  parseRowString,
  run,
  settableColumnsFor,
  updateRow,
  validateRow,
} from './ledger.mjs';

const SCRIPT = fileURLToPath(new URL('./ledger.mjs', import.meta.url));
const DATE = '2026-12-22';

const LEDGER_TEMPLATE = `# 选题台账（常青稿轨道）

> 每篇一行，取题与轮换规则见 [RULES.md](RULES.md) 第 2 节。
> 状态取值：写作中 / 已过闸待入箱 / 已入草稿 / 已发布 / 放弃（写原因）。

| 日期 | 线 | 选题 | 小主题组 | 骨架 | 开头 | 钩子 | 标题 | 文件 | 机检 | 盲测 | 草稿 pgc_id | 状态 | 备注 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
`;

/** 一行台账的 14 个单元格（按列序），可用覆盖对象改任意列。 */
function cells(overrides = {}) {
  const row = {
    '日期': DATE,
    '线': 'A',
    '选题': 'A01',
    '小主题组': '第 1 组 · 大模型基础',
    '骨架': 'J6',
    '开头': 'K2',
    '钩子': 'G5',
    '标题': '待定',
    '文件': '待定',
    '机检': '未跑',
    '盲测': '未测',
    '草稿 pgc_id': '',
    '状态': '写作中',
    '备注': '',
    ...overrides,
  };
  return LEDGER_COLUMNS.map((c) => String(row[c]));
}

/** 渲染好的一行文本。 */
function line(overrides = {}) {
  return renderLedgerRow(Object.fromEntries(LEDGER_COLUMNS.map((c, i) => [c, cells(overrides)[i]])));
}

/** 两行的台账：A01 待定、B01 已有文件名。 */
const TWO_ROWS = `${LEDGER_TEMPLATE}${line()}\n${line({
  '线': 'B',
  '选题': 'B01',
  '小主题组': '第 1 组 · 带团队与沟通',
  '骨架': 'J3',
  '开头': 'K3',
  '钩子': 'G6',
  '文件': `${DATE}/B-B01-x.md`,
})}\n`;

/** 测试里建过的临时目录，全部测试结束后统一删除（顶层 after 钩子 Node 18.0 起可用，t.after 要 18.8）。 */
const TEMP_DIRS = [];
after(() => {
  for (const dir of TEMP_DIRS) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // 临时目录清理失败不影响测试结论
    }
  }
});

/** 在系统临时目录搭一个只含 ledger.md 的轨道目录，测试结束后统一删除。 */
function makeTrack(ledger = LEDGER_TEMPLATE) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'evergreen-ledger-'));
  TEMP_DIRS.push(dir);
  fs.writeFileSync(path.join(dir, 'persona.md'), '# 人设\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'ledger.md'), ledger, 'utf8');
  return dir;
}

function capture() {
  const stdout = [];
  const stderr = [];
  return { io: { stdout: (s) => stdout.push(s), stderr: (s) => stderr.push(s) }, stdout, stderr };
}

// ---------- validateRow / parseRowString ----------

describe('validateRow 与 parseRowString', () => {
  test('合规的行没有错误', () => {
    assert.deepEqual(validateRow(cells()), []);
    assert.deepEqual(validateRow(cells({ '状态': '放弃' })), []);
  });

  test('列数不对：一条说明', () => {
    const errors = validateRow(cells().slice(0, 13));
    assert.equal(errors.length, 1);
    assert.match(errors[0], /列数为 13，应为 14/);
  });

  test('日期、线、骨架、开头、钩子、状态逐条说明', () => {
    const errors = validateRow(
      cells({ '日期': '2026-02-30', '线': 'a', '骨架': 'J7', '开头': 'K0', '钩子': 'G9', '状态': '完成' }),
    );
    assert.equal(errors.length, 6);
    assert.match(errors[0], /日期「2026-02-30」不是有效的 YYYY-MM-DD 日期/);
    assert.match(errors[1], /线「a」必须是单个大写字母/);
    assert.match(errors[2], /骨架「J7」必须是 J1 到 J6/);
    assert.match(errors[3], /开头「K0」必须是 K1 到 K6/);
    assert.match(errors[4], /钩子「G9」必须是 G1 到 G6/);
    assert.match(errors[5], /状态「完成」不在允许范围/);
    assert.match(validateRow(cells({ '日期': '20261222' }))[0], /日期「20261222」/);
    assert.match(validateRow(cells({ '选题': '' }))[0], /选题不能为空/);
  });

  test('parseRowString：两侧竖线可有可没有，单元格两侧空白去掉', () => {
    const rendered = line();
    assert.deepEqual(parseRowString(`  ${rendered}  `), cells());
    assert.deepEqual(parseRowString(rendered.slice(1)), cells()); // 没有开头竖线
    // 没有结尾竖线时，末尾的空单元格表达不出来（Markdown 同样如此），所以这种写法要求最后一列非空
    assert.deepEqual(parseRowString(line({ '备注': '尾注' }).slice(0, -1)), cells({ '备注': '尾注' }));
    assert.deepEqual(parseRowString(cells({ '备注': '尾注' }).join(' | ')), cells({ '备注': '尾注' }));
  });
});

// ---------- appendRow ----------

describe('appendRow', () => {
  test('合规行追加在表格末尾，文件以换行结尾', () => {
    const res = appendRow(LEDGER_TEMPLATE, cells());
    assert.equal(res.errors, undefined);
    assert.equal(res.text, `${LEDGER_TEMPLATE}${line()}\n`);
    assert.equal(res.line, line());
    const { rows } = parseLedger(res.text);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].lineNo, 8);
    assert.equal(rows[0]['选题'], 'A01');
  });

  test('原文件没有末尾换行时补上换行再追加；台账已有行时追加在最后一行之后', () => {
    const noEol = appendRow(LEDGER_TEMPLATE.trimEnd(), cells());
    assert.ok(noEol.text.endsWith(`${line()}\n`));
    assert.equal(noEol.text.split('\n').length, 9);
    const third = appendRow(TWO_ROWS, cells({ '选题': 'A02', '骨架': 'J4' }));
    assert.equal(third.text, `${TWO_ROWS}${line({ '选题': 'A02', '骨架': 'J4' })}\n`);
    assert.equal(parseLedger(third.text).rows[2].lineNo, 10);
  });

  test('表格后面有备注文字时，新行仍插在表格末尾', () => {
    const withNotes = `${LEDGER_TEMPLATE}\n## 备注\n人工记录，不进表格。\n`;
    const res = appendRow(withNotes, cells());
    const lines = res.text.split('\n');
    assert.equal(lines[7], line());
    assert.deepEqual(lines.slice(-3), ['## 备注', '人工记录，不进表格。', '']);
  });

  test('同一日期、同一线、同一选题已有非放弃行时拒绝；已有行是「放弃」则允许', () => {
    const dup = appendRow(TWO_ROWS, cells());
    assert.equal(dup.text, undefined);
    assert.equal(dup.errors.length, 1);
    assert.match(dup.errors[0], /第 8 行已是同一天、同一线、同一选题的非「放弃」记录/);
    assert.match(dup.errors[0], /拒绝重复占位/);
    // 换一天、换一条线、换一个选题都不算重复
    assert.equal(appendRow(TWO_ROWS, cells({ '日期': addDays(DATE, -1) })).errors, undefined);
    assert.equal(appendRow(TWO_ROWS, cells({ '线': 'C' })).errors, undefined);
    assert.equal(appendRow(TWO_ROWS, cells({ '选题': 'A02' })).errors, undefined);
    // 已有行是放弃：允许再占
    const abandoned = `${LEDGER_TEMPLATE}${line({ '状态': '放弃', '备注': '盲测判写不了' })}\n`;
    const again = appendRow(abandoned, cells());
    assert.equal(again.errors, undefined);
    assert.equal(parseLedger(again.text).rows.length, 2);
  });

  test('不合规的行返回逐条错误且不改文本；台账里没有表格时拒绝', () => {
    const bad = appendRow(LEDGER_TEMPLATE, cells({ '骨架': 'J9', '状态': '完成' }));
    assert.equal(bad.text, undefined);
    assert.equal(bad.errors.length, 2);
    const none = appendRow('# 不是台账\n', cells());
    assert.match(none.errors[0], /没有 14 列的 Markdown 表格/);
  });
});

// ---------- updateRow ----------

describe('updateRow', () => {
  test('按「文件」列定位并改状态，其它行不动', () => {
    const res = updateRow(TWO_ROWS, { date: DATE, line: 'B', file: `${DATE}/B-B01-x.md`, status: '已过闸待入箱' });
    assert.equal(res.errors, undefined);
    assert.equal(res.row['状态'], '已过闸待入箱');
    const rows = parseLedger(res.text).rows;
    assert.equal(rows[1]['状态'], '已过闸待入箱');
    assert.equal(rows[0]['状态'], '写作中');
    assert.equal(res.text.split('\n')[7], line());
  });

  test('按选题编号定位，并用 --set 改标题、文件、机检、盲测、备注', () => {
    const set = {
      '标题': '标题甲',
      '文件': `${DATE}/A-A01-x.md`,
      '机检': '通过',
      '盲测': 'PASS',
      '备注': '首轮通过',
    };
    const res = updateRow(TWO_ROWS, { date: DATE, line: 'A', file: 'A01', status: '已入草稿', set });
    assert.equal(res.errors, undefined);
    const rows = parseLedger(res.text).rows;
    assert.equal(rows[0]['状态'], '已入草稿');
    assert.deepEqual(
      Object.fromEntries(Object.entries(set).map(([k]) => [k, rows[0][k]])),
      set,
    );
    assert.equal(res.line, line({ ...set, '状态': '已入草稿' }));
    // 其它列保持原值
    assert.equal(rows[0]['骨架'], 'J6');
    assert.equal(rows[0]['草稿 pgc_id'], '');
    // 空值可以清空列
    const cleared = updateRow(res.text, { date: DATE, line: 'A', file: `${DATE}/A-A01-x.md`, status: '放弃', set: { '备注': '' } });
    assert.equal(cleared.row['备注'], '');
    assert.equal(cleared.row['状态'], '放弃');
  });

  test('匹配到 0 行或多行都报错', () => {
    const zero = updateRow(TWO_ROWS, { date: DATE, line: 'A', file: '不存在', status: '放弃' });
    assert.match(zero.errors[0], /没有匹配的行/);
    // 同一天同一线同一选题有两行（一行放弃、一行写作中）：按选题定位会命中两行
    const twice = `${TWO_ROWS}${line({ '状态': '放弃', '文件': `${DATE}/A-A01-旧.md`, '备注': '第一轮放弃' })}\n`;
    const many = updateRow(twice, { date: DATE, line: 'A', file: 'A01', status: '放弃' });
    assert.match(many.errors[0], /匹配到 2 行/);
    // 按「文件」列的完整值可以唯一定位
    const one = updateRow(twice, { date: DATE, line: 'A', file: `${DATE}/A-A01-旧.md`, status: '已发布' });
    assert.equal(one.errors, undefined);
    assert.equal(one.row['状态'], '已发布');
  });

  test('非法日期、非法线、非法状态、不认识的 --set 列都报错', () => {
    const res = updateRow(TWO_ROWS, { date: '2026-13-01', line: 'AB', file: 'A01', status: '完成', set: { '状态': 'x', '骨架': 'J1' } });
    assert.equal(res.errors.length, 4);
    assert.match(res.errors.join('\n'), /--date「2026-13-01」/);
    assert.match(res.errors.join('\n'), /--line「AB」/);
    assert.match(res.errors.join('\n'), /--status「完成」/);
    assert.match(res.errors.join('\n'), /--set 只允许改这些列.*不认识：状态、骨架/);
    assert.deepEqual([...SETTABLE_COLUMNS], ['标题', '文件', '机检', '盲测', '草稿 pgc_id', '备注']);
    assert.match(updateRow(TWO_ROWS, { date: DATE, line: 'A', file: '', status: '放弃' }).errors[0], /必须用 --file/);
  });
});

// ---------- 热点稿行（H 线） ----------

describe('热点稿行（H 线）', () => {
  const CAT = 'AI 大模型热点';
  const OTHER = 'AI 编程工具';

  /** 一行热点稿台账的 14 个单元格：pick --lane hot 输出的样子。 */
  function hotCells(overrides = {}) {
    return cells({
      '线': 'H',
      '选题': `待定-${CAT}`,
      '小主题组': CAT,
      '骨架': '待定',
      '开头': '待定',
      '钩子': '待定',
      '备注': HOT_ROW_NOTE,
      ...overrides,
    });
  }

  /** 渲染好的一行热点稿文本。 */
  function hotLine(overrides = {}) {
    const c = hotCells(overrides);
    return renderLedgerRow(Object.fromEntries(LEDGER_COLUMNS.map((k, i) => [k, c[i]])));
  }

  test('H 行骨架 / 开头 / 钩子为「待定」可追加（写编号也行）；A 行为「待定」仍被拒', () => {
    assert.deepEqual(validateRow(hotCells()), []);
    assert.deepEqual(validateRow(hotCells({ '骨架': 'J2', '开头': 'K1', '钩子': 'G3' })), []);
    const evergreen = validateRow(cells({ '骨架': '待定', '开头': '待定', '钩子': '待定' }));
    assert.equal(evergreen.length, 3);
    assert.match(evergreen[0], /骨架「待定」必须是 J1 到 J6/);
    assert.match(evergreen[1], /开头「待定」必须是 K1 到 K6/);
    assert.match(evergreen[2], /钩子「待定」必须是 G1 到 G6/);
    // H 行写错了编号照样拦，提示里带上「待定」这个选项
    const bad = validateRow(hotCells({ '骨架': 'J9', '开头': '待定' }));
    assert.equal(bad.length, 1);
    assert.match(bad[0], /骨架「J9」必须是 J1 到 J6 或「待定」/);
    // 纯函数与命令行都能追加
    const res = appendRow(LEDGER_TEMPLATE, hotCells());
    assert.equal(res.errors, undefined);
    assert.equal(res.text, `${LEDGER_TEMPLATE}${hotLine()}\n`);
    const dir = makeTrack();
    const c = capture();
    assert.equal(run(['append', '--root', dir, '--row', hotLine()], c.io), 0, c.stderr.join('\n'));
    assert.equal(parseLedger(fs.readFileSync(path.join(dir, 'ledger.md'), 'utf8')).rows[0]['选题'], `待定-${CAT}`);
    // A 行的「待定」经命令行追加退出码 1
    const a = capture();
    assert.equal(run(['append', '--root', dir, '--row', line({ '选题': 'A02', '骨架': '待定' })], a.io), 1);
    assert.match(a.stderr.join('\n'), /骨架「待定」必须是 J1 到 J6/);
  });

  test('同日两个不同类别的 H 行可追加；同一类别第二条被拒（选题都是「待定-<类别>」）', () => {
    const first = appendRow(LEDGER_TEMPLATE, hotCells());
    const second = appendRow(first.text, hotCells({ '选题': `待定-${OTHER}`, '小主题组': OTHER }));
    assert.equal(second.errors, undefined);
    assert.equal(parseLedger(second.text).rows.length, 2);
    const dup = appendRow(second.text, hotCells());
    assert.equal(dup.text, undefined);
    assert.match(dup.errors[0], /第 8 行已是同一天、同一线、同一选题的非「放弃」记录/);
    assert.match(dup.errors[0], /拒绝重复占位/);
    // 第一条改成「放弃」后，同类别可以再占
    const abandoned = updateRow(second.text, { date: DATE, line: 'H', file: `待定-${CAT}`, status: '放弃' });
    assert.equal(abandoned.errors, undefined);
    assert.equal(appendRow(abandoned.text, hotCells()).errors, undefined);
  });

  test('H 行 update 可把选题从「待定-<类别>」改为主角名（--file 用占位值定位）；A 行改选题被拒', () => {
    assert.deepEqual(settableColumnsFor('A'), [...SETTABLE_COLUMNS]);
    assert.deepEqual(settableColumnsFor('H'), [...SETTABLE_COLUMNS, ...HOT_SETTABLE_COLUMNS]);
    const text = `${LEDGER_TEMPLATE}${line()}\n${hotLine()}\n`;
    const ok = updateRow(text, {
      date: DATE,
      line: 'H',
      file: `待定-${CAT}`,
      status: '写作中',
      set: { '选题': '某新模型发布', '标题': '标题甲' },
    });
    assert.equal(ok.errors, undefined);
    assert.equal(ok.row['选题'], '某新模型发布');
    assert.equal(ok.row['小主题组'], CAT); // 小主题组仍不许改
    assert.equal(ok.row['骨架'], '待定');
    const rows = parseLedger(ok.text).rows;
    assert.equal(rows[1]['选题'], '某新模型发布');
    assert.equal(rows[1]['标题'], '标题甲');
    assert.equal(rows[0]['选题'], 'A01'); // 常青稿行不受影响
    // 小主题组、骨架都不在放开范围；A 行改选题被拒；空选题被拒
    assert.match(
      updateRow(text, { date: DATE, line: 'H', file: `待定-${CAT}`, status: '写作中', set: { '小主题组': 'x' } }).errors[0],
      /--set 只允许改这些列：标题、文件、机检、盲测、草稿 pgc_id、备注、选题；不认识：小主题组/,
    );
    assert.match(updateRow(text, { date: DATE, line: 'A', file: 'A01', status: '写作中', set: { '选题': '别的话题' } }).errors[0], /不认识：选题/);
    assert.match(
      updateRow(text, { date: DATE, line: 'H', file: `待定-${CAT}`, status: '写作中', set: { '选题': '  ' } }).errors[0],
      /--set 选题不能为空/,
    );
    // 改完以后用主角名定位；旧的占位值定位不到了
    assert.equal(updateRow(ok.text, { date: DATE, line: 'H', file: `待定-${CAT}`, status: '放弃' }).errors.length, 1);
    assert.equal(updateRow(ok.text, { date: DATE, line: 'H', file: '某新模型发布', status: '放弃' }).errors, undefined);
    // 经命令行
    const dir = makeTrack(text);
    const c = capture();
    assert.equal(
      run(['update', '--root', dir, '--date', DATE, '--line', 'H', '--file', `待定-${CAT}`, '--status', '写作中', '--set', '选题=某新模型发布'], c.io),
      0,
      c.stderr.join('\n'),
    );
    assert.equal(parseLedger(fs.readFileSync(path.join(dir, 'ledger.md'), 'utf8')).rows[1]['选题'], '某新模型发布');
  });
});

// ---------- listRows ----------

describe('listRows', () => {
  const text = [
    LEDGER_TEMPLATE.trimEnd(),
    line({ '日期': addDays(DATE, -100), '选题': 'A97' }),
    line({ '日期': addDays(DATE, -7), '选题': 'A98' }),
    line({ '日期': addDays(DATE, -6), '选题': 'A99' }),
    line({ '日期': DATE, '选题': 'A01' }),
    line({ '日期': addDays(DATE, 1), '选题': 'A02' }),
    '',
  ].join('\n');

  test('只列最近 N 天（含基准日）的行；晚于基准日的占位行也列出', () => {
    assert.deepEqual(
      listRows(text, { days: 7, asOf: DATE }).map((r) => r['选题']),
      ['A99', 'A01', 'A02'],
    );
    assert.deepEqual(
      listRows(text, { days: 1, asOf: DATE }).map((r) => r['选题']),
      ['A01', 'A02'],
    );
    assert.deepEqual(
      listRows(text, { days: 100, asOf: DATE }).map((r) => r['选题']),
      ['A98', 'A99', 'A01', 'A02'],
    );
  });
});

// ---------- 命令行 ----------

describe('命令行 run', () => {
  test('append：写盘并保留 CRLF、保持末尾换行；重复占位退出码 1', () => {
    const dir = makeTrack(LEDGER_TEMPLATE.replace(/\n/g, '\r\n'));
    const c = capture();
    const code = run(['append', '--root', dir, '--row', `  ${line()}  `], c.io);
    assert.equal(code, 0, c.stderr.join('\n'));
    assert.match(c.stdout.join('\n'), /已追加到/);
    const raw = fs.readFileSync(path.join(dir, 'ledger.md'), 'utf8');
    assert.ok(raw.endsWith(`${line()}\r\n`));
    assert.equal(raw.split('\r\n').length, 9); // 7 行模板 + 新行 + 末尾换行后的空串
    assert.equal(raw.replace(/\r\n/g, '').includes('\n'), false);
    const dup = capture();
    assert.equal(run(['append', '--root', dir, '--row', line()], dup.io), 1);
    assert.match(dup.stderr.join('\n'), /拒绝重复占位/);
  });

  test('append：原文件没有末尾换行也能正确追加；两侧没有竖线也行', () => {
    const dir = makeTrack(LEDGER_TEMPLATE.trimEnd());
    const c = capture();
    const noPipes = cells({ '备注': '尾注' }).join(' | ');
    assert.equal(run(['append', '--root', dir, '--row', noPipes], c.io), 0, c.stderr.join('\n'));
    const raw = fs.readFileSync(path.join(dir, 'ledger.md'), 'utf8');
    assert.ok(raw.endsWith(`${line({ '备注': '尾注' })}\n`));
    assert.equal(parseLedger(raw).rows.length, 1);
  });

  test('append：不合规退出码 1 并逐条说明；缺 --row 或台账不存在退出码 2', () => {
    const dir = makeTrack();
    const bad = capture();
    assert.equal(run(['append', '--root', dir, '--row', line({ '骨架': 'J9', '状态': '完成' })], bad.io), 1);
    assert.equal(bad.stderr.filter((s) => s.startsWith('- ')).length, 2);
    assert.equal(parseLedger(fs.readFileSync(path.join(dir, 'ledger.md'), 'utf8')).rows.length, 0);
    const cols = capture();
    assert.equal(run(['append', '--root', dir, '--row', cells().slice(0, 13).join(' | ')], cols.io), 1);
    assert.match(cols.stderr.join('\n'), /列数为 13/);
    assert.equal(run(['append', '--root', dir], capture().io), 2);
    fs.rmSync(path.join(dir, 'ledger.md'));
    assert.equal(run(['append', '--root', dir, '--row', line()], capture().io), 2);
  });

  test('update：经命令行改状态，多个 --set 各改一列', () => {
    const dir = makeTrack(TWO_ROWS);
    const c = capture();
    const code = run(
      [
        'update',
        '--root',
        dir,
        '--date',
        DATE,
        '--line',
        'A',
        '--file',
        '待定',
        '--status',
        '已过闸待入箱',
        '--set',
        `标题=标题甲`,
        '--set',
        `文件=${DATE}/A-A01-x.md`,
        '--set',
        '备注=值里有=等号',
      ],
      c.io,
    );
    assert.equal(code, 0, c.stderr.join('\n'));
    assert.match(c.stdout.join('\n'), /已更新第 8 行/);
    const row = parseLedger(fs.readFileSync(path.join(dir, 'ledger.md'), 'utf8')).rows[0];
    assert.equal(row['状态'], '已过闸待入箱');
    assert.equal(row['标题'], '标题甲');
    assert.equal(row['文件'], `${DATE}/A-A01-x.md`);
    assert.equal(row['备注'], '值里有=等号');
    // 改完之后再按文件名定位
    const c2 = capture();
    assert.equal(run(['update', '--root', dir, '--date', DATE, '--line', 'A', '--file', `${DATE}/A-A01-x.md`, '--status', '已入草稿'], c2.io), 0);
    assert.equal(parseLedger(fs.readFileSync(path.join(dir, 'ledger.md'), 'utf8')).rows[0]['状态'], '已入草稿');
  });

  test('update：定位不到退出码 1；--set 格式不对、状态非法退出码 2 或 1', () => {
    const dir = makeTrack(TWO_ROWS);
    const zero = capture();
    assert.equal(run(['update', '--root', dir, '--date', DATE, '--line', 'A', '--file', '不存在', '--status', '放弃'], zero.io), 1);
    assert.match(zero.stderr.join('\n'), /没有匹配的行/);
    const fmt = capture();
    assert.equal(run(['update', '--root', dir, '--date', DATE, '--line', 'A', '--file', 'A01', '--status', '放弃', '--set', '没有等号'], fmt.io), 2);
    const status = capture();
    assert.equal(run(['update', '--root', dir, '--date', DATE, '--line', 'A', '--file', 'A01', '--status', '完成'], status.io), 1);
    assert.match(status.stderr.join('\n'), /--status「完成」不在允许范围/);
  });

  test('list：打印最近 N 天的行，默认 7 天', () => {
    const dir = makeTrack(`${LEDGER_TEMPLATE}${line({ '日期': addDays(DATE, -6) })}\n${line({ '日期': addDays(DATE, -30), '选题': 'A97' })}\n${line({ '选题': 'A02' })}\n`);
    const c = capture();
    assert.equal(run(['list', '--root', dir, '--days', '7', '--as-of', DATE], c.io), 0);
    assert.equal(c.stdout.length, 2);
    assert.deepEqual(c.stdout, [line({ '日期': addDays(DATE, -6) }), line({ '选题': 'A02' })]);
    const d = capture();
    assert.equal(run(['list', '--root', dir, '--days', '1', '--as-of', DATE], d.io), 0);
    assert.deepEqual(d.stdout, [line({ '选题': 'A02' })]);
    assert.equal(run(['list', '--root', dir, '--days', '0'], capture().io), 2);
    assert.equal(run(['list', '--root', dir, '--as-of', '坏日期'], capture().io), 2);
  });

  test('不认识的子命令退出码 2；--root 缺省时用 findRoot(当前目录)，找不到退出码 2', () => {
    const dir = makeTrack();
    assert.equal(run(['foo'], capture().io), 2);
    assert.equal(run([], capture().io), 2);
    const cwd = process.cwd();
    try {
      process.chdir(dir);
      const c = capture();
      assert.equal(run(['list'], c.io), 0);
      process.chdir(os.tmpdir());
      const c2 = capture();
      assert.equal(run(['list'], c2.io), 2);
      assert.match(c2.stderr.join('\n'), /找不到轨道目录/);
    } finally {
      process.chdir(cwd);
    }
  });

  test('真实子进程：append → list → update 全链路', () => {
    const dir = makeTrack();
    const appended = spawnSync(process.execPath, [SCRIPT, 'append', '--root', dir, '--row', line()], { encoding: 'utf8' });
    assert.equal(appended.status, 0, appended.stderr);
    const listed = spawnSync(process.execPath, [SCRIPT, 'list', '--root', dir, '--days', '7', '--as-of', DATE], { encoding: 'utf8' });
    assert.equal(listed.status, 0, listed.stderr);
    assert.equal(listed.stdout.trim(), line());
    const updated = spawnSync(
      process.execPath,
      [SCRIPT, 'update', '--root', dir, '--date', DATE, '--line', 'A', '--file', 'A01', '--status', '已入草稿', '--set', `文件=${DATE}/A-A01-x.md`],
      { encoding: 'utf8' },
    );
    assert.equal(updated.status, 0, updated.stderr);
    assert.equal(parseLedger(fs.readFileSync(path.join(dir, 'ledger.md'), 'utf8')).rows[0]['状态'], '已入草稿');
    const again = spawnSync(process.execPath, [SCRIPT, 'append', '--root', dir, '--row', line()], { encoding: 'utf8' });
    assert.equal(again.status, 1);
  });
});
