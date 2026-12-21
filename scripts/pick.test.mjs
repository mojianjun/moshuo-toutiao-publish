// pick.test.mjs —— 取题脚本的单元测试：解析函数、取题每条规则、命令行与退出码。
// 夹具放系统临时目录，跑完即删；不联网，不读轨道目录以外的路径。

import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_CONFIG,
  HOOKS,
  HOT_ROW_NOTE,
  LEDGER_COLUMNS,
  OPENINGS,
  SKELETONS,
  addDays,
  dayIndex,
  findRoot,
  loadConfig,
  parseLedger,
  parseTopics,
  renderLedgerRow,
  resolveConfig,
} from './track.mjs';
import {
  assignSlots,
  chooseSkeleton,
  evergreenRows,
  inWindow,
  isGroupUsed,
  isTopicOccupied,
  pickHot,
  pickTopics,
  recentDates,
  rotatedOrder,
  run,
  streakBlocked,
} from './pick.mjs';

const SCRIPT = fileURLToPath(new URL('./pick.mjs', import.meta.url));
const DATE = '2026-12-22';

// ---------- 夹具 ----------

/** 取自 references/topics.seed.md 开头（A01、A02、B01 原文），末尾故意混入应被忽略的行。 */
const SEED_HEAD = `# 选题库（头条常青稿轨道）

> 取题规则见 RULES.md 第 2 节。每条选题三年后写仍然成立；「禁写」一栏是该选题最容易写出的外部事实或敏感表述。

#### 没有任何线的孤儿小组

## A 线 · AI / 技术讲透（36 条）

#### 第 1 组 · 大模型基础

### A01 Token 是什么
- 读者：刚接触大模型、被「按 Token 计费」绕晕的业务人员和非算法工程师
- 一句话价值：看完能说清 Token 和字、词的关系，知道为什么同一段中文在不同地方算出来的「长度」不一样。
- 可写角度：用「模型一次吞一口」的比喻讲 Token 是切出来的片段而不是单个字；讲中英文切法差异带来的直觉误区；讲 Token 数为什么会直接影响一次对话能塞多少内容。
- 禁写：不写任何厂商的定价、计费方式、限额数字；不写具体模型的分词器实现与版本；一段话有多少 Token 只能用文中自洽的假设算例，不引用外部数字。
- 建议骨架：J6、J4
- 参考标题：「Token 到底是啥，为啥不按字算」；「一句话多少 Token，为啥你数不准」

### A02 上下文窗口
- 读者：用过聊天工具、发现「聊久了它就忘事」的普通技术人
- 一句话价值：理解上下文窗口是模型的工作记忆，知道资料塞得越满、中间部分越容易被忽略。
- 可写角度：工作记忆与长期记忆的比喻；「塞满了」不等于「全都记得住」；长资料怎么拆分、把关键内容放在开头和结尾。
- 禁写：不写任何模型的上下文长度数字、发布动态和排行榜；不写「哪家模型窗口最长」之类的对比；涉及长度与效果只能用文中自洽的假设算例。
- 建议骨架：J2、J6
- 参考标题：「AI 聊着聊着就忘事，不是它笨」；「上下文就像工作记忆，塞太满反而记不住」

## B 线 · 技术人经验与方法（24 条）

#### 第 1 组 · 带团队与沟通

### B01 需求评审怎么开才不流于形式
- 读者：刚接手团队、每次评审都开成「念文档」的技术负责人
- 一句话价值：拿到一套会前、会中、会后的做法，让评审真正把模糊需求问清楚。
- 可写角度：会前——先看文档带着问题来；会中——只问三类问题（边界、异常、不做什么）；会后——谁拍板、什么时候确认；我评审时最常问的几句话。
- 禁写：不写具体公司的评审制度与项目；不编造同事和对话，只能用 persona.md 人设事实卡的履历做概括性表述；不写「评审能减少多少返工」的数据。
- 建议骨架：J3、J1
- 参考标题：「需求评审别开成念文档，只问三类问题」；「评审会开完，谁拍板要定下来」

这是说明文字，应被忽略。
### 不是合法编号
- 读者：没有线也没有组的选题，应被忽略
#### B 线下的空小组
`;

const SKELETON_CYCLE = [
  ['J1', 'J2'],
  ['J3', 'J4'],
  ['J5', 'J6'],
  ['J2', 'J3'],
  ['J4', 'J5'],
  ['J6', 'J1'],
];

/** 生成选题库：每条线若干小组，每组 perGroup 条选题，骨架按 SKELETON_CYCLE 轮换。 */
function genTopics(perLine = { A: 1 }, perGroup = 6) {
  const out = ['# 选题库（测试夹具）', ''];
  for (const [code, groups] of Object.entries(perLine)) {
    out.push(`## ${code} 线 · 测试${code}线`, '');
    let n = 0;
    for (let g = 1; g <= groups; g++) {
      out.push(`#### 第 ${g} 组 · 组名${g}`, '');
      for (let k = 0; k < perGroup; k++) {
        n++;
        const id = `${code}${String(n).padStart(2, '0')}`;
        out.push(
          `### ${id} 主题${n}`,
          `- 读者：读者${n}`,
          `- 一句话价值：价值${n}`,
          '- 可写角度：角度一；角度二',
          `- 禁写：不写${n}`,
          `- 建议骨架：${SKELETON_CYCLE[(n - 1) % 6].join('、')}`,
          `- 参考标题：「甲${n}」；「乙${n}」`,
          '',
        );
      }
    }
  }
  return out.join('\n');
}

/** 一行台账（14 列），可用覆盖对象改任意列。 */
function row(overrides = {}) {
  return {
    '日期': DATE,
    '线': 'A',
    '选题': 'A01',
    '小主题组': '第 1 组 · 组名1',
    '骨架': 'J1',
    '开头': 'K1',
    '钩子': 'G1',
    '标题': '待定',
    '文件': '待定',
    '机检': '未跑',
    '盲测': '未测',
    '草稿 pgc_id': '',
    '状态': '写作中',
    '备注': '',
    ...overrides,
  };
}

/** 轨道参数：默认只取 A 线 1 篇，查重天数与模板一致。 */
function cfg(overrides = {}) {
  return resolveConfig({ perLine: { A: 1 }, reuse: { topicDays: 90, groupDays: 7, streakDays: 2 }, ...overrides });
}

const LEDGER_TEMPLATE = `# 选题台账（常青稿轨道）

> 每篇一行，取题与轮换规则见 [RULES.md](RULES.md) 第 2 节。
> 状态取值：写作中 / 已过闸待入箱 / 已入草稿 / 已发布 / 放弃（写原因）。

| 日期 | 线 | 选题 | 小主题组 | 骨架 | 开头 | 钩子 | 标题 | 文件 | 机检 | 盲测 | 草稿 pgc_id | 状态 | 备注 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
`;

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

/** 在系统临时目录搭一个轨道目录，测试结束后统一删除。 */
function makeTrack({ topics = genTopics({ A: 1, B: 1 }), ledger = LEDGER_TEMPLATE, config = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'evergreen-pick-'));
  TEMP_DIRS.push(dir);
  fs.writeFileSync(path.join(dir, 'persona.md'), '# 人设\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'topics.md'), topics, 'utf8');
  fs.writeFileSync(path.join(dir, 'ledger.md'), ledger, 'utf8');
  if (config) fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(config), 'utf8');
  return dir;
}

/** 收集 run() 的输出。 */
function capture() {
  const stdout = [];
  const stderr = [];
  return { io: { stdout: (s) => stdout.push(s), stderr: (s) => stderr.push(s) }, stdout, stderr };
}

// ---------- parseTopics ----------

describe('parseTopics', () => {
  const parsed = parseTopics(SEED_HEAD);

  test('解析线、小主题组与选题字段（夹具取自 topics.seed.md 开头）', () => {
    assert.deepEqual(Object.keys(parsed.lines), ['A', 'B']);
    assert.equal(parsed.lines.A.name, 'AI / 技术讲透（36 条）');
    assert.equal(parsed.lines.A.groups.length, 1);
    assert.equal(parsed.lines.A.groups[0].name, '第 1 组 · 大模型基础');
    assert.deepEqual(
      parsed.lines.A.groups[0].topics.map((t) => t.id),
      ['A01', 'A02'],
    );
    const a01 = parsed.byId.A01;
    assert.equal(a01.id, 'A01');
    assert.equal(a01.name, 'Token 是什么');
    assert.equal(a01.line, 'A');
    assert.equal(a01.group, '第 1 组 · 大模型基础');
    assert.equal(a01.readers, '刚接触大模型、被「按 Token 计费」绕晕的业务人员和非算法工程师');
    assert.equal(a01.value, '看完能说清 Token 和字、词的关系，知道为什么同一段中文在不同地方算出来的「长度」不一样。');
    assert.equal(a01.angles, '用「模型一次吞一口」的比喻讲 Token 是切出来的片段而不是单个字；讲中英文切法差异带来的直觉误区；讲 Token 数为什么会直接影响一次对话能塞多少内容。');
    assert.equal(a01.forbid, '不写任何厂商的定价、计费方式、限额数字；不写具体模型的分词器实现与版本；一段话有多少 Token 只能用文中自洽的假设算例，不引用外部数字。');
  });

  test('骨架与参考标题是数组，保持列出顺序', () => {
    assert.deepEqual(parsed.byId.A01.skeletons, ['J6', 'J4']);
    assert.deepEqual(parsed.byId.A01.referenceTitles, ['Token 到底是啥，为啥不按字算', '一句话多少 Token，为啥你数不准']);
    assert.deepEqual(parsed.byId.A02.skeletons, ['J2', 'J6']);
    assert.deepEqual(parsed.byId.B01.referenceTitles, ['需求评审别开成念文档，只问三类问题', '评审会开完，谁拍板要定下来']);
  });

  test('解析不了的行忽略、不抛错：说明文字、非法编号、无线的小组都不算选题', () => {
    assert.deepEqual(Object.keys(parsed.byId), ['A01', 'A02', 'B01']);
    // 孤儿小组不在任何线下面，被忽略；非法编号后面的字段行没有串到 B01 上
    assert.equal(parsed.lines.A.groups.length, 1);
    assert.equal(parsed.byId.B01.readers, '刚接手团队、每次评审都开成「念文档」的技术负责人');
    assert.deepEqual(
      parsed.lines.B.groups.map((g) => g.name),
      ['第 1 组 · 带团队与沟通', 'B 线下的空小组'],
    );
    assert.deepEqual(parsed.lines.B.groups[1].topics, []);
    assert.doesNotThrow(() => parseTopics(''));
    assert.doesNotThrow(() => parseTopics('随便写的\n### \n- 读者：x\n'));
    assert.deepEqual(parseTopics(''), { lines: {}, byId: {} });
  });

  test('兼容 CRLF 换行与 BOM', () => {
    const crlf = `\uFEFF${SEED_HEAD.replace(/\n/g, '\r\n')}`;
    const p = parseTopics(crlf);
    assert.equal(p.byId.A01.name, 'Token 是什么');
    assert.equal(p.lines.A.name, 'AI / 技术讲透（36 条）');
  });
});

// ---------- parseLedger / renderLedgerRow ----------

describe('parseLedger 与 renderLedgerRow', () => {
  const good = renderLedgerRow(row({ '选题': 'A03', '骨架': 'J6' }));
  const bad = '| 2026-12-20 | A | A05 | 第 1 组 · 组名1 | J2 | K1 | G1 | 标题 | 文件 | 通过 | PASS | | 写作中 |'; // 只有 13 列
  const text = `${LEDGER_TEMPLATE}${good}\n${bad}\n${renderLedgerRow(row({ '日期': '2026-12-21', '选题': 'A02', '状态': '放弃' }))}\n`;

  test('解析 14 列表头与数据行，单元格两侧空白去掉', () => {
    const { rows, warnings } = parseLedger(text);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /第 9 行有 13 列/);
    assert.equal(rows.length, 2);
    assert.equal(rows[0]['选题'], 'A03');
    assert.equal(rows[0]['骨架'], 'J6');
    assert.equal(rows[0]['草稿 pgc_id'], '');
    assert.equal(rows[0].lineNo, 8);
    assert.equal(rows[1]['状态'], '放弃');
  });

  test('渲染 14 列，且与 parseLedger 可互转', () => {
    const cells = good.slice(2, -2).split(' | ');
    assert.equal(cells.length, 14);
    assert.deepEqual(parseLedger(`${LEDGER_TEMPLATE}${good}\n`).rows[0], { ...row({ '选题': 'A03', '骨架': 'J6' }), lineNo: 8 });
    assert.equal(renderLedgerRow({ ...row(), '标题': '有 | 竖线' }).split(' | ').length, 14);
  });

  test('没有表头时返回空行并写一条 warning', () => {
    const { rows, warnings } = parseLedger('# 不是台账\n');
    assert.deepEqual(rows, []);
    assert.equal(warnings.length, 1);
  });
});

// ---------- loadConfig / findRoot ----------

describe('loadConfig 与 findRoot', () => {
  test('config.json 不存在时用默认值（与模板相同）', () => {
    const dir = makeTrack();
    assert.deepEqual(loadConfig(dir), DEFAULT_CONFIG);
  });

  test('字段缺失时用默认值，写了的字段生效', () => {
    const dir = makeTrack({ config: { perLine: { A: 2 }, reuse: { topicDays: 30 } } });
    const c = loadConfig(dir);
    // perLine 写了就按写的算：没有 B 线；reuse 逐字段补默认值
    assert.deepEqual(c.perLine, { A: 2 });
    assert.deepEqual(c.reuse, { topicDays: 30, groupDays: 7, streakDays: 2 });
    assert.equal(c.bodyMin, 1200);
    assert.equal(c.bodyMax, 2200);
  });

  test('hot 段：逐项补默认值，categories 整体替换；类型不对时抛中文错误', () => {
    const dir = makeTrack();
    assert.deepEqual(loadConfig(dir).hot, {
      perDay: 2,
      categories: [...DEFAULT_CONFIG.hot.categories],
      categoryRepeatDays: 3,
      freshDays: 7,
      minFacts: 3,
    });
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ hot: { perDay: 3, categories: ['甲', '乙'] } }), 'utf8');
    assert.deepEqual(loadConfig(dir).hot, { perDay: 3, categories: ['甲', '乙'], categoryRepeatDays: 3, freshDays: 7, minFacts: 3 });
    for (const [content, pattern] of [
      ['{"hot": {"categories": []}}', /hot\.categories 必须是非空的字符串数组/],
      ['{"hot": {"categories": ["甲", " 甲 "]}}', /hot\.categories 里有重复的类别名/],
      ['{"hot": {"freshDays": 0}}', /hot\.freshDays 必须是正整数/],
      ['{"hot": {"perDay": -1}}', /hot\.perDay 必须是非负整数/],
      ['{"hot": {"nope": 1}}', /hot 里有不认识的字段「nope」/],
      ['{"hot": 2}', /hot 必须是对象/],
    ]) {
      fs.writeFileSync(path.join(dir, 'config.json'), content, 'utf8');
      assert.throws(() => loadConfig(dir), pattern, content);
    }
  });

  test('不是合法 JSON 或类型不对时抛中文错误', () => {
    const dir = makeTrack();
    fs.writeFileSync(path.join(dir, 'config.json'), '{ 不是 json', 'utf8');
    assert.throws(() => loadConfig(dir), /不是合法 JSON/);
    fs.writeFileSync(path.join(dir, 'config.json'), '{"perLine": {"A": "两"}}', 'utf8');
    assert.throws(() => loadConfig(dir), /perLine\.A 必须是非负整数/);
  });

  test('从文件或目录向上找第一个含 persona.md 的目录，找不到返回 null', () => {
    const dir = makeTrack();
    const nested = path.join(dir, '2026-12-22');
    fs.mkdirSync(nested);
    fs.writeFileSync(path.join(nested, 'A-A01-x.md'), 'x', 'utf8');
    assert.equal(findRoot(nested), dir);
    assert.equal(findRoot(path.join(nested, 'A-A01-x.md')), dir);
    assert.equal(findRoot(path.dirname(dir)), null);
  });
});

// ---------- 取题规则 ----------

describe('取题规则', () => {
  test('inWindow：窗口两端都算，窗口外不算，非法日期不算', () => {
    assert.equal(inWindow(DATE, DATE, 90), true);
    assert.equal(inWindow(addDays(DATE, -89), DATE, 90), true);
    assert.equal(inWindow(addDays(DATE, -90), DATE, 90), false);
    assert.equal(inWindow(addDays(DATE, 1), DATE, 90), false);
    assert.equal(inWindow('不是日期', DATE, 90), false);
  });

  test('topicDays 占用：同选题窗口内有非放弃行则顺延，窗口外仍可用', () => {
    const topics = parseTopics(genTopics({ A: 1 }));
    const inside = pickTopics({ topics, date: DATE, config: cfg(), rows: [row({ '选题': 'A01', '日期': addDays(DATE, -89) })] });
    assert.deepEqual(
      inside.picks.map((p) => p.topic),
      ['A02'],
    );
    const outside = pickTopics({ topics, date: DATE, config: cfg(), rows: [row({ '选题': 'A01', '日期': addDays(DATE, -90) })] });
    assert.deepEqual(
      outside.picks.map((p) => p.topic),
      ['A01'],
    );
    assert.equal(isTopicOccupied([row({ '状态': '放弃' })], 'A01', DATE, 90), false);
  });

  test('groupDays 小组近期已用：同线同小组在窗口内则整组跳过', () => {
    const topics = parseTopics(genTopics({ A: 2 }));
    const used = pickTopics({ topics, date: DATE, config: cfg(), rows: [row({ '选题': 'Z99', '日期': addDays(DATE, -6) })] });
    assert.deepEqual(
      used.picks.map((p) => p.topic),
      ['A07'],
    );
    assert.equal(used.picks[0].group, '第 2 组 · 组名2');
    const expired = pickTopics({ topics, date: DATE, config: cfg(), rows: [row({ '选题': 'Z99', '日期': addDays(DATE, -7) })] });
    assert.deepEqual(
      expired.picks.map((p) => p.topic),
      ['A01'],
    );
    // 换一条线或换一个组名就不算
    assert.equal(isGroupUsed([row({ '线': 'B' })], 'A', '第 1 组 · 组名1', DATE, 7), false);
    assert.equal(isGroupUsed([row({ '小主题组': '第 2 组 · 组名2' })], 'A', '第 1 组 · 组名1', DATE, 7), false);
    assert.equal(isGroupUsed([row({ '状态': '放弃' })], 'A', '第 1 组 · 组名1', DATE, 7), false);
  });

  test('状态「放弃」的行不占选题名额，也不挡小组', () => {
    const topics = parseTopics(genTopics({ A: 1 }));
    const r = pickTopics({ topics, date: DATE, config: cfg(), rows: [row({ '日期': addDays(DATE, -1), '状态': '放弃' })] });
    assert.deepEqual(
      r.picks.map((p) => p.topic),
      ['A01'],
    );
  });

  test('同一次运行不重复取同一题', () => {
    const topics = parseTopics(genTopics({ A: 1 }));
    const r = pickTopics({ topics, date: DATE, config: cfg({ perLine: { A: 5 } }) });
    const ids = r.picks.map((p) => p.topic);
    assert.deepEqual(ids, ['A01', 'A02', 'A03', 'A04', 'A05']);
    assert.equal(new Set(ids).size, 5);
  });

  test('同次各篇的骨架、开头、钩子互不相同', () => {
    const topics = parseTopics(genTopics({ A: 1, B: 1 }));
    const r = pickTopics({ topics, date: DATE, config: cfg({ perLine: { A: 3, B: 3 } }) });
    assert.equal(r.picks.length, 6);
    assert.equal(new Set(r.picks.map((p) => p.skeleton)).size, 6);
    assert.equal(new Set(r.picks.map((p) => p.opening)).size, 6);
    assert.equal(new Set(r.picks.map((p) => p.hook)).size, 6);
  });

  test('骨架连续上限：date 之前最近 streakDays 个记录日都用了该骨架，则本次不可用', () => {
    const topics = parseTopics(genTopics({ A: 1 }));
    // A01 到 A05 在窗口内被占（占位行放在 Z 线、不挂小组，免得连带挡住 A 线第 1 组），只能取 A06（骨架 J6、J1）；
    // 前两个记录日每天都出现 J6
    const rows = [
      ...['A01', 'A02', 'A03', 'A04', 'A05'].map((id) =>
        row({ '选题': id, '线': 'Z', '小主题组': '', '日期': addDays(DATE, -2), '骨架': 'J6', '钩子': 'G1' }),
      ),
      ...['A01', 'A02', 'A03', 'A04', 'A05'].map((id) =>
        row({ '选题': id, '线': 'Z', '小主题组': '', '日期': addDays(DATE, -1), '骨架': 'J6', '钩子': 'G2' }),
      ),
    ];
    const blocked = pickTopics({ topics, date: DATE, config: cfg(), rows });
    assert.equal(blocked.picks[0].topic, 'A06');
    assert.equal(blocked.picks[0].skeleton, 'J1');

    // 其中一天是「放弃」：那天不算记录日，连续上限不生效
    const relaxed = pickTopics({
      topics,
      date: DATE,
      config: cfg(),
      rows: rows.map((r, i) => (i >= 5 ? { ...r, '状态': '放弃' } : r)),
    });
    assert.equal(relaxed.picks[0].topic, 'A06');
    assert.equal(relaxed.picks[0].skeleton, 'J6');

    // 当天自己的记录不算「之前」
    const sameDay = pickTopics({
      topics,
      date: DATE,
      config: cfg(),
      rows: [
        ...['A01', 'A02', 'A03', 'A04', 'A05'].map((id) =>
          row({ '选题': id, '线': 'Z', '小主题组': '', '日期': addDays(DATE, -1), '骨架': 'J6' }),
        ),
        ...['B01', 'B02', 'B03', 'B04', 'B05'].map((id) => row({ '选题': id, '日期': DATE, '线': 'B', '骨架': 'J6' })),
      ],
    });
    assert.equal(sameDay.picks[0].skeleton, 'J6');

    // 只有一个记录日时窗口不满，不生效
    assert.equal(recentDates([row({ '日期': addDays(DATE, -1) })], DATE, 2), null);
    assert.equal(streakBlocked([row({ '日期': addDays(DATE, -1), '骨架': 'J6' })], DATE, '骨架', 'J6', 2), false);
  });

  test('钩子同样受连续上限约束；开头不设连续上限', () => {
    const topics = parseTopics(genTopics({ A: 1 }));
    const rows = [addDays(DATE, -2), addDays(DATE, -1)].map((d) =>
      row({ '选题': 'Z01', '线': 'Z', '小主题组': '', '日期': d, '开头': 'K2', '钩子': HOOKS[(dayIndex(DATE) + 3) % 6] }),
    );
    const r = pickTopics({ topics, date: DATE, config: cfg(), rows });
    // 开头仍是轮换起点那个
    assert.equal(r.picks[0].opening, OPENINGS[dayIndex(DATE) % 6]);
    // 起点钩子被连续上限挡住，顺延到下一个
    assert.equal(r.picks[0].hook, HOOKS[((dayIndex(DATE) + 3) % 6 + 1) % 6]);
  });

  test('骨架候选全被排除时回退到 J1 到 J6；再不行取该题第一个骨架并写 warning', () => {
    const topics = parseTopics(genTopics({ A: 1 }));
    // A01 的骨架是 J1、J2：两者都触顶，应从 J1 到 J6 里找到 J3，且无 warning
    const twoBlocked = pickTopics({
      topics,
      date: DATE,
      config: cfg(),
      rows: [addDays(DATE, -2), addDays(DATE, -1)].flatMap((d) => [
        row({ '选题': 'Z01', '线': 'Z', '小主题组': '', '日期': d, '骨架': 'J1' }),
        row({ '选题': 'Z02', '线': 'Z', '小主题组': '', '日期': d, '骨架': 'J2' }),
      ]),
    });
    assert.equal(twoBlocked.picks[0].skeleton, 'J3');
    assert.deepEqual(twoBlocked.warnings.filter((w) => w.includes('骨架')), []);

    // 六个骨架全都触顶：回退到该题第一个骨架 J1，并写 warning
    const allBlocked = pickTopics({
      topics,
      date: DATE,
      config: cfg(),
      rows: [addDays(DATE, -2), addDays(DATE, -1)].flatMap((d) =>
        SKELETONS.map((s, i) => row({ '选题': `Z0${i + 1}`, '线': 'Z', '小主题组': '', '日期': d, '骨架': s })),
      ),
    });
    assert.equal(allBlocked.picks[0].skeleton, 'J1');
    assert.ok(allBlocked.warnings.some((w) => w.includes('骨架候选') && w.includes('回退使用 J1')));
  });

  test('开头轮换起点 = 距纪元天数 % 6，钩子起点 = (天数 + 3) % 6；本次已占用的跳过', () => {
    assert.deepEqual(rotatedOrder(['a', 'b', 'c'], 1), ['b', 'c', 'a']);
    assert.deepEqual(rotatedOrder(['a', 'b', 'c'], -1), ['c', 'a', 'b']);
    const topics = parseTopics(genTopics({ A: 2 }));
    const start = dayIndex(DATE) % 6;
    const r = pickTopics({ topics, date: DATE, config: cfg({ perLine: { A: 2 } }) });
    assert.deepEqual(
      r.picks.map((p) => p.opening),
      [OPENINGS[start], OPENINGS[(start + 1) % 6]],
    );
    const hs = (dayIndex(DATE) + 3) % 6;
    assert.deepEqual(
      r.picks.map((p) => p.hook),
      [HOOKS[hs], HOOKS[(hs + 1) % 6]],
    );

    // 直接验证 assignSlots：已占用集合会让它顺延
    const ctx = {
      rows: [],
      date: DATE,
      streakDays: 2,
      recent: null,
      used: { skeleton: new Set(['J1']), opening: new Set([OPENINGS[start]]), hook: new Set([HOOKS[hs]]) },
    };
    const slots = assignSlots(topics.byId.A01, ctx);
    assert.deepEqual(slots, { skeleton: 'J2', opening: OPENINGS[(start + 1) % 6], hook: HOOKS[(hs + 1) % 6], warnings: [] });
    assert.deepEqual([...ctx.used.skeleton], ['J1', 'J2']);
    // 开头全被占用时回退到起点并写 warning
    const ctx2 = { ...ctx, used: { skeleton: new Set(), opening: new Set(OPENINGS), hook: new Set() } };
    const slots2 = assignSlots(topics.byId.A01, ctx2);
    assert.equal(slots2.opening, OPENINGS[start]);
    assert.ok(slots2.warnings.some((w) => w.includes('开头候选本次已全部占用')));
    // 没有建议骨架的题：从 J1 开始
    const ctx3 = { ...ctx, used: { skeleton: new Set(), opening: new Set(), hook: new Set() } };
    assert.equal(chooseSkeleton({ id: 'A09', skeletons: [] }, ctx3).value, 'J1');
  });

  test('perLine：只取 perLine 里有的线，各取 n 条，先线代码靠前的线、线内按编号', () => {
    const topics = parseTopics(genTopics({ A: 2, B: 2, C: 1 }));
    const onlyB = pickTopics({ topics, date: DATE, config: cfg({ perLine: { B: 1 } }) });
    assert.deepEqual(
      onlyB.picks.map((p) => `${p.line}${p.topic}`),
      ['BB01'],
    );
    const ordered = pickTopics({ topics, date: DATE, config: cfg({ perLine: { B: 2, A: 2 } }) });
    assert.deepEqual(
      ordered.picks.map((p) => p.topic),
      ['A01', 'A02', 'B01', 'B02'],
    );
    assert.deepEqual(
      ordered.picks.map((p) => p.line),
      ['A', 'A', 'B', 'B'],
    );
    const zero = pickTopics({ topics, date: DATE, config: cfg({ perLine: { A: 0, B: 1 } }) });
    assert.deepEqual(
      zero.picks.map((p) => p.topic),
      ['B01'],
    );
    assert.deepEqual(zero.warnings, []);
    assert.equal(ordered.short, false);
  });

  test('编号按数字大小顺次：A02 排在 A10 前面', () => {
    const topics = parseTopics(genTopics({ A: 2 }, 12));
    const r = pickTopics({ topics, date: DATE, config: cfg({ perLine: { A: 12 } }) });
    assert.deepEqual(
      r.picks.map((p) => p.topic),
      ['A01', 'A02', 'A03', 'A04', 'A05', 'A06', 'A07', 'A08', 'A09', 'A10', 'A11', 'A12'],
    );
  });

  test('台账行：14 列，状态「写作中」，标题与文件待定', () => {
    const topics = parseTopics(genTopics({ A: 1 }));
    const r = pickTopics({ topics, date: DATE, config: cfg() });
    const cells = r.picks[0].ledgerRow.slice(2, -2).split(' | ');
    assert.equal(cells.length, 14);
    const expected = row({ '开头': OPENINGS[dayIndex(DATE) % 6], '钩子': HOOKS[(dayIndex(DATE) + 3) % 6] });
    assert.equal(r.picks[0].ledgerRow, renderLedgerRow(expected));
    assert.deepEqual(parseLedger(`${LEDGER_TEMPLATE}${r.picks[0].ledgerRow}\n`).rows[0], { ...expected, lineNo: 8 });
  });
});

// ---------- 热点稿车道（H 线） ----------

describe('热点稿车道（H 线）', () => {
  const CATS = DEFAULT_CONFIG.hot.categories;

  /** 一行热点稿台账（14 列），可用覆盖对象改任意列。 */
  function hotRow(category, overrides = {}) {
    return row({
      '线': 'H',
      '选题': `待定-${category}`,
      '小主题组': category,
      '骨架': '待定',
      '开头': '待定',
      '钩子': '待定',
      '备注': HOT_ROW_NOTE,
      ...overrides,
    });
  }

  test('轮换起点 = 天数 % 类别数，从起点顺次取满 perDay', () => {
    const cats4 = ['甲', '乙', '丙', '丁'];
    const day = dayIndex(DATE);
    const r4 = pickHot({ rows: [], date: DATE, config: cfg({ hot: { categories: cats4, perDay: 2 } }) });
    assert.equal(r4.start, day % 4);
    assert.deepEqual(
      r4.picks.map((p) => p.category),
      [cats4[day % 4], cats4[(day % 4 + 1) % 4]],
    );
    // 默认六个类别：2026-12-22 的天数对 6 取余是 1，2026-12-21 是 0
    const r6 = pickHot({ rows: [], date: DATE, config: cfg() });
    assert.equal(r6.start, 1);
    assert.deepEqual(
      r6.picks.map((p) => p.category),
      [CATS[1], CATS[2]],
    );
    assert.deepEqual(
      pickHot({ rows: [], date: '2026-12-21', config: cfg() }).picks.map((p) => p.category),
      [CATS[0], CATS[1]],
    );
    assert.equal(r6.short, false);
    assert.deepEqual(r6.warnings, []);
    assert.equal(r6.wanted, 2);
    assert.equal(r6.got, 2);
    // picks 条目结构固定
    assert.deepEqual(Object.keys(r6.picks[0]), ['lane', 'line', 'category', 'subject', 'ledgerRow']);
    assert.equal(r6.picks[0].lane, 'hot');
    assert.equal(r6.picks[0].line, 'H');
    assert.equal(r6.picks[0].subject, null);
    assert.throws(() => pickHot({ rows: [], date: '坏日期', config: cfg() }), /取题日期格式不对/);
  });

  test('跳过近期已写类别并顺延；放弃的行、别的线、窗口外都不挡', () => {
    const start = 1;
    const recent = pickHot({ rows: [hotRow(CATS[start], { '日期': addDays(DATE, -1) })], date: DATE, config: cfg() });
    assert.deepEqual(
      recent.picks.map((p) => p.category),
      [CATS[2], CATS[3]],
    );
    assert.deepEqual(recent.skipped, [CATS[1]]);
    // 窗口两端：date - 2 还在 3 天窗口内，date - 3 已出窗口
    const inside = pickHot({ rows: [hotRow(CATS[start], { '日期': addDays(DATE, -2) })], date: DATE, config: cfg() });
    assert.deepEqual(
      inside.picks.map((p) => p.category),
      [CATS[2], CATS[3]],
    );
    const edge = pickHot({ rows: [hotRow(CATS[start], { '日期': addDays(DATE, -3) })], date: DATE, config: cfg() });
    assert.deepEqual(
      edge.picks.map((p) => p.category),
      [CATS[1], CATS[2]],
    );
    // 状态「放弃」不挡；常青稿线上的同名小组不挡
    const abandoned = pickHot({ rows: [hotRow(CATS[start], { '日期': addDays(DATE, -1), '状态': '放弃' })], date: DATE, config: cfg() });
    assert.deepEqual(
      abandoned.picks.map((p) => p.category),
      [CATS[1], CATS[2]],
    );
    const otherLine = pickHot({ rows: [hotRow(CATS[start], { '日期': addDays(DATE, -1), '线': 'A' })], date: DATE, config: cfg() });
    assert.deepEqual(
      otherLine.picks.map((p) => p.category),
      [CATS[1], CATS[2]],
    );
    // 连着四个已写：一路顺延，绕回到类别表开头
    const many = pickHot({ rows: [1, 2, 3, 4].map((i) => hotRow(CATS[i], { '日期': addDays(DATE, -1) })), date: DATE, config: cfg() });
    assert.deepEqual(
      many.picks.map((p) => p.category),
      [CATS[5], CATS[0]],
    );
  });

  test('perDay 改成 1 或 3；perDay 为 0 时不取也不算不足', () => {
    assert.deepEqual(
      pickHot({ rows: [], date: DATE, config: cfg({ hot: { perDay: 1 } }) }).picks.map((p) => p.category),
      [CATS[1]],
    );
    assert.deepEqual(
      pickHot({ rows: [], date: DATE, config: cfg({ hot: { perDay: 3 } }) }).picks.map((p) => p.category),
      [CATS[1], CATS[2], CATS[3]],
    );
    const zero = pickHot({ rows: [], date: DATE, config: cfg({ hot: { perDay: 0 } }) });
    assert.deepEqual(zero.picks, []);
    assert.deepEqual(zero.warnings, []);
    assert.equal(zero.short, false);
  });

  test('类别不够时如实输出能取的、warnings 写明、short 为真', () => {
    // perDay 5，起点起前三个类别近期已写 → 只剩 3 个
    const few = pickHot({
      rows: [1, 2, 3].map((i) => hotRow(CATS[i], { '日期': addDays(DATE, -1) })),
      date: DATE,
      config: cfg({ hot: { perDay: 5 } }),
    });
    assert.deepEqual(
      few.picks.map((p) => p.category),
      [CATS[4], CATS[5], CATS[0]],
    );
    assert.equal(few.short, true);
    assert.deepEqual(few.warnings, ['热点稿只剩 3 个类别可选，hot.perDay 要求 5 个']);
    // perDay 超过类别总数
    const over = pickHot({ rows: [], date: DATE, config: cfg({ hot: { perDay: 7 } }) });
    assert.equal(over.picks.length, 6);
    assert.equal(over.short, true);
    assert.deepEqual(over.warnings, ['热点稿只剩 6 个类别可选，hot.perDay 要求 7 个']);
    // 全部类别近期已写
    const none = pickHot({ rows: CATS.map((c) => hotRow(c, { '日期': DATE })), date: DATE, config: cfg() });
    assert.deepEqual(none.picks, []);
    assert.equal(none.short, true);
  });

  test('热点稿台账行：14 列，选题「待定-<类别>」、小主题组写类别、骨架开头钩子待定、固定备注', () => {
    const p = pickHot({ rows: [], date: DATE, config: cfg() }).picks[0];
    assert.equal(p.ledgerRow.split(' | ').length, 14);
    const parsed = parseLedger(`${LEDGER_TEMPLATE}${p.ledgerRow}\n`).rows[0];
    assert.deepEqual(parsed, { ...hotRow(CATS[1]), lineNo: 8 });
    assert.equal(p.ledgerRow, renderLedgerRow(hotRow(CATS[1])));
  });

  test('常青稿的连续上限只看常青稿行：只有热点稿的日子不算记录日，也不打断连续', () => {
    const topics = parseTopics(genTopics({ A: 1 }));
    const rows = [
      row({ '选题': 'Z01', '线': 'Z', '小主题组': '', '日期': addDays(DATE, -3), '骨架': 'J6' }),
      // A01 到 A05 在窗口内被占，只能取 A06（骨架 J6、J1）
      ...['A01', 'A02', 'A03', 'A04', 'A05'].map((id) =>
        row({ '选题': id, '线': 'Z', '小主题组': '', '日期': addDays(DATE, -2), '骨架': 'J6' }),
      ),
      hotRow(CATS[0], { '日期': addDays(DATE, -1) }),
    ];
    assert.equal(evergreenRows(rows).length, 6);
    assert.deepEqual([...recentDates(rows, DATE, 2)], [dayIndex(addDays(DATE, -3)), dayIndex(addDays(DATE, -2))]);
    const r = pickTopics({ topics, date: DATE, config: cfg(), rows });
    assert.equal(r.picks[0].topic, 'A06');
    assert.equal(r.picks[0].skeleton, 'J1');
    assert.equal(r.picks[0].lane, 'evergreen');
  });

  test('--lane evergreen：输出与 hot 段无关，和以前完全一样', () => {
    const withHot = makeTrack({
      topics: genTopics({ A: 2, B: 2 }),
      config: { hot: { perDay: 3, categories: ['甲', '乙', '丙', '丁'], categoryRepeatDays: 5 } },
    });
    const noHot = makeTrack({ topics: genTopics({ A: 2, B: 2 }) });
    const a = capture();
    const b = capture();
    assert.equal(run(['--root', withHot, '--date', DATE, '--lane', 'evergreen'], a.io), 0, a.stderr.join('\n'));
    assert.equal(run(['--root', noHot, '--date', DATE, '--lane', 'evergreen'], b.io), 0, b.stderr.join('\n'));
    const textA = a.stdout.join('\n').replace(withHot, '<轨道目录>');
    const textB = b.stdout.join('\n').replace(noHot, '<轨道目录>');
    assert.equal(textA, textB);
    assert.doesNotMatch(textA, /热点稿/);
    assert.equal(textA.match(/^\| 2026-12-22 \|/gm).length, 2);
    const j = capture();
    assert.equal(run(['--root', withHot, '--date', DATE, '--lane', 'evergreen', '--json'], j.io), 0);
    const json = JSON.parse(j.stdout.join('\n'));
    assert.deepEqual(
      json.picks.map((p) => p.lane),
      ['evergreen', 'evergreen'],
    );
    assert.deepEqual(
      json.picks.map((p) => p.topic),
      ['A01', 'B01'],
    );
    assert.deepEqual(json.warnings, []);
  });

  test('--lane hot：只输出热点稿，不读选题库，也不输出常青稿', () => {
    const dir = makeTrack({ topics: genTopics({ A: 1, B: 1 }) });
    fs.rmSync(path.join(dir, 'topics.md')); // 热点稿不读选题库
    const c = capture();
    assert.equal(run(['--root', dir, '--date', DATE, '--lane', 'hot'], c.io), 0, c.stderr.join('\n'));
    const text = c.stdout.join('\n');
    assert.match(text, /热点稿（H 线）：今天从「AI 编程工具」起轮换，同一类别 3 天内不重复/);
    assert.match(text, /  1\. 类别：AI 编程工具\n     先联网取证、写事实卡，再定主角；主角避开本轨道台账 90 天内已写的，也避开公众号近 7 天已写的。/);
    assert.doesNotMatch(text, /A 线|B 线|查重口径/);
    assert.equal(text.match(/^\| 2026-12-22 \|/gm).length, 2);
    assert.ok(
      text.includes(
        `| 2026-12-22 | H | 待定-AI 编程工具 | AI 编程工具 | 待定 | 待定 | 待定 | 待定 | 待定 | 未跑 | 未测 |  | 写作中 | ${HOT_ROW_NOTE} |`,
      ),
    );
    const j = capture();
    assert.equal(run(['--root', dir, '--date', DATE, '--lane', 'hot', '--json'], j.io), 0);
    const json = JSON.parse(j.stdout.join('\n'));
    assert.deepEqual(
      json.picks.map((p) => p.category),
      [CATS[1], CATS[2]],
    );
    assert.ok(json.picks.every((p) => p.lane === 'hot' && p.line === 'H' && p.subject === null));
    assert.deepEqual(json.warnings, []);
  });

  test('--lane 缺省 all：常青稿在前、热点稿在后，报告单列一节；任一不足退出码 3', () => {
    const dir = makeTrack({ topics: genTopics({ A: 2, B: 2 }) });
    const c = capture();
    assert.equal(run(['--root', dir, '--date', DATE], c.io), 0, c.stderr.join('\n'));
    const text = c.stdout.join('\n');
    const iA = text.indexOf('A 线 ·');
    const iHot = text.indexOf('热点稿（H 线）');
    const iRows = text.indexOf('追加到台账的行');
    assert.ok(iA > 0 && iA < iHot && iHot < iRows);
    assert.equal(text.match(/^\| 2026-12-22 \|/gm).length, 4);
    assert.deepEqual(
      text
        .match(/^\| 2026-12-22 \|.*$/gm)
        .map((l) => l.split(' | ')[1]),
      ['A', 'B', 'H', 'H'],
    );
    const j = capture();
    assert.equal(run(['--root', dir, '--date', DATE, '--json'], j.io), 0);
    const json = JSON.parse(j.stdout.join('\n'));
    assert.deepEqual(
      json.picks.map((p) => p.lane),
      ['evergreen', 'evergreen', 'hot', 'hot'],
    );
    // 热点稿类别不够：退出码 3，常青稿照常输出
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ hot: { perDay: 9 } }), 'utf8');
    const s = capture();
    assert.equal(run(['--root', dir, '--date', DATE], s.io), 3);
    const shortText = s.stdout.join('\n');
    assert.match(shortText, /- 热点稿只剩 6 个类别可选，hot\.perDay 要求 9 个/);
    assert.equal(shortText.match(/^\| 2026-12-22 \|/gm).length, 8);
    // 热点稿够、常青稿不足：同样退出码 3
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ perLine: { A: 99 } }), 'utf8');
    assert.equal(run(['--root', dir, '--date', DATE], capture().io), 3);
  });

  test('--lane 取值不合法退出码 2', () => {
    const dir = makeTrack();
    const c = capture();
    assert.equal(run(['--root', dir, '--date', DATE, '--lane', 'warm'], c.io), 2);
    assert.match(c.stderr.join('\n'), /--lane 只能是 evergreen、hot 或 all，现在是「warm」/);
  });
});

// ---------- 命令行 ----------

describe('命令行', () => {
  test('某条线可选的题不足时如实输出、warnings 写明并退出码 3', () => {
    const dir = makeTrack({ topics: genTopics({ A: 1, B: 1 }), config: { perLine: { A: 100, B: 1 } } });
    const c = capture();
    const code = run(['--root', dir, '--date', DATE, '--lane', 'evergreen'], c.io);
    assert.equal(code, 3);
    const text = c.stdout.join('\n');
    assert.match(text, /A 线只剩 6 条可选，perLine 要求 100 条/);
    assert.match(text, /追加到台账的行/);
    assert.equal(text.match(/^\| 2026-12-22 \|/gm).length, 7);
  });

  test('--json 输出 { date, picks, warnings }，picks 带 ledgerRow', () => {
    const dir = makeTrack({ topics: genTopics({ A: 2, B: 2 }) });
    const c = capture();
    const code = run(['--root', dir, '--date', DATE, '--lane', 'evergreen', '--json'], c.io);
    assert.equal(code, 0);
    const json = JSON.parse(c.stdout.join('\n'));
    assert.deepEqual(Object.keys(json), ['date', 'picks', 'warnings']);
    assert.equal(json.date, DATE);
    assert.deepEqual(
      json.picks.map((p) => p.topic),
      ['A01', 'B01'],
    );
    assert.equal(json.picks[0].ledgerRow.split(' | ').length, 14);
    assert.equal(json.picks[0].topicDetail.readers, '读者1');
    assert.deepEqual(
      json.picks.map((p) => p.lane),
      ['evergreen', 'evergreen'],
    );
    assert.deepEqual(json.warnings, []);
  });

  test('正常退出码 0；台账里的坏行与回退都进 warnings', () => {
    const dir = makeTrack({
      ledger: `${LEDGER_TEMPLATE}| 坏行 |\n`,
      config: { perLine: { A: 1 }, reuse: { streakDays: 1 } },
    });
    const c = capture();
    const code = run(['--root', dir, '--date', DATE, '--lane', 'evergreen', '--json'], c.io);
    assert.equal(code, 0);
    const json = JSON.parse(c.stdout.join('\n'));
    assert.ok(json.warnings.some((w) => w.includes('第 8 行有 1 列')));
  });

  test('缺 --date、日期格式不对、目录里没有 topics.md 或 ledger.md 时退出码 2', () => {
    const dir = makeTrack();
    assert.equal(run([], capture().io), 2);
    assert.equal(run(['--root', dir], capture().io), 2);
    assert.equal(run(['--root', dir, '--date', '2026-02-30'], capture().io), 2);
    assert.equal(run(['--root', dir, '--date', '20261222'], capture().io), 2);
    assert.equal(run(['--root', path.join(dir, '不存在'), '--date', DATE], capture().io), 2);
    fs.rmSync(path.join(dir, 'topics.md'));
    const c = capture();
    assert.equal(run(['--root', dir, '--date', DATE], c.io), 2);
    assert.match(c.stderr.join('\n'), /选题库不存在/);
    fs.writeFileSync(path.join(dir, 'topics.md'), genTopics({ A: 1 }), 'utf8');
    fs.rmSync(path.join(dir, 'ledger.md'));
    const c2 = capture();
    assert.equal(run(['--root', dir, '--date', DATE], c2.io), 2);
    assert.match(c2.stderr.join('\n'), /台账不存在/);
  });

  test('--root 缺省时用 findRoot(当前目录)；config.json 损坏时退出码 2', () => {
    const dir = makeTrack();
    const cwd = process.cwd();
    try {
      process.chdir(path.join(dir, '.'));
      const c = capture();
      assert.equal(run(['--date', DATE], c.io), 0);
      assert.match(c.stdout.join('\n'), new RegExp(`轨道目录：${dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
      fs.writeFileSync(path.join(dir, 'config.json'), '坏掉的', 'utf8');
      const c2 = capture();
      assert.equal(run(['--date', DATE], c2.io), 2);
      assert.match(c2.stderr.join('\n'), /不是合法 JSON/);
    } finally {
      process.chdir(cwd);
    }
  });

  test('真实子进程运行：正常退出码 0，题不足退出码 3，--json 可解析', () => {
    const dir = makeTrack({ config: { perLine: { A: 1, B: 1 } } });
    const ok = spawnSync(process.execPath, [SCRIPT, '--root', dir, '--date', DATE, '--json'], { encoding: 'utf8' });
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(JSON.parse(ok.stdout).date, DATE);
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ perLine: { A: 99, B: 1 } }), 'utf8');
    const short = spawnSync(process.execPath, [SCRIPT, '--root', dir, '--date', DATE], { encoding: 'utf8' });
    assert.equal(short.status, 3);
    assert.match(short.stdout, /A 线只剩 6 条可选/);
    const bad = spawnSync(process.execPath, [SCRIPT, '--root', dir], { encoding: 'utf8' });
    assert.equal(bad.status, 2);
    assert.equal(LEDGER_COLUMNS.length, 14);
  });
});
