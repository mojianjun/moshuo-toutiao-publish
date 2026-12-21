// 常青稿与热点稿机检的单元测试（node:test + node:assert）。
// 运行：在技能的 scripts 目录下执行 node --test lint.test.mjs，或在技能根目录执行 npm test。
// 夹具全部写在系统临时目录，不触网，不往技能目录写文件。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import {
  lintText, lintFile, loadContext, formatReport, findTrackRoot, loadConfig,
  parseFrontmatter, splitBlocks, buildProse, DEFAULT_CONFIG, BUILTIN_NUMBERS,
  extractNumbers, parseQuantity, parsePersonaNumbers, buildRegistry, checkNumbers, checkCalc, evalCalc, evalCalcDetail, cnToInt,
  DEFAULT_HOT, parseHot, loadHotConfig, factsPathFor, parseIsoDate, collectDates, versionInFacts, checkFacts, articleDate, factsFreshness,
} from './lint.mjs';
import { narrative, body8Overlap, longestCommon, overlapMetrics } from './lib/text.mjs';
import { checkVariant } from './lib/platform.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const LINT_PATH = path.join(HERE, 'lint.mjs');
const SKILL_DIR = path.resolve(HERE, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'evergreen-lint-'));
after(() => fs.rmSync(TMP, { recursive: true, force: true }));

// ---------- 夹具 ----------
const PERSONA = ['# 人设事实卡', '', '## 可用数字', '', '```numbers', '42', '千亿', '20亿', '2018', '```', ''].join('\n');
const FRONT = (o = {}) => {
  const m = { title: '把习惯交给环境', line: 'A', topic: 'A01', skeleton: 'J1', opening: 'K1', hook: 'G3', digest: '把想做的事放在顺手的位置，比下决心更管用。', ai_note: 'true', calc: '[]', ...o };
  return `---\n${Object.entries(m).map(([k, v]) => `${k}: ${v}`).join('\n')}\n---\n`;
};
const draft = (body, front = {}) => FRONT(front) + body;
const lint = (body, front = {}, opts = {}) => lintText(draft(body, front), { persona: PERSONA, ...opts });
const codes = r => r.errors.map(e => e.code);
const wcodes = r => r.warnings.map(w => w.code);
const has = (r, code) => codes(r).includes(code);
const whas = (r, code) => wcodes(r).includes(code);
const count = (r, code) => codes(r).filter(c => c === code).length;
const msgOf = (r, code) => r.errors.find(e => e.code === code)?.message ?? '';
/** 在临时目录建一个轨道目录：persona.md + 可选 config.json，返回目录路径。 */
const makeRoot = (name, config) => {
  const root = path.join(TMP, name);
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, 'persona.md'), PERSONA);
  if (config) fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify(config));
  return root;
};
const run = (args, cwd = TMP) => spawnSync(process.execPath, [LINT_PATH, ...args], { encoding: 'utf8', cwd });

// 合规样稿的句子：首两字互不相同、不含任何词表命中、不含数字
const SENTENCES = [
  '很多人把习惯当成意志力的问题，其实环境的设计往往比决心更管用。',
  '把想做的事放在顺手的位置，把想戒的事挪到看不见的地方。',
  '读书不必贪多，一本读透胜过十本翻过，关键在于读完之后有没有动手。',
  '写笔记不是为了记住，而是为了逼自己想清楚，模糊的地方一写就露馅。',
  '工具换来换去，最后留下的往往是最朴素的那一个，因为它不挑场合。',
  '同事之间的差距，多数时候不是能力，而是谁更愿意把小事做完。',
  '复盘的时候先问自己哪一步可以省掉，再问哪一步值得多做一点。',
  '时间是最公平的尺子，你把它花在哪里，它就在哪里给你答案。',
];
const SHORTS = ['就这样。', '很简单。', '试试看。']; // 插在长句之间打散节奏，避免触发 SENTENCE_RHYTHM
/** 合规正文：11 段、每段 4 长 3 短、轮换起点，叙述性正文超过 1200 字，不含任何词表命中与数字。 */
function compliantBody(paras = 11) {
  const out = [];
  for (let k = 0; k < paras; k += 1) {
    const longs = [0, 1, 2, 3].map(j => SENTENCES[(k + j) % SENTENCES.length]);
    out.push(`${longs[0]}${SHORTS[0]}${longs[1]}${SHORTS[1]}${longs[2]}${SHORTS[2]}${longs[3]}`);
  }
  return out.join('\n\n');
}

// ---------- 热点稿夹具（line 为 H：正文里的数字、版本、日期以同目录的事实卡为准）----------
const HOT_DAY = '2026-12-21'; // 测试用「今天」：稿件目录名不是日期时拿它当稿件日期
const FACTS = [ // 合规事实卡：3 条、全部 official、日期都落在 7 天窗口内
  { id: 'f1', text: '星河科技于 2026 年 12 月 20 日发布模型星河 3.5，官方发布页写明上下文 128K，价格 0 元。', url: 'https://release.example.com/xh-3.5', site: '星河科技官方发布页', date: '2026-12-20', kind: 'official' },
  { id: 'f2', text: 'GitHub 仓库当日 star 数 12000，趋势榜日榜第 1。', url: 'https://repo.example.com/xh', site: 'GitHub 仓库页', date: '2026-12-20', kind: 'official' },
  { id: 'f3', text: '官方文档写明速度提升 40%，内存占用 48GB。', url: 'https://docs.example.com/xh-3.5', site: '官方文档', date: '2026-12-19', kind: 'official' },
];
const HOT_FRONT = (o = {}) => { // 值为 undefined 的键不写进 frontmatter（用来模拟缺字段）
  const m = { title: '星河 3.5 发布，我把官方页面读了一遍', line: 'H', subject: '星河 3.5', category: 'AI 大模型热点', heat: 'GitHub 趋势榜日榜第 1；3 家媒体报道', digest: '星河 3.5 发布，官方页面写了什么、没写什么。', ai_note: 'true', calc: '[]', ...o };
  return `---\n${Object.entries(m).filter(([, v]) => v !== undefined).map(([k, v]) => `${k}: ${v}`).join('\n')}\n---\n`;
};
const hotDraft = (body, front = {}) => HOT_FRONT(front) + body;
const hotLint = (body, front = {}, opts = {}) => lintText(hotDraft(body, front), { persona: PERSONA, facts: JSON.stringify(FACTS), today: HOT_DAY, ...opts });
const factsOf = (edit = [], extra = []) => JSON.stringify([...FACTS.map((f, i) => (edit[i] ? { ...f, ...edit[i] } : f)), ...extra]); // 按序号改动某条事实（edit[i] 覆盖字段），或在末尾追加条目
const numKeyOf = v => v.toPrecision(12); // 与 lint.mjs 的登记表键同算法（buildRegistry 不导出 numKey）
// 合规热点稿的句子：数字、版本、百分比、价格、星数、日期都在事实卡里；首两字互不相同；不含任何词表命中
const HOT_SENTENCES = [
  '星河科技在 2026 年 12 月 20 日放出星河 3.5，页面写明上下文 128K。',
  '仓库当天标星 12000 star，这个数是仓库页自己列的，不是我估的。',
  '官方文档写速度提升 40%，我没在自己机器上跑过，所以只转述，不改口。',
  '免费版价格写的是 0 元，企业版按席位算，页面上没有统一的报价。',
  '我把发布页、文档和仓库页各读了一遍，三处说法能对上，才敢往下写。',
  '很多人只看热搜标题就下判断，其实把官方页面读一遍只要一杯咖啡的工夫。',
  '写这类稿子的规矩是把出处放进事实卡，正文只写站点名，一个链接都不放。',
  '文档里写的内存占用是 48GB，这个数我只照抄，不做任何换算。',
  '读者要的是能不能用、贵不贵，还有跟旧版差在哪，写清楚比堆形容词管用。',
];
/** 合规热点稿正文：11 段、每段 4 长 3 短、轮换起点，叙述性正文超过 1200 字。 */
function compliantHotBody(paras = 11) {
  const out = [];
  for (let k = 0; k < paras; k += 1) {
    const longs = [0, 1, 2, 3].map(j => HOT_SENTENCES[(k + j) % HOT_SENTENCES.length]);
    out.push(`${longs[0]}${SHORTS[0]}${longs[1]}${SHORTS[1]}${longs[2]}${SHORTS[2]}${longs[3]}`);
  }
  return out.join('\n\n');
}

// ========== A. frontmatter 与结构 ==========
test('FRONT_MISSING：没有 frontmatter 时报错', () => {
  const r = lintText('只有正文，没有头。', { persona: PERSONA });
  assert.ok(has(r, 'FRONT_MISSING'));
  assert.match(msgOf(r, 'FRONT_MISSING'), /缺少 frontmatter/);
});

test('FRONT_MISSING：缺 line 与 topic 时逐项报错，字段齐全时放行', () => {
  const bad = lint('正文。', { line: '', topic: '' });
  assert.equal(count(bad, 'FRONT_MISSING'), 2);
  assert.match(bad.errors.find(e => e.code === 'FRONT_MISSING').message, /line|topic/);
  assert.ok(!has(lint('正文。'), 'FRONT_MISSING'));
});

test('FRONT_ENUM：line / skeleton / opening / hook 越界各自报错，边界值放行', () => {
  const bad = lint('正文。', { line: 'C', skeleton: 'J7', opening: 'K0', hook: 'G7' });
  assert.equal(count(bad, 'FRONT_ENUM'), 4);
  assert.match(msgOf(bad, 'FRONT_ENUM'), /只能是/);
  assert.ok(!has(lint('正文。', { line: 'B', skeleton: 'J6', opening: 'K6', hook: 'G6' }), 'FRONT_ENUM'));
});

test('TITLE_LENGTH：1 字与 31 字报错，2 字与 30 字放行', () => {
  assert.ok(has(lint('正文。', { title: '题' }), 'TITLE_LENGTH'));
  assert.ok(has(lint('正文。', { title: '一'.repeat(31) }), 'TITLE_LENGTH'));
  assert.ok(!has(lint('正文。', { title: '标题' }), 'TITLE_LENGTH'));
  assert.ok(!has(lint('正文。', { title: '一'.repeat(30) }), 'TITLE_LENGTH'));
});

test('BODY_LENGTH：按 narrative 口径计数，过短报错、达到 1200 字放行', () => {
  assert.ok(has(lint('太短的正文。'), 'BODY_LENGTH'));
  const r = lint(compliantBody());
  assert.ok(!has(r, 'BODY_LENGTH'), `叙述性正文应达到 ${DEFAULT_CONFIG.bodyMin} 字，实际 ${r.stats.bodyChars}`);
  assert.ok(r.stats.bodyChars >= DEFAULT_CONFIG.bodyMin && r.stats.bodyChars <= DEFAULT_CONFIG.bodyMax);
});

test('DIGEST_LENGTH：121 字报错，120 字放行', () => {
  assert.ok(has(lint('正文。', { digest: '摘'.repeat(121) }), 'DIGEST_LENGTH'));
  assert.ok(!has(lint('正文。', { digest: '摘'.repeat(120) }), 'DIGEST_LENGTH'));
});

// ========== B. 标题 ==========
test('TITLE_CLICKBAIT：标题党词报错，普通标题放行', () => {
  const r = lint('正文。', { title: '震惊，这个方法太狠了' });
  assert.ok(has(r, 'TITLE_CLICKBAIT'));
  assert.match(msgOf(r, 'TITLE_CLICKBAIT'), /震惊/);
  assert.ok(!has(lint('正文。', { title: '我把习惯交给了环境' }), 'TITLE_CLICKBAIT'));
});

test('TITLE_TIME：标题含时效词报错', () => {
  assert.ok(has(lint('正文。', { title: '最新整理的习惯清单' }), 'TITLE_TIME'));
  assert.ok(!has(lint('正文。', { title: '一份习惯清单' }), 'TITLE_TIME'));
});

test('TITLE_FACT：年份、版本号、百分比、价格、N 倍分别报错', () => {
  for (const title of ['2024 年的三个决定', '升级到 v2.1 之后', '效率提升 30% 的做法', '省下 99 元的办法', '速度快 3 倍的套路']) {
    const r = lint('正文。', { title });
    assert.ok(has(r, 'TITLE_FACT'), `标题「${title}」应报 TITLE_FACT`);
  }
  assert.ok(!has(lint('正文。', { title: '我把习惯交给了环境' }), 'TITLE_FACT'));
});

// ========== C. 平台违规与导向 ==========
test('TIME_WORDS：正文时效词报错并带段号，无时效词放行', () => {
  const r = lint('做法够用。\n\n目前的做法也够用。');
  assert.ok(has(r, 'TIME_WORDS'));
  assert.match(msgOf(r, 'TIME_WORDS'), /第 2 段.*目前/);
  assert.ok(!has(lint('这种做法够用。'), 'TIME_WORDS'));
});

test('DIVERSION：导流硬词报错', () => {
  const r = lint('觉得有用就点个赞，扫码领取资料。');
  assert.ok(count(r, 'DIVERSION') >= 2);
  assert.match(msgOf(r, 'DIVERSION'), /点个赞|扫码/);
});

test('DIVERSION：引导关注的句式报错，其余「关注」只警告', () => {
  const guide = lint('关注我，每天进步一点。');
  assert.ok(has(guide, 'DIVERSION'));
  assert.ok(!whas(guide, 'DIVERSION'));
  const soft = lint('这个工具值得关注。');
  assert.ok(!has(soft, 'DIVERSION'));
  assert.ok(whas(soft, 'DIVERSION'));
  assert.match(soft.warnings[0].message, /确认不是在引导读者关注/);
});

test('DIVERSION：引导评论报错，普通「评论」不报', () => {
  assert.ok(has(lint('欢迎在评论区见。'), 'DIVERSION'));
  const r = lint('这条评论说得有道理。');
  assert.ok(!has(r, 'DIVERSION') && !whas(r, 'DIVERSION'));
});

test('POLITICS：时政敏感词报错', () => {
  assert.ok(has(lint('这件事政府和市场都很关心。'), 'POLITICS'));
  assert.ok(!has(lint('这件事大家都很关心。'), 'POLITICS'));
});

test('FINANCE_JOBS：财经与就业敏感词报错', () => {
  assert.ok(has(lint('行情不好，裁员的消息不断。'), 'FINANCE_JOBS'));
  assert.ok(!has(lint('行情不好，单子变少了。'), 'FINANCE_JOBS'));
});

test('MEDICAL：医疗词报错', () => {
  assert.ok(has(lint('这个偏方能治疗感冒。'), 'MEDICAL'));
  assert.ok(has(lint('医生给出疾病诊断。'), 'MEDICAL'));
  assert.ok(!has(lint('先做问题诊断，再做性能诊断。'), 'MEDICAL'));
  assert.ok(!has(lint('这个方法能省时间。'), 'MEDICAL'));
});

test('ABSOLUTE：绝对化表述报错', () => {
  assert.ok(has(lint('这样做永远不出错。'), 'ABSOLUTE'));
  assert.ok(!has(lint('这样做很少出错。'), 'ABSOLUTE'));
});

test('NAMED_ENTITIES：公司产品名只警告并带提醒，metadata 不误报', () => {
  const r = lint('我平时用 OpenAI 的接口。');
  assert.ok(!has(r, 'NAMED_ENTITIES'));
  assert.ok(whas(r, 'NAMED_ENTITIES'));
  assert.match(r.warnings[0].message, /确认没有对它的参数、功能、价格、表现做断言/);
  assert.ok(!whas(lint('这份 metadata 很完整。'), 'NAMED_ENTITIES'));
});

// ========== D. 零外部事实 ==========
test('URL：网址与域名报错', () => {
  assert.ok(has(lint('详见 https://example.com 或者 www.example.org。'), 'URL'));
  assert.ok(!has(lint('详见文末说明。'), 'URL'));
});

test('VERSION：版本号报错，句末数字加句点不误报', () => {
  assert.ok(has(lint('装的是 v1.2.3。'), 'VERSION'));
  assert.ok(has(lint('圆周率取 3.14。'), 'VERSION'));
  assert.ok(!has(lint('这一步需要等待 30.然后继续下一步。'), 'VERSION'));
});

test('PRICE：价格报错', () => {
  assert.ok(has(lint('一杯咖啡 30 元。'), 'PRICE'));
  assert.ok(has(lint('花了 $5。'), 'PRICE'));
  assert.ok(!has(lint('花了一点时间。'), 'PRICE'));
});

test('STARS：星标数报错，星期不误报', () => {
  assert.ok(has(lint('评分 5 星。'), 'STARS'));
  assert.ok(has(lint(' rated 4 stars。'), 'STARS'));
  assert.ok(!has(lint('星期三开会。'), 'STARS'));
});

test('PERCENT：百分比报错', () => {
  assert.ok(has(lint('完成了 80% 的工作。'), 'PERCENT'));
  assert.ok(!has(lint('完成了大半工作。'), 'PERCENT'));
});

test('DATE：年份、月日、ISO 日期报错，persona 白名单年份放行', () => {
  assert.ok(has(lint('那是 2024 年的事。'), 'DATE'));
  assert.ok(has(lint('12 月 25 日放假。'), 'DATE'));
  assert.ok(has(lint('2024-01-01 发布。'), 'DATE'));
  assert.ok(!has(lint('2018 年考证。'), 'DATE'));
});

test('MULTIPLE_CLAIM：倍数与成数宣称报错，「三件事」不误报', () => {
  assert.ok(has(lint('速度快了 3 倍。'), 'MULTIPLE_CLAIM'));
  assert.ok(has(lint('成本降了两成。'), 'MULTIPLE_CLAIM'));
  assert.ok(!has(lint('我总结了三件事。'), 'MULTIPLE_CLAIM'));
});

// ========== D23. UNREGISTERED_NUMBER ==========
test('UNREGISTERED_NUMBER：42 放行（persona 白名单）', () => {
  const r = lint('我带过 42 人的团队。');
  assert.ok(!has(r, 'UNREGISTERED_NUMBER'));
  assert.equal(r.stats.numbers.find(n => n.raw === '42')?.source, 'persona');
});

test('UNREGISTERED_NUMBER：千亿 放行（persona 白名单）', () => {
  const r = lint('这家平台年流水千亿。');
  assert.ok(!has(r, 'UNREGISTERED_NUMBER'));
  assert.equal(r.stats.numbers.find(n => n.raw === '千亿')?.value, 1e11);
});

test('UNREGISTERED_NUMBER：20亿 放行（persona 白名单）', () => {
  assert.ok(!has(lint('做过年销 20亿 的商城。'), 'UNREGISTERED_NUMBER'));
});

test('UNREGISTERED_NUMBER：864万 配 calc 后放行，算式里的操作数一并登记', () => {
  const r = lint('一百天就是 864万 秒。', { calc: '["100*86400=8640000"]' });
  assert.ok(!has(r, 'UNREGISTERED_NUMBER'), r.errors.map(e => e.message).join('\n'));
  assert.equal(r.stats.numbers.find(n => n.raw === '864万')?.source, 'calc');
  const ops = lint('一百天就是 864万 秒，算了 100 次。', { calc: '["100*86400=8640000"]' });
  assert.equal(ops.stats.numbers.find(n => n.raw === '100')?.source, 'builtin'); // 100 本来就是通识常数
  const onlyCalc = lint('假设窗口 600。', { calc: '["600*1=600"]' });
  assert.ok(!has(onlyCalc, 'UNREGISTERED_NUMBER'));
  assert.equal(onlyCalc.stats.numbers.find(n => n.raw === '600')?.source, 'calc');
});

test('UNREGISTERED_NUMBER：calc 为 ["1000-600=400"] 时，正文里的 600 与 400 都放行', () => {
  const r = lint('假设窗口 1000，提问占 600，留给回答 400。', { calc: '["1000-600=400"]' });
  assert.ok(!has(r, 'UNREGISTERED_NUMBER'), r.errors.map(e => e.message).join('\n'));
  assert.equal(r.stats.numbers.find(n => n.raw === '600')?.source, 'calc');
  assert.equal(r.stats.numbers.find(n => n.raw === '400')?.source, 'calc');
  assert.deepEqual(checkCalc('["1000-600=400"]').values, [1000, 600, 400]);
});

test('UNREGISTERED_NUMBER：calc 不成立时操作数也不登记，600 照报', () => {
  const r = lint('假设窗口 1000，提问占 600，留给回答 500。', { calc: '["1000-600=500"]' });
  assert.ok(has(r, 'CALC_MISMATCH'));
  assert.ok(has(r, 'UNREGISTERED_NUMBER'));
  assert.match(msgOf(r, 'UNREGISTERED_NUMBER'), /「600」/);
});

test('UNREGISTERED_NUMBER：37 报错并列出段号', () => {
  const r = lint('第一段没问题。\n\n服务器有 37 台。');
  assert.ok(has(r, 'UNREGISTERED_NUMBER'));
  assert.match(msgOf(r, 'UNREGISTERED_NUMBER'), /第 2 段.*「37」/);
});

test('UNREGISTERED_NUMBER：1.5 报错', () => {
  assert.ok(has(lint('花了他 1.5 小时。'), 'UNREGISTERED_NUMBER'));
});

test('UNREGISTERED_NUMBER：2024 年由 DATE 报错，不重复报未登记数字', () => {
  const r = lint('那是 2024 年的事。');
  assert.ok(has(r, 'DATE'));
  assert.ok(!has(r, 'UNREGISTERED_NUMBER'));
});

test('UNREGISTERED_NUMBER：calc 两边不等报 CALC_MISMATCH', () => {
  const r = lint('正文。', { calc: '["2+2=5"]' });
  assert.ok(has(r, 'CALC_MISMATCH'));
  assert.match(msgOf(r, 'CALC_MISMATCH'), /左边算得 4/);
});

test('UNREGISTERED_NUMBER：calc 含非法字符报 CALC_SYNTAX', () => {
  const r = lint('正文。', { calc: '["2;process.exit(1)=2"]' });
  assert.ok(has(r, 'CALC_SYNTAX'));
  assert.ok(!has(r, 'CALC_MISMATCH'));
});

test('UNREGISTERED_NUMBER：三成 报错', () => {
  assert.ok(has(lint('只有三成的人能坚持。'), 'UNREGISTERED_NUMBER'));
});

test('UNREGISTERED_NUMBER：表格与代码块里的数字不豁免', () => {
  const table = '| 项目 | 数量 |\n| --- | --- |\n| 服务器 | 37 台 |';
  const r = lint(`${table}\n\n\`\`\`\nport = 8080\n\`\`\``);
  assert.equal(count(r, 'UNREGISTERED_NUMBER'), 2);
});

test('UNREGISTERED_NUMBER：内置常数放行，stats.numbers 带登记来源', () => {
  const r = lint('一天有 24 小时，一小时 3600 秒，一共 86400 秒。');
  assert.ok(!has(r, 'UNREGISTERED_NUMBER'));
  assert.equal(r.stats.numbers.find(n => n.raw === '24')?.source, 'builtin');
  assert.deepEqual(r.stats.numbers.map(n => n.registered), [true, true, true]);
});

// ========== E. 自我重复与文风 ==========
test('SELF_REPEAT：与旧稿过于相似报错并写明文件与数值；差异大放行；不与自己比（lintFile 读旧稿）', () => {
  const root = path.join(TMP, 'root-repeat');
  const x = '我把每天要做的事写在纸上，做完一项划掉一项，晚上看一眼纸面就知道这一天花在哪里。';
  const y = '同事问我为什么不用手机记事，我说纸和笔不用充电，也不弹消息，想找哪一条扫一眼就到了。';
  fs.mkdirSync(path.join(root, '2026-12-20'), { recursive: true });
  fs.mkdirSync(path.join(root, '2026-12-21'), { recursive: true });
  fs.writeFileSync(path.join(root, 'persona.md'), PERSONA);
  fs.writeFileSync(path.join(root, '2026-12-20', 'A01.md'), draft(x));
  fs.writeFileSync(path.join(root, '2026-12-20', 'B01.md'), draft(y));
  fs.writeFileSync(path.join(root, '2026-12-21', 'A01.md'), draft(x));
  const same = lintFile(path.join(root, '2026-12-21', 'A01.md'), { root });
  assert.ok(has(same, 'SELF_REPEAT'));
  assert.match(msgOf(same, 'SELF_REPEAT'), /2026-12-20\/A01\.md/);
  assert.match(msgOf(same, 'SELF_REPEAT'), /重合率 1\.00/);
  const diff = lintFile(path.join(root, '2026-12-20', 'B01.md'), { root });
  assert.ok(!has(diff, 'SELF_REPEAT'), '与两篇旧稿都不像，且不与自己比');
});

test('AI_FLAVOR_WORDS：错误级词报错；已迁走的词不再由它报', () => {
  assert.ok(has(lint('首先，要明确目标。'), 'AI_FLAVOR_WORDS'));
  const r = lint('这个平台为业务赋能，底层逻辑是数据。');
  assert.ok(has(r, 'BANNED_WORDS') && has(r, 'AI_VOCAB'));
  assert.ok(!has(r, 'AI_FLAVOR_WORDS'));
});

test('SELF_REPEAT：同目录的 *.redline.md 盲测报告不算旧稿，引用原句也不会误报与自己重复', () => {
  const root = path.join(TMP, 'root-redline');
  const x = '我把每天要做的事写在纸上，做完一项划掉一项，晚上看一眼纸面就知道这一天花在哪里。';
  const dir = path.join(root, '2026-12-21');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(root, 'persona.md'), PERSONA);
  fs.writeFileSync(path.join(dir, 'A01.md'), draft(x));
  fs.writeFileSync(path.join(dir, 'A01.redline.md'), `# 盲测报告\n\n引用原句：${x}${x}\n`);
  const ctx = loadContext(root, path.join(dir, 'A01.md'));
  assert.deepEqual(ctx.oldDrafts, []);
  const r = lintFile(path.join(dir, 'A01.md'), { root });
  assert.ok(!has(r, 'SELF_REPEAT'));
  assert.equal(r.oldDraftCount, 0);
});

test('PARALLELISM：连续三句同头警告，两句不报', () => {
  assert.ok(whas(lint('我们先看第一点。我们再看第二点。我们最后看第三点。'), 'PARALLELISM'));
  assert.ok(!whas(lint('我们先看第一点。我们再看第二点。'), 'PARALLELISM'));
});

test('LONG_PARAGRAPH：超 150 警告，超 250 错误，100 字放行', () => {
  assert.ok(whas(lint('字'.repeat(160)), 'LONG_PARAGRAPH'));
  assert.ok(!has(lint('字'.repeat(160)), 'LONG_PARAGRAPH'));
  assert.ok(has(lint('字'.repeat(260)), 'LONG_PARAGRAPH'));
  assert.ok(!whas(lint('字'.repeat(100)), 'LONG_PARAGRAPH'));
});

test('IMAGE：图片语法报错', () => {
  assert.ok(has(lint('看图：![示意图](a.png)'), 'IMAGE'));
  assert.ok(!has(lint('看文字说明。'), 'IMAGE'));
});

// ========== F. 去 AI 味 ==========
test('BANNED_WORDS：禁词报错，普通表达放行', () => {
  assert.ok(has(lint('这样流程就形成了闭环。'), 'BANNED_WORDS'));
  assert.ok(has(lint('这是一篇纯干货。'), 'BANNED_WORDS'));
  assert.ok(!has(lint('这个环闭合了。'), 'BANNED_WORDS'));
});

test('HYPE：夸大宣称词报错', () => {
  assert.ok(has(lint('这个效果堪称神器。'), 'HYPE'));
  assert.ok(has(lint('这是一次革命性的升级。'), 'HYPE'));
  assert.ok(!has(lint('这个效果很好。'), 'HYPE'));
});

test('FAKE_ATTRIBUTION：模糊归因报错', () => {
  assert.ok(has(lint('专家认为这样更好。'), 'FAKE_ATTRIBUTION'));
  assert.ok(!has(lint('我认为这样更好。'), 'FAKE_ATTRIBUTION'));
});

test('AI_VOCAB：AI 词汇报错（含并入的 底层逻辑/助力/全方位/多维度/一站式）', () => {
  assert.ok(has(lint('此外还有一点。'), 'AI_VOCAB'));
  for (const w of ['底层逻辑', '助力', '全方位', '多维度', '一站式']) {
    assert.ok(has(lint(`这里的${w}很清楚。`), 'AI_VOCAB'), w);
  }
  assert.ok(!has(lint('另外还有一点。'), 'AI_VOCAB'));
});

test('NEGATION_PARALLEL：否定式排比报错', () => {
  assert.ok(has(lint('这不仅是一个工具，而且是一种习惯。'), 'NEGATION_PARALLEL'));
  assert.ok(has(lint('这不仅仅是一次更新。'), 'NEGATION_PARALLEL'));
  assert.ok(!has(lint('这是一个工具，也是一种习惯。'), 'NEGATION_PARALLEL'));
});

test('HOLLOW_ENDING：结尾 200 字内的收束语报错，开头出现不报；与 AI_FLAVOR_WORDS 不重复', () => {
  assert.ok(has(lint(`${compliantBody()}\n\n总之，这样做就对了。`), 'HOLLOW_ENDING'));
  assert.ok(!has(lint(`总之，先说结论。\n\n${compliantBody()}`), 'HOLLOW_ENDING'));
  const dup = lint(`${compliantBody()}\n\n让我们一起动手。`);
  assert.ok(has(dup, 'AI_FLAVOR_WORDS'));
  assert.ok(!has(dup, 'HOLLOW_ENDING'));
});

test('禁词与 AI 味词重叠时同一处只报一条', () => {
  const a = lint('综上所述，这样可以。');
  assert.equal(codes(a).filter(c => c === 'BANNED_WORDS' || c === 'AI_FLAVOR_WORDS').length, 1);
  assert.ok(has(a, 'AI_FLAVOR_WORDS'));
  const b = lint('值得注意的是，这样可以。');
  assert.equal(codes(b).filter(c => c === 'BANNED_WORDS' || c === 'AI_FLAVOR_WORDS').length, 1);
  assert.ok(has(b, 'BANNED_WORDS'));
});

test('SEMICOLON：叙述性段落里的中文分号报错，代码块里的不报', () => {
  assert.ok(has(lint('先做A；再做B。'), 'SEMICOLON'));
  assert.ok(!has(lint('先做A，再做B。'), 'SEMICOLON'));
  assert.ok(!has(lint('```\nif (a) { b(); }；\n```'), 'SEMICOLON'));
});

test('CHAT_RESIDUE：聊天残留报错', () => {
  assert.ok(has(lint('好问题，下面展开。'), 'CHAT_RESIDUE'));
  assert.ok(!has(lint('问题很好，下面展开。'), 'CHAT_RESIDUE'));
});

test('破折号：超过 3 次报 DASH_OVERUSE，1~3 次只给 DASH 警告，0 次不报', () => {
  const over = lint('一—二—三—四—五。');
  assert.ok(has(over, 'DASH_OVERUSE'));
  assert.match(msgOf(over, 'DASH_OVERUSE'), /4 次/);
  assert.ok(!whas(over, 'DASH'));
  const few = lint('一—二——三。');
  assert.ok(!has(few, 'DASH_OVERUSE'));
  assert.ok(whas(few, 'DASH'));
  const none = lint('一，二，三。');
  assert.ok(!has(none, 'DASH_OVERUSE') && !whas(none, 'DASH'));
});

test('THREE_PART_LIST：恰好三项的列举达到 5 处警告，4 处或四项列举不报', () => {
  const many = lint(Array.from({ length: 5 }, () => '包括甲、乙、丙三类。').join('\n\n'));
  assert.ok(whas(many, 'THREE_PART_LIST'));
  assert.match(many.warnings[0].message, /三段式列举偏多，改成两项或四项/);
  assert.ok(!whas(lint(Array.from({ length: 4 }, () => '包括甲、乙、丙三类。').join('\n\n')), 'THREE_PART_LIST'));
  assert.ok(!whas(lint(Array.from({ length: 5 }, () => '包括甲、乙、丙、丁四类。').join('\n\n')), 'THREE_PART_LIST'));
});

test('BOLD_IN_PARAGRAPH：行内加粗达到 4 处警告，加粗小标题与 3 处不报', () => {
  assert.ok(whas(lint('这里有 **一处** 加粗，还有 **第二处**，再来 **第三处**，最后 **第四处**。'), 'BOLD_IN_PARAGRAPH'));
  assert.ok(!whas(lint('**第一点**\n\n**第二点**\n\n**第三点**\n\n**第四点**'), 'BOLD_IN_PARAGRAPH'));
  assert.ok(!whas(lint('这里有 **一处**，还有 **第二处**，再来 **第三处**。'), 'BOLD_IN_PARAGRAPH'));
});

test('COLON_LIST_ITEM：列表项以加粗冒号开头警告，普通列表不报', () => {
  const r = lint('- **用户体验：** 变好了\n- **性能:** 变快了');
  assert.ok(whas(r, 'COLON_LIST_ITEM'));
  assert.match(r.warnings[0].message, /2 个列表项/);
  assert.ok(!whas(lint('- 用户体验变好了\n- 性能变快了'), 'COLON_LIST_ITEM'));
});

test('FALSE_RANGE：「从…到…」式范围警告，短范围不报', () => {
  assert.ok(whas(lint('从孩子到老人都在用。'), 'FALSE_RANGE'));
  assert.ok(!whas(lint('从小到大都这样。'), 'FALSE_RANGE'));
});

test('OVERQUALIFY：过度限定报错', () => {
  assert.ok(has(lint('在某种程度上是对的。'), 'OVERQUALIFY'));
  assert.ok(!has(lint('在多数情况下是对的。'), 'OVERQUALIFY'));
});

test('ENDING_APHORISM：最后一段不足 60 字且命中金句句式警告，长结尾不报', () => {
  const r = lint(`${compliantBody()}\n\n这不是终点，而是起点。`);
  assert.ok(whas(r, 'ENDING_APHORISM'));
  assert.match(r.warnings[0].message, /结尾疑似定位金句/);
  assert.ok(!whas(lint(compliantBody()), 'ENDING_APHORISM'));
  assert.ok(!whas(lint(`${compliantBody()}\n\n明天开始做。`), 'ENDING_APHORISM'));
});

test('SENTENCE_RHYTHM：连续三句长度相近且都超 15 字警告，长短交错不报', () => {
  const a = '这一步做完之后再把结果写进日志里留底。';
  const b = '下一步要把日志里的错误逐条挑出来看。';
  const c = '最后把挑出来的错误按严重程度排个序。';
  assert.ok(whas(lint(a + b + c), 'SENTENCE_RHYTHM'));
  assert.ok(!whas(lint(`${a}${b}再看。`), 'SENTENCE_RHYTHM'));
});

test('去 AI 味各项不查表格与代码块', () => {
  const r = lint('| 词 | 说明 |\n| --- | --- |\n| 赋能 | 禁词 |\n\n```\n总之；不仅—\n```');
  for (const code of ['BANNED_WORDS', 'HOLLOW_ENDING', 'SEMICOLON', 'DASH_OVERUSE', 'NEGATION_PARALLEL']) {
    assert.ok(!has(r, code) && !whas(r, code), code);
  }
});

// ========== 头条平台约束（lib/platform）==========
test('头条平台约束：补充报出富排版块与脚注，不与本脚本规则重复', () => {
  const r = lint('::: tip\n内容\n:::\n\n正文里有脚注[^1]。');
  assert.ok(has(r, 'PLATFORM_CONSTRAINT'));
  const dup = lint('觉得有用就扫码。微信号在主页。');
  const platform = dup.errors.concat(dup.warnings).filter(f => f.code === 'PLATFORM_CONSTRAINT').map(f => f.message);
  assert.ok(!platform.some(m => /「扫码」/.test(m)), '扫码 已由 DIVERSION 报，不再重复');
  assert.ok(platform.some(m => /微信号/.test(m)), '微信号 本脚本没覆盖，由平台约束补报');
});

// ========== 纯函数：口径库 ==========
test('lib/text：narrative / body8Overlap / longestCommon / overlapMetrics 与原实现口径一致', () => {
  assert.equal(narrative('## 标题\n\n这是一段正文，含标点。`code` 和 [链接](https://x.com) 。\n\n| a | b |\n|---|---|\n| 1 | 2 |'), '这是一段正文含标点和链接'); // 行内代码整段剔除，链接只留文字
  assert.equal(narrative('---\ntitle: 头\n---\n正文。'), '正文');
  assert.equal(body8Overlap('abcdefgh', 'abcdefgh'), 1);
  assert.equal(body8Overlap('abcdefgh', 'zzzzzzzz'), 0);
  assert.equal(body8Overlap('abc', 'abc'), null);
  assert.equal(longestCommon('一二三四五', '三四五六七'), 3);
  assert.equal(longestCommon('一二三四五', '六七八九十'), 0);
  const long = '一二三四五六七八九十'.repeat(30);
  const m = overlapMetrics(`---\ntitle: 旧\n---\n${long}`, `---\ntitle: 新\n---\n${long}`);
  assert.equal(m.body8_overlap, 1);
  assert.equal(m.lcs_len, 300);
  const other = overlapMetrics(long, '完全不同的内容');
  assert.equal(other.body8_overlap, 0);
  assert.ok(other.lcs_len <= 2);
});

test('lib/platform：checkVariant 标题区间、正文下限、导流禁词，rules 可覆盖', () => {
  const md = draft('正文。');
  const base = checkVariant('toutiao', md, {});
  assert.ok(base.errors.some(e => /不足 300 字/.test(e)));
  assert.deepEqual(base.warnings, []);
  const relaxed = checkVariant('toutiao', md, { rules: { bodyMin: 2 } });
  assert.deepEqual(relaxed.errors, []);
  const titled = checkVariant('toutiao', draft('正文。', { title: '一'.repeat(12) }), { rules: { titleMax: 10 } });
  assert.ok(titled.errors.some(e => /要求 2~10 字/.test(e)));
  const banned = checkVariant('toutiao', draft('加微信领资料。'), {});
  assert.ok(banned.errors.some(e => /导流到微信/.test(e)));
  assert.throws(() => checkVariant('weibo', md, {}), /未知平台/);
});

// ========== 纯函数：lint.mjs ==========
test('parseFrontmatter：解析每行 key: value，缺块时 hasFront 为 false', () => {
  const r = parseFrontmatter('---\ntitle: 标题\ncalc: ["1*2=2"]\n---\n正文');
  assert.equal(r.hasFront, true);
  assert.equal(r.meta.title, '标题');
  assert.equal(r.meta.calc, '["1*2=2"]');
  assert.equal(r.body, '正文');
  assert.equal(parseFrontmatter('正文').hasFront, false);
});

test('splitBlocks / buildProse：代码块整体一段，表格与代码在叙述性正文里被等长抹白', () => {
  const body = '第一段。\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n```\n代码\n\n还是代码\n```\n\n末尾有 `行内代码` 结束。';
  const blocks = splitBlocks(body);
  assert.equal(blocks.length, 4);
  assert.equal(blocks[1].table, true);
  assert.equal(blocks[2].code, true);
  const prose = buildProse(body, blocks);
  assert.equal(prose.length, body.length, '等长抹白，偏移量不变');
  assert.ok(!/代码/.test(prose));
  assert.ok(prose.startsWith('第一段。'));
});

test('extractNumbers / parseQuantity / cnToInt：阿拉伯数字、量级写法、中文数字换算', () => {
  assert.deepEqual(extractNumbers('864万 1.5 千亿 三成 20亿 1,000 上亿').map(n => n.value), [8640000, 1.5, 1e11, 0.3, 2e9, 1000, 1e8]);
  assert.equal(parseQuantity('20亿'), 2e9);
  assert.equal(parseQuantity('千亿'), 1e11);
  assert.equal(parseQuantity('abc'), NaN);
  assert.equal(cnToInt('千'), 1000);
  assert.equal(cnToInt('二十'), 20);
  assert.equal(cnToInt('三十五'), 35);
  assert.equal(cnToInt('十'), 10);
  assert.equal(cnToInt('两'), 2);
  assert.ok(Number.isNaN(cnToInt('二三')));
  assert.deepEqual(parsePersonaNumbers('```numbers\n42  # 带过\n千亿\n// 注释\n```').map(p => p.raw), ['42', '千亿']);
  const example = fs.readFileSync(path.join(SKILL_DIR, 'templates', 'persona.example.md'), 'utf8');
  assert.deepEqual(parsePersonaNumbers(example).map(p => p.raw), ['12', '8'], '模板 persona.example.md 的 numbers 块能被解析');
});

test('通识常数表与 references/rules.md 第 3 节一致', () => {
  const rules = fs.readFileSync(path.join(SKILL_DIR, 'references', 'rules.md'), 'utf8');
  const line = rules.split('\n').find(l => l.includes('通识常数（机检内置：')) ?? '';
  const listed = ((line.split('以及')[1] || '').match(/\d+/g) || []).map(Number); // 「以及」后面才是 10 以上的常数
  assert.ok(listed.length > 10, '应能从 rules.md 第 3 节读到常数表');
  const beyondTen = BUILTIN_NUMBERS.filter(n => n > 10);
  assert.deepEqual(beyondTen, listed, '10 以上的常数逐个一致');
  assert.match(line.split('以及')[0], /10 以内/);
  for (let n = 0; n <= 10; n += 1) assert.ok(BUILTIN_NUMBERS.includes(n));
});

test('buildRegistry / checkNumbers：四类来源登记，未登记的按原文汇总段号', () => {
  const reg = buildRegistry(parsePersonaNumbers(PERSONA), [8640000]);
  assert.equal(reg.get('8640000.00000'.slice(0, 12))?.source, undefined); // 键按 toPrecision(12)，随手拼的键查不到
  const body = '第 37 台。\n\n又是 37 台和 864万 秒、42 人。';
  const blocks = splitBlocks(body);
  const { errors, numbers } = checkNumbers(body, { blocks, registry: reg });
  assert.equal(errors.filter(e => e.code === 'UNREGISTERED_NUMBER').length, 1);
  assert.match(errors.find(e => e.code === 'UNREGISTERED_NUMBER').message, /第 1、2 段.*「37」/);
  assert.equal(numbers.find(n => n.raw === '864万')?.source, 'calc');
  assert.equal(numbers.find(n => n.raw === '42')?.source, 'persona');
});

test('evalCalc：括号、乘除、÷、小数；操作数按出现顺序收集；不执行代码，非法算式报错', () => {
  assert.equal(evalCalc('(2+3)*4'), 20);
  assert.equal(evalCalc('10÷4'), 2.5);
  assert.equal(evalCalc('100*86400'), 8640000);
  assert.equal(evalCalc('-3+5'), 2);
  assert.deepEqual(evalCalcDetail('1000-600'), { value: 400, operands: [1000, 600] });
  assert.deepEqual(evalCalcDetail('(2+3)*4').operands, [2, 3, 4]);
  for (const bad of ['2;process.exit(1)', '2**10', '1e3', '(2+3', '5/0', '2 3', 'process.exit(1)', '']) {
    assert.throws(() => evalCalc(bad), undefined, bad);
  }
  assert.equal(checkCalc('["(2+3)*4=20","10÷4=2.5"]').errors.length, 0);
  assert.equal(checkCalc('["2+2"]').errors[0].code, 'CALC_SYNTAX');
  assert.equal(checkCalc('not json').errors[0].code, 'CALC_SYNTAX');
  assert.equal(checkCalc('{"a":1}').errors[0].code, 'CALC_SYNTAX');
});

// ========== 轨道目录定位与 config.json ==========
test('findTrackRoot：向上找第一个含 persona.md 的目录，找不到为 null', () => {
  const root = path.join(TMP, 'root-find');
  const deep = path.join(root, '2026-12-21', 'sub');
  fs.mkdirSync(deep, { recursive: true });
  assert.equal(findTrackRoot(deep), null);
  fs.writeFileSync(path.join(root, 'persona.md'), PERSONA);
  assert.equal(findTrackRoot(deep), root);
  assert.equal(findTrackRoot(root), root);
});

test('loadConfig：缺省用默认值；config.json 只取四个篇幅键；不合法抛错', () => {
  assert.deepEqual(loadConfig(path.join(TMP, 'no-such-dir')), { ...DEFAULT_CONFIG, source: '' });
  const root = makeRoot('root-config', { titleMin: 4, titleMax: 12, bodyMin: 300, bodyMax: 900, perLine: { A: 2 } });
  const c = loadConfig(root);
  assert.deepEqual(c, { titleMin: 4, titleMax: 12, bodyMin: 300, bodyMax: 900, source: path.join(root, 'config.json') });
  assert.deepEqual(loadConfig(makeRoot('root-config-partial', { titleMax: 10 })), { ...DEFAULT_CONFIG, titleMax: 10, source: path.join(TMP, 'root-config-partial', 'config.json') });
  const bad1 = path.join(TMP, 'root-config-bad1');
  fs.mkdirSync(bad1, { recursive: true });
  fs.writeFileSync(path.join(bad1, 'config.json'), '{ titleMax: 10 ');
  assert.throws(() => loadConfig(bad1), /不是合法 JSON/);
  const bad2 = makeRoot('root-config-bad2', { titleMin: 30, titleMax: 2 });
  assert.throws(() => loadConfig(bad2), /titleMin 不能大于 titleMax/);
  const bad3 = makeRoot('root-config-bad3', { bodyMin: 'many' });
  assert.throws(() => loadConfig(bad3), /bodyMin 必须是非负整数/);
});

test('lintText 以 config 为准：标题与正文区间跟着 config.json 变', () => {
  const r = lint(compliantBody(), { title: '一'.repeat(12) }, { config: { titleMax: 10, bodyMax: 1500 } });
  assert.ok(!has(r, 'BODY_LENGTH'));
  assert.ok(has(r, 'TITLE_LENGTH'));
  assert.match(msgOf(r, 'TITLE_LENGTH'), /要求 2~10 字/);
  const short = lint(compliantBody(), {}, { config: { bodyMax: 1000 } });
  assert.ok(has(short, 'BODY_LENGTH'));
  assert.match(msgOf(short, 'BODY_LENGTH'), /要求 1200~1000 字|要求 \d+~1000 字/);
});

test('lintFile：不传 root 时自动向上定位；缺 persona 的显式 root 给警告', () => {
  const root = makeRoot('root-lintfile');
  const file = path.join(root, '2026-12-21', 'A01.md');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, draft('我带过 42 人。'));
  const r = lintFile(file);
  assert.equal(r.root, root);
  assert.ok(!has(r, 'UNREGISTERED_NUMBER'));
  assert.equal(r.oldDraftCount, 0, '被检文件自身不算旧稿');
  const bare = path.join(TMP, 'root-nopersona');
  fs.mkdirSync(bare, { recursive: true });
  fs.writeFileSync(path.join(bare, 'x.md'), draft('我带过 42 人。'));
  const warned = lintFile(path.join(bare, 'x.md'), { root: bare });
  assert.ok(whas(warned, 'PERSONA_MISSING'));
  assert.ok(has(warned, 'UNREGISTERED_NUMBER'));
  assert.throws(() => lintFile(path.join(bare, 'x.md')), /--root/);
});

// ========== 人读报告与命令行 ==========
test('formatReport：人读报告含轨道目录、统计行、逐条问题与结论', () => {
  const r = lintText(draft('正文。', { title: '震惊' }), { persona: PERSONA, root: path.join(TMP, 'x'), config: { ...DEFAULT_CONFIG, source: '' } });
  r.root = path.join(TMP, 'x');
  r.config = { ...DEFAULT_CONFIG, source: '' };
  const s = formatReport(r);
  assert.match(s, /常青稿机检/);
  assert.match(s, /轨道目录：.*默认/);
  assert.match(s, /标题 2 字｜叙述性正文 \d+ 字｜1 段/);
  assert.match(s, /\[TITLE_CLICKBAIT\]/);
  assert.match(s, /结论：不通过/);
});

test('命令行：无参数、文件不存在、找不到轨道目录、config 不合法 都是退出码 2', () => {
  const noArg = run([]);
  assert.equal(noArg.status, 2);
  assert.match(noArg.stderr, /用法/);
  const missing = run([path.join(TMP, '不存在.md')]);
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /找不到稿件文件/);
  const orphan = path.join(TMP, 'orphan');
  fs.mkdirSync(orphan, { recursive: true });
  fs.writeFileSync(path.join(orphan, 'A01.md'), draft('正文。'));
  const noRoot = run([path.join(orphan, 'A01.md')]);
  assert.equal(noRoot.status, 2);
  assert.match(noRoot.stderr, /没有找到含 persona\.md 的轨道目录/);
  assert.match(noRoot.stderr, /--root/);
  const badCfg = makeRoot('root-cli-badcfg', { titleMin: 30, titleMax: 2 });
  fs.writeFileSync(path.join(badCfg, 'A01.md'), draft('正文。'));
  const cfg = run([path.join(badCfg, 'A01.md')]);
  assert.equal(cfg.status, 2);
  assert.match(cfg.stderr, /titleMin 不能大于 titleMax/);
});

test('命令行：合规样稿不带 --root 自动定位轨道目录，退出码 0，--json 结构正确', () => {
  const root = makeRoot('root-cli-ok');
  const file = path.join(root, '2026-12-21', 'A01.md');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, draft(compliantBody()));
  const human = run([file], path.dirname(file));
  assert.equal(human.status, 0, human.stdout + human.stderr);
  assert.match(human.stdout, /结论：通过（0 项错误，0 项警告）/);
  assert.match(human.stdout, new RegExp(`轨道目录：${root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  const r = run([file, '--json']);
  assert.equal(r.status, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  assert.equal(j.ok, true);
  assert.deepEqual(j.errors, []);
  assert.deepEqual(j.warnings, []);
  assert.deepEqual(Object.keys(j.stats).sort(), ['bodyChars', 'numbers', 'paragraphCount', 'titleLength']);
  assert.equal(j.stats.titleLength, 7);
  assert.ok(j.stats.bodyChars >= DEFAULT_CONFIG.bodyMin);
  assert.ok(Array.isArray(j.stats.numbers));
});

test('命令行：config.json 的篇幅参数生效；--root 显式指定也可以', () => {
  const root = makeRoot('root-cli-config', { titleMax: 5 });
  const file = path.join(root, '2026-12-21', 'A01.md');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, draft(compliantBody()));
  const r = run([file, '--root', root, '--json'], TMP);
  assert.equal(r.status, 1);
  const j = JSON.parse(r.stdout);
  assert.ok(j.errors.some(e => e.code === 'TITLE_LENGTH' && /2~5 字/.test(e.message)));
});

test('命令行：有问题稿件退出码 1，错误项含 code 与中文 message', () => {
  const root = makeRoot('root-cli-bad');
  const file = path.join(root, '2026-12-21', 'B01.md');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, draft('觉得有用就点个赞。'));
  const human = run([file, '--root', root]);
  assert.equal(human.status, 1);
  assert.match(human.stdout, /结论：不通过/);
  const r = run([file, '--root', root, '--json']);
  assert.equal(r.status, 1);
  const j = JSON.parse(r.stdout);
  assert.equal(j.ok, false);
  assert.ok(j.errors.some(e => e.code === 'DIVERSION' && /第 1 段/.test(e.message)));
  assert.ok(j.errors.every(e => typeof e.code === 'string' && typeof e.message === 'string'));
});

// ========== 热点稿（line 为 H）：纯函数 ==========
test('纯函数 parseIsoDate / collectDates：日期归一化成「M月D日」与「YYYY年M月D日」，去空格不补零，越界日期不收', () => {
  assert.deepEqual(parseIsoDate('2026-12-20'), { y: 2026, m: 12, d: 20 });
  assert.deepEqual(parseIsoDate(' 2024-02-29 '), { y: 2024, m: 2, d: 29 });
  for (const bad of ['2026-02-30', '2026-13-01', '20261220', '2026/12/20', '2026-1-5', '2026-12-20T00:00:00', '', 'abc', null]) assert.equal(parseIsoDate(bad), null, String(bad));
  const c = collectDates('星河于 2026 年 12 月 20 日发布；文档 12 月 05 日更新；日志 2026-12-19；回顾 2024 年，提到 13 月 40 日');
  assert.deepEqual([...c.dates].sort(), ['12月19日', '12月20日', '12月5日', '2026年12月19日', '2026年12月20日'].sort()); // 「12 月 05 日」没有年份，只有 M月D日 一种写法
  assert.deepEqual([...c.years].sort(), [2024, 2026]);
  assert.deepEqual(collectDates(''), { dates: new Set(), years: new Set() });
});

test('纯函数 versionInFacts：去空格、不区分大小写、前导 v 两边都认；2.0 不被 2.0.1 放行，前后紧挨数字或小数点不算', () => {
  const norm = s => s.replace(/\s+/g, '').toLowerCase();
  const t = norm('发布 V2.1 与 1.2.3，另有 10.2.1 和 3.5，版本 2.0.1');
  assert.ok(versionInFacts('v2.1', t));
  assert.ok(versionInFacts('2.1', t));
  assert.ok(versionInFacts('V 2.1', t));
  assert.ok(versionInFacts('1.2.3', t));
  assert.ok(versionInFacts('3.5', t));
  assert.ok(versionInFacts('2.0.1', t));
  assert.ok(!versionInFacts('2.0', t), '事实卡是 2.0.1，正文写 2.0 不算找到');
  assert.ok(!versionInFacts('1.2', t));
  assert.ok(!versionInFacts('0.2.1', t), '前面紧挨小数点不算');
  assert.ok(!versionInFacts('4.0', t));
  assert.ok(!versionInFacts('', t));
});

test('纯函数 checkFacts：合法事实卡无错误，登记 text 与 date 字段里的数字、日期、年份；重复 url 与重复 id 不算错', () => {
  const r = checkFacts(JSON.stringify([...FACTS, { ...FACTS[0], id: 'f1' }]));
  assert.deepEqual(r.errors, []);
  assert.equal(r.parsed, true);
  assert.equal(r.count, 4);
  assert.deepEqual(new Set(r.numbers.map(n => n.value)), new Set([2026, 12, 20, 3.5, 128, 0, 12000, 1, 40, 48, 19]));
  assert.ok([...r.numKeys].map(Number).includes(3.5));
  assert.deepEqual(r.dates, new Set(['12月20日', '2026年12月20日', '12月19日', '2026年12月19日']));
  assert.deepEqual(r.years, new Set([2026]));
  assert.deepEqual(r.dateIsos, ['2026-12-19', '2026-12-20', '2026-12-20', '2026-12-20']);
  assert.equal(r.latest, '2026-12-20');
  assert.match(r.textNorm, /星河3\.5，官方/);
});

test('纯函数 checkFacts：事实卡 text 里的千分位数字按去逗号后的完整数值登记一次，不拆开', () => {
  const r = checkFacts(JSON.stringify([{ id: 'a', text: '下载量 1,048,576 次，装机 12,000 台', url: 'https://a.example.com', site: '甲站', date: '2026-12-20', kind: 'official' }]));
  const vals = r.numbers.map(n => n.value);
  assert.deepEqual(vals.slice(0, 2), [1048576, 12000], `应只登记两个完整数值，实际 ${vals.join(',')}`);
  assert.ok(!vals.includes(1048) && !vals.includes(576) && !vals.includes(1) && !vals.includes(48), '不应出现拆开后的碎片');
  assert.deepEqual(extractNumbers('下载量 1,048,576 次。').map(n => n.value), [1048576], '正文用的是同一套抽取函数');
});

test('纯函数 checkFacts：JSON 语法错与非数组报 FACTS_INVALID_JSON；字段缺失、非 https、日期非法、非对象报 FACTS_ENTRY_INVALID 并写明第几条', () => {
  assert.equal(checkFacts('{ "a": 1 ').errors[0].code, 'FACTS_INVALID_JSON');
  assert.equal(checkFacts('{"a":1}').errors[0].code, 'FACTS_INVALID_JSON');
  assert.equal(checkFacts('"x"').errors[0].code, 'FACTS_INVALID_JSON');
  assert.equal(checkFacts('').errors[0].code, 'FACTS_INVALID_JSON');
  assert.equal(checkFacts('[]').count, 0, '空数组算解析成功，条数为 0');
  const bad = checkFacts(JSON.stringify([
    { id: 'a', text: '甲', url: 'http://example.com/a', site: '甲站', date: '2026-02-30', kind: 'official' },
    'not an object',
    { id: 'c', url: 'https://example.com/c', date: '2026-12-20', kind: 'official' },
    { id: 'd', text: '丁', url: 'https://example.com/d', site: '丁站', date: '2026-12-21', kind: 'media' },
  ]));
  const msgs = bad.errors.map(e => `${e.code}: ${e.message}`);
  assert.ok(msgs.some(m => m.startsWith('FACTS_ENTRY_INVALID: 事实卡第 1 条') && /url.*不是 https:\/\/ 开头/.test(m) && /date.*不是 YYYY-MM-DD/.test(m)), msgs.join('\n'));
  assert.ok(msgs.some(m => /第 2 条不是 JSON 对象/.test(m)), msgs.join('\n'));
  assert.ok(msgs.some(m => /第 3 条：缺 text；缺 site/.test(m)), msgs.join('\n'));
  assert.ok(msgs.some(m => m.startsWith('FACTS_NOT_OFFICIAL: 事实卡第 4 条') && /media/.test(m)), msgs.join('\n'));
  assert.equal(bad.parsed, true);
  assert.equal(bad.count, 4);
  assert.equal(bad.latest, '2026-12-21');
});

test('纯函数 parseHot / factsFreshness / articleDate：hot 段默认值与校验；时效窗口两端都含；目录名不是日期时取今天', () => {
  assert.deepEqual(parseHot(undefined), { ...DEFAULT_HOT, categories: [...DEFAULT_HOT.categories] });
  assert.deepEqual(parseHot(null), { ...DEFAULT_HOT, categories: [...DEFAULT_HOT.categories] });
  assert.deepEqual(parseHot({ minFacts: 2, categories: [' 开源仓库 '] }), { ...DEFAULT_HOT, minFacts: 2, categories: ['开源仓库'] });
  assert.deepEqual(parseHot({ categories: [] }).categories, []);
  assert.throws(() => parseHot({ freshDays: '7' }), /freshDays 必须是非负整数/);
  assert.throws(() => parseHot({ minFacts: -1 }), /minFacts 必须是非负整数/);
  assert.throws(() => parseHot({ categories: 'AI' }), /categories 必须是字符串数组/);
  assert.throws(() => parseHot({ categories: ['AI', ''] }), /categories 必须是字符串数组/);
  assert.throws(() => parseHot([1]), /必须是一个 JSON 对象/);
  const f = factsFreshness(['2026-12-14', '2026-12-20'], '2026-12-21', 7);
  assert.equal(f.ok, true);
  assert.equal(f.windowStart, '2026-12-14');
  assert.equal(f.windowEnd, '2026-12-21');
  assert.equal(f.latest, '2026-12-20');
  assert.equal(factsFreshness(['2026-12-14'], '2026-12-21', 7).ok, true, '窗口起点当天算新鲜');
  assert.equal(factsFreshness(['2026-12-13'], '2026-12-21', 7).ok, false, '起点前一天就过期');
  assert.equal(factsFreshness([], '2026-12-21', 7).ok, false);
  assert.equal(factsFreshness(['2026-12-22'], '2026-12-21', 7).ok, false, '晚于稿件日期的事实不算落在窗口内');
  assert.equal(factsFreshness(['2026-12-21'], 'bad-date', 7).ok, false);
  assert.deepEqual(articleDate(path.join('r', '2026-12-21', 'x.md'), '2027-01-01'), { iso: '2026-12-21', fallback: false });
  assert.deepEqual(articleDate(path.join('r', 'drafts', 'x.md'), '2027-01-01'), { iso: '2027-01-01', fallback: true });
  assert.deepEqual(articleDate('', '2027-01-01'), { iso: '2027-01-01', fallback: true });
});

// ========== 热点稿（line 为 H）：lintText ==========
test('热点稿正例：合规热点稿 0 错误，stats.factsCount=3，事实卡数字的登记来源为 facts', () => {
  const r = hotLint(compliantHotBody());
  assert.equal(r.errors.length, 0, r.errors.map(e => e.message).join('\n'));
  assert.equal(r.warnings.length, 0, r.warnings.map(w => w.message).join('\n'));
  assert.equal(r.ok, true);
  assert.equal(r.line, 'H');
  assert.equal(r.stats.factsCount, 3);
  assert.ok(r.stats.bodyChars >= DEFAULT_CONFIG.bodyMin && r.stats.bodyChars <= DEFAULT_CONFIG.bodyMax, `叙述性正文 ${r.stats.bodyChars} 字`);
  assert.equal(r.stats.numbers.find(n => n.raw === '12000')?.source, 'facts');
  assert.equal(r.stats.numbers.find(n => n.raw === '48')?.source, 'facts');
  assert.equal(r.stats.numbers.find(n => n.raw === '3.5')?.source, 'facts');
  for (const code of ['VERSION', 'PERCENT', 'PRICE', 'STARS', 'MULTIPLE_CLAIM', 'DATE', 'UNREGISTERED_DATE', 'UNREGISTERED_NUMBER', 'TIME_WORDS', 'TITLE_TIME', 'TITLE_FACT', 'NAMED_ENTITIES']) {
    assert.ok(!has(r, code) && !whas(r, code), `不应报 ${code}`);
  }
});

test('HOT_META_MISSING：缺 subject / category / heat 各报一条，空值也算缺；热点稿不要求 topic / skeleton / opening / hook / digest，title 照旧必填', () => {
  const r = hotLint('正文。', { subject: undefined, category: '', heat: undefined });
  assert.equal(count(r, 'HOT_META_MISSING'), 3);
  for (const k of ['subject', 'category', 'heat']) assert.ok(r.errors.some(e => e.code === 'HOT_META_MISSING' && e.message.includes(k)), k);
  assert.ok(!has(r, 'FRONT_MISSING'), r.errors.map(e => e.message).join('\n'));
  const ok = hotLint('正文。', { topic: undefined, skeleton: undefined, opening: undefined, hook: undefined, digest: undefined });
  for (const code of ['HOT_META_MISSING', 'FRONT_MISSING', 'FRONT_ENUM', 'DIGEST_LENGTH']) assert.ok(!has(ok, code), code);
  const noTitle = hotLint('正文。', { title: undefined });
  assert.ok(has(noTitle, 'FRONT_MISSING') && !has(noTitle, 'HOT_META_MISSING'));
  const one = hotLint('正文。', { heat: '' });
  assert.equal(count(one, 'HOT_META_MISSING'), 1);
});

test('HOT_CATEGORY：category 不在允许列表报错并列出可选项；在列表放行；categories 为空不限制；config.hot 也认', () => {
  const bad = hotLint('正文。', { category: '明星八卦' });
  assert.ok(has(bad, 'HOT_CATEGORY'));
  assert.match(msgOf(bad, 'HOT_CATEGORY'), /明星八卦.*AI 大模型热点/);
  assert.ok(!has(hotLint('正文。', { category: '开源仓库' }), 'HOT_CATEGORY'));
  assert.ok(!has(hotLint('正文。', { category: '随便写' }, { hot: { categories: [] } }), 'HOT_CATEGORY'));
  assert.ok(!has(hotLint('正文。', {}, { hot: { categories: ['AI 大模型热点'] } }), 'HOT_CATEGORY'));
  assert.ok(!has(hotLint('正文。', {}, { config: { hot: { categories: ['AI 大模型热点'] } } }), 'HOT_CATEGORY'), '写在 config.hot 里也认');
  assert.ok(has(hotLint('正文。', {}, { config: { hot: { categories: ['开源仓库'] } } }), 'HOT_CATEGORY'));
});

test('FACTS_MISSING：没有事实卡文件报错并写明文件名，不再叠加条数不足', () => {
  const r = hotLint('正文。', {}, { facts: null });
  assert.ok(has(r, 'FACTS_MISSING'));
  assert.equal(r.stats.factsCount, 0);
  assert.ok(!has(r, 'FACTS_TOO_FEW') && !has(r, 'FACTS_STALE'));
  const named = hotLint('正文。', {}, { facts: undefined, filePath: path.join(TMP, '2026-12-21', 'H-01-星河.md') });
  assert.match(msgOf(named, 'FACTS_MISSING'), /H-01-星河\.facts\.json/);
  assert.equal(factsPathFor(path.join(TMP, '2026-12-21', 'H-01-星河.md')), path.join(TMP, '2026-12-21', 'H-01-星河.facts.json'));
  assert.equal(factsPathFor(path.join(TMP, 'x.MD')), path.join(TMP, 'x.facts.json'));
});

test('FACTS_TOO_FEW：条数少于 minFacts 报错；minFacts 以 config.hot 为准；空数组也算不足', () => {
  const r = hotLint('正文。', {}, { facts: JSON.stringify(FACTS.slice(0, 2)) });
  assert.ok(has(r, 'FACTS_TOO_FEW'));
  assert.match(msgOf(r, 'FACTS_TOO_FEW'), /只有 2 条，要求至少 3 条/);
  assert.equal(r.stats.factsCount, 2);
  assert.ok(!has(r, 'FACTS_STALE'), '条数够不够与时效无关，但 2 条都在窗口内不该报过期');
  assert.ok(!has(hotLint('正文。', {}, { facts: JSON.stringify(FACTS.slice(0, 2)), hot: { minFacts: 2 } }), 'FACTS_TOO_FEW'));
  assert.ok(has(hotLint('正文。', {}, { facts: '[]' }), 'FACTS_TOO_FEW'));
  assert.ok(!has(hotLint('正文。', {}, { facts: factsOf([], [{ id: 'f4', text: '补充事实', url: 'https://x.example.com', site: 'X', date: '2026-12-21', kind: 'official' }]) }), 'FACTS_TOO_FEW'));
});

test('FACTS_INVALID_JSON：事实卡 JSON 语法错或不是数组报错误，不再叠加条数与时效', () => {
  for (const raw of ['[{ "id": "f1", ', '{"a":1}', 'not json', '']) {
    const r = hotLint('正文。', {}, { facts: raw });
    assert.ok(has(r, 'FACTS_INVALID_JSON'), raw);
    assert.ok(!has(r, 'FACTS_TOO_FEW') && !has(r, 'FACTS_STALE') && !has(r, 'FACTS_ENTRY_INVALID'), raw);
  }
  assert.match(msgOf(hotLint('正文。', {}, { facts: '{"a":1}' }), 'FACTS_INVALID_JSON'), /JSON 数组/);
});

test('FACTS_ENTRY_INVALID / FACTS_NOT_OFFICIAL：字段缺失、非 https、日期非法、kind 为 media 都报错并写明第几条', () => {
  const facts = [
    { id: 'a', text: '甲', url: 'https://a.example.com', site: '甲站', date: '2026-12-20', kind: 'official' },
    { id: 'b', text: '乙', site: '乙站', date: '2026-12-20', kind: 'media' },
    { id: 'c', text: '丙', url: 'http://c.example.com', site: '丙站', date: '2026-13-01', kind: 'official' },
  ];
  const r = hotLint('正文。', {}, { facts: JSON.stringify(facts) });
  assert.equal(count(r, 'FACTS_ENTRY_INVALID'), 2);
  assert.match(msgOf(r, 'FACTS_ENTRY_INVALID'), /第 2 条：缺 url/);
  assert.ok(r.errors.some(e => e.code === 'FACTS_ENTRY_INVALID' && /第 3 条/.test(e.message) && /https:\/\/ 开头/.test(e.message) && /有效日期/.test(e.message)), r.errors.map(e => e.message).join('\n'));
  assert.equal(count(r, 'FACTS_NOT_OFFICIAL'), 1);
  assert.match(msgOf(r, 'FACTS_NOT_OFFICIAL'), /第 2 条.*media/);
});

test('FACTS_STALE：事实全在窗口外报错；窗口按 freshDays；目录名是日期按目录算，不是日期取今天并在消息里注明', () => {
  const old = [
    { id: 'o1', text: '旧事', url: 'https://o.example.com/1', site: '旧站', date: '2026-11-01', kind: 'official' },
    { id: 'o2', text: '旧事', url: 'https://o.example.com/2', site: '旧站', date: '2026-11-02', kind: 'official' },
    { id: 'o3', text: '旧事', url: 'https://o.example.com/3', site: '旧站', date: '2026-11-03', kind: 'official' },
  ];
  const stale = hotLint('正文。', {}, { facts: JSON.stringify(old) });
  assert.ok(has(stale, 'FACTS_STALE'));
  assert.match(msgOf(stale, 'FACTS_STALE'), /2026-12-14 到 2026-12-21 这 7 天内.*最新一条是 2026-11-03/);
  assert.match(msgOf(stale, 'FACTS_STALE'), /按今天 2026-12-21 计算/);
  assert.ok(has(hotLint('正文。', {}, { facts: JSON.stringify(old), hot: { freshDays: 47 } }), 'FACTS_STALE'), 'freshDays 47 天：窗口 11-04 起，11-03 仍在外面');
  assert.ok(!has(hotLint('正文。', {}, { facts: JSON.stringify(old), hot: { freshDays: 48 } }), 'FACTS_STALE'), 'freshDays 48 天：窗口正好含 11-03，放行');
  assert.ok(!has(hotLint('正文。', {}, { facts: JSON.stringify(old), config: { hot: { freshDays: 60 } } }), 'FACTS_STALE'), 'config.hot 也认');
  const inDir = hotLint('正文。', {}, { facts: JSON.stringify(FACTS), filePath: path.join(TMP, 'root-hot-date', '2026-12-21', 'x.md'), today: '2027-06-01' });
  assert.ok(!has(inDir, 'FACTS_STALE'), '目录名是日期时按目录日期算，不看今天');
  const edge = hotLint('正文。', {}, { facts: JSON.stringify(FACTS), filePath: path.join(TMP, 'root-hot-date', '2026-12-28', 'x.md'), today: '2027-06-01' });
  assert.ok(has(edge, 'FACTS_STALE'));
  assert.match(msgOf(edge, 'FACTS_STALE'), /2026-12-21 到 2026-12-28/);
  assert.ok(!/按今天/.test(msgOf(edge, 'FACTS_STALE')));
  const noDate = hotLint('正文。', {}, { facts: '[{"id":"a","text":"没有日期字段","url":"https://a.example.com","site":"甲站","date":"bad","kind":"official"}]' });
  assert.ok(has(noDate, 'FACTS_STALE'));
  assert.match(msgOf(noDate, 'FACTS_STALE'), /无有效日期/);
});

test('热点稿数字：在事实卡 text 里出现过的数字放行（来源 facts），没出现的照报 UNREGISTERED_NUMBER 并提示事实卡', () => {
  const ok = hotLint('内存占用是 48GB，标星到了 12000，文档写的速度提升 40%。');
  assert.ok(!has(ok, 'UNREGISTERED_NUMBER'), ok.errors.map(e => e.message).join('\n'));
  assert.equal(ok.stats.numbers.find(n => n.raw === '48')?.source, 'facts');
  const bad = hotLint('服务器有 37 台。');
  assert.ok(has(bad, 'UNREGISTERED_NUMBER'));
  assert.match(msgOf(bad, 'UNREGISTERED_NUMBER'), /「37」[\s\S]*事实卡/);
  assert.match(msgOf(bad, 'UNREGISTERED_NUMBER'), /「37」[\s\S]*persona\.md[\s\S]*calc/);
  // 万亿换算：事实卡写 1.5万，正文写 15000 也认
  const mag = hotLint('下载量到了 15000。', {}, { facts: factsOf({ 1: { text: '下载量 1.5万' } }) });
  assert.ok(!has(mag, 'UNREGISTERED_NUMBER'), mag.errors.map(e => e.message).join('\n'));
  assert.equal(mag.stats.numbers.find(n => n.raw === '15000')?.source, 'facts');
  const wanYi = hotLint('参数量 3万亿，成本只有三成。', {}, { facts: factsOf({ 1: { text: '参数量 3万亿，成本低三成' } }) });
  assert.ok(!has(wanYi, 'UNREGISTERED_NUMBER'), wanYi.errors.map(e => e.message).join('\n'));
  // 通识常数、persona 白名单、calc 照旧可用，来源优先级不变
  const mix = hotLint('一天有 24 小时，我带过 42 人，算了 600 次。', { calc: '["600*1=600"]' });
  assert.ok(!has(mix, 'UNREGISTERED_NUMBER'), mix.errors.map(e => e.message).join('\n'));
  assert.equal(mix.stats.numbers.find(n => n.raw === '24')?.source, 'builtin');
  assert.equal(mix.stats.numbers.find(n => n.raw === '42')?.source, 'persona');
  assert.equal(mix.stats.numbers.find(n => n.raw === '600')?.source, 'calc');
  const reg = buildRegistry(parsePersonaNumbers(PERSONA), [8640000], [{ raw: '42', value: 42 }, { raw: '600', value: 600 }, { raw: '77', value: 77 }]);
  assert.equal(reg.get(numKeyOf(42)).source, 'persona');
  assert.equal(reg.get(numKeyOf(600)).source, 'facts');
  assert.equal(reg.get(numKeyOf(8640000)).source, 'calc');
  assert.equal(reg.get(numKeyOf(77)).source, 'facts');
});

test('热点稿版本号：在事实卡 text 里就放行（去空格、不分大小写），不在照报 VERSION；事实卡是 2.0.1 时正文写 2.0 不放行', () => {
  const ok = hotLint('装的是 v3.5，另一个写成 3.5 也行。');
  assert.ok(!has(ok, 'VERSION'), ok.errors.map(e => e.message).join('\n'));
  const bad = hotLint('升级到 2.0 之后。');
  assert.ok(has(bad, 'VERSION'));
  assert.match(msgOf(bad, 'VERSION'), /「2\.0」[\s\S]*事实卡/);
  const v201 = factsOf({ 0: { text: '官方发布页写明版本 2.0.1' } });
  assert.ok(has(hotLint('升级到 2.0 之后。', {}, { facts: v201 }), 'VERSION'), '事实卡是 2.0.1，正文写 2.0 不能放行');
  assert.ok(!has(hotLint('升级到 V 2.0.1 之后。', {}, { facts: v201 }), 'VERSION'), '大小写与空格不影响');
});

test('热点稿百分比、星数、价格：数字在事实卡里放行，不在照报；即使是通识常数也必须在事实卡里', () => {
  const ok = hotLint('完成了 40% 的用例，评分 12000 star，价格 0 元。');
  for (const code of ['PERCENT', 'STARS', 'PRICE']) assert.ok(!has(ok, code), `${code}：${ok.errors.map(e => e.message).join('\n')}`);
  const pct = hotLint('完成了 30% 的工作。');
  assert.ok(has(pct, 'PERCENT'), '30 是通识常数，但事实卡没有这个百分比，照报');
  assert.match(msgOf(pct, 'PERCENT'), /事实卡/);
  assert.ok(has(hotLint('完成了 50% 的工作。'), 'PERCENT'), '末位数字 0 在事实卡里（价格 0 元），不能因此放行 50%');
  assert.ok(!has(hotLint('完成率 3.5%。'), 'PERCENT'), '3.5 在事实卡里，百分比 3.5% 放行');
  assert.ok(!has(hotLint('完成率 0%。'), 'PERCENT'), '0 在事实卡里');
  assert.ok(has(hotLint('评分 5 星。'), 'STARS'), '5 以内计数也不豁免星数');
  assert.ok(has(hotLint('花了 30 元。'), 'PRICE'));
  assert.ok(has(hotLint('花了 $5。'), 'PRICE'));
  assert.ok(!has(hotLint('花了 $0。'), 'PRICE'), '0 元在事实卡里，美元写法也按数字登记放行');
  assert.ok(!has(hotLint('评分 40 星。'), 'STARS'), '按数字登记口径：事实卡有 40，星数写 40 也放行');
});

test('热点稿倍数与成数宣称：数字在事实卡里放行，不在照报 MULTIPLE_CLAIM', () => {
  const facts = factsOf({ 2: { text: '官方文档写明推理快 2 倍，成本低三成' } });
  const ok = hotLint('推理快 2 倍，成本低三成。', {}, { facts });
  assert.ok(!has(ok, 'MULTIPLE_CLAIM'), ok.errors.map(e => e.message).join('\n'));
  assert.ok(!has(ok, 'UNREGISTERED_NUMBER'), ok.errors.map(e => e.message).join('\n'));
  const bad = hotLint('推理快 3 倍。');
  assert.ok(has(bad, 'MULTIPLE_CLAIM'), '默认事实卡里没有 3 倍');
  assert.match(msgOf(bad, 'MULTIPLE_CLAIM'), /「快 3 倍」[\s\S]*事实卡/);
  assert.ok(has(hotLint('成本低两成。', {}, { facts }), 'MULTIPLE_CLAIM'), '事实卡是三成，正文写两成不放行');
});

test('热点稿日期：年月日、月日、ISO 三种写法登记后放行；没登记的报 UNREGISTERED_DATE 而不是 DATE，且不重复报未登记数字', () => {
  const ok = hotLint('2026 年 12 月 20 日发布，也写成 2026-12-20 或 12 月 20 日。');
  for (const code of ['DATE', 'UNREGISTERED_DATE', 'UNREGISTERED_NUMBER']) assert.ok(!has(ok, code), `${code}：${ok.errors.map(e => e.message).join('\n')}`);
  assert.equal(ok.stats.numbers.length, 0, '日期里的数字全部由日期规则处理');
  for (const body of ['那是 12 月 25 日的事。', '2026-12-18 发布。', '那是 2024 年的事。', '2025 年 12 月 20 日发布。']) {
    const r = hotLint(body);
    assert.ok(has(r, 'UNREGISTERED_DATE'), body);
    assert.ok(!has(r, 'DATE'), `${body}：热点稿不再用 DATE`);
    assert.ok(!has(r, 'UNREGISTERED_NUMBER'), `${body}：日期里的数字不再重复报`);
  }
  assert.match(msgOf(hotLint('那是 12 月 25 日的事。'), 'UNREGISTERED_DATE'), /第 1 段.*「12 月 25 日」[\s\S]*事实卡/);
  // 事实卡 text 里只有月日、没有年份：月日放行，带年份的完整日期不放行
  const mdOnly = factsOf({ 0: { text: '官方页面 12 月 18 日更新' } });
  assert.ok(!has(hotLint('12 月 18 日更新。', {}, { facts: mdOnly }), 'UNREGISTERED_DATE'));
  assert.ok(has(hotLint('2026-12-18 更新。', {}, { facts: mdOnly }), 'UNREGISTERED_DATE'), '事实卡没给年份，正文不能补年份');
});

test('热点稿年份：等于某条事实的年份放行（正文与标题），否则报 UNREGISTERED_DATE / TITLE_FACT；persona 白名单年份不再豁免', () => {
  assert.ok(!has(hotLint('2026 年的事。'), 'UNREGISTERED_DATE'));
  const bad = hotLint('2024 年的事。');
  assert.ok(has(bad, 'UNREGISTERED_DATE'));
  assert.match(msgOf(bad, 'UNREGISTERED_DATE'), /「2024 年」/);
  assert.ok(has(hotLint('2018 年考证。'), 'UNREGISTERED_DATE'), 'PERSONA 白名单里有 2018，但热点稿的年份只认事实卡');
  assert.ok(!has(hotLint('正文。', { title: '2026 年的星河 3.5' }), 'TITLE_FACT'), '标题年份与版本号都登记了');
  assert.ok(has(hotLint('正文。', { title: '2024 年的星河' }), 'TITLE_FACT'));
  assert.match(msgOf(hotLint('正文。', { title: '2024 年的星河' }), 'TITLE_FACT'), /年份/);
});

test('热点稿时效词：正文与标题里的「今天、昨天、最新、官宣」不再报 TIME_WORDS / TITLE_TIME', () => {
  const r = hotLint('今天发布，昨天官宣，日前最新消息。', { title: '星河今天发布新版本' });
  assert.ok(!has(r, 'TIME_WORDS') && !has(r, 'TITLE_TIME'));
  assert.ok(has(lint('今天发布，昨天官宣。'), 'TIME_WORDS'), '常青稿照旧报');
});

test('热点稿标题：版本号与年份在事实卡登记放行、未登记报 TITLE_FACT；百分比、价格、N 倍与标题党词照旧一律报', () => {
  assert.ok(!has(hotLint('正文。', { title: '星河 3.5 发布，我把官方页面读了一遍' }), 'TITLE_FACT'));
  const bad = hotLint('正文。', { title: '升级到 2.0 之后' });
  assert.ok(has(bad, 'TITLE_FACT'));
  assert.match(msgOf(bad, 'TITLE_FACT'), /版本号/);
  for (const title of ['效率提升 40% 的做法', '省下 99 元的办法', '速度快 3 倍的套路']) {
    assert.ok(has(hotLint('正文。', { title }), 'TITLE_FACT'), `「${title}」里的百分比、价格、倍数照旧报`);
  }
  assert.ok(has(hotLint('正文。', { title: '震惊，星河 3.5 来了' }), 'TITLE_CLICKBAIT'), '标题党词照旧');
  assert.ok(has(hotLint('正文。', { title: '一'.repeat(31) }), 'TITLE_LENGTH'), '标题长度照旧');
});

test('热点稿公司与产品名：不报 NAMED_ENTITIES，连警告也没有', () => {
  const r = hotLint('我平时用 OpenAI 的接口，也看 DeepSeek 的更新。');
  assert.ok(!has(r, 'NAMED_ENTITIES') && !whas(r, 'NAMED_ENTITIES'));
  assert.ok(whas(lint('我平时用 OpenAI 的接口。'), 'NAMED_ENTITIES'), '常青稿照旧警告');
});

test('热点稿正文网址：照旧报 URL（头条正文不放外链，出处只写站点名）', () => {
  const r = hotLint('详见 https://example.com 或者 www.example.org。');
  assert.ok(has(r, 'URL'));
  assert.match(msgOf(r, 'URL'), /第 1 段.*https/);
  assert.ok(!has(hotLint('出处写星河科技官方发布页。'), 'URL'), '只写站点名不报');
});

test('热点稿平台违规照旧：导流、时政、财经、医疗、绝对化、分号、图片都还报', () => {
  const cases = [
    ['觉得有用就点个赞。', 'DIVERSION'],
    ['关注我，每天进步一点。', 'DIVERSION'],
    ['这件事政府和市场都很关心。', 'POLITICS'],
    ['行情不好，裁员的消息不断。', 'FINANCE_JOBS'],
    ['这个偏方能治疗感冒。', 'MEDICAL'],
    ['这样做永远不出错。', 'ABSOLUTE'],
    ['先做A；再做B。', 'SEMICOLON'],
    ['看图：![示意图](a.png)', 'IMAGE'],
  ];
  for (const [body, code] of cases) assert.ok(has(hotLint(body), code), `${body} 应报 ${code}`);
});

test('热点稿去 AI 味与结构照旧：AI 词汇、模糊归因、禁词、空洞结尾、长段落、三连排比都还报', () => {
  const cases = [
    ['这里的底层逻辑很清楚。', 'AI_VOCAB'],
    ['专家认为这样更好。', 'FAKE_ATTRIBUTION'],
    ['这样流程就形成了闭环。', 'BANNED_WORDS'],
    [`${compliantHotBody()}\n\n总之，这样做就对了。`, 'HOLLOW_ENDING'],
  ];
  for (const [body, code] of cases) {
    const r = hotLint(body);
    assert.ok(has(r, code), `${body.slice(0, 20)}… 应报 ${code}：${r.errors.map(e => e.message).join('\n')}`);
  }
  assert.match(msgOf(hotLint('专家认为这样更好。'), 'FAKE_ATTRIBUTION'), /事实卡里的一手来源/);
  assert.ok(whas(hotLint('我们先看第一点。我们再看第二点。我们最后看第三点。'), 'PARALLELISM'));
  assert.ok(has(hotLint('字'.repeat(260)), 'LONG_PARAGRAPH'));
  assert.ok(has(hotLint('太短的正文。'), 'BODY_LENGTH'));
  assert.ok(has(hotLint('正文。', { digest: '摘'.repeat(121) }), 'DIGEST_LENGTH'));
  assert.ok(has(hotLint('正文。', { calc: '["2+2=5"]' }), 'CALC_MISMATCH'), 'calc 照旧复算');
});

test('热点稿与旧稿重合率照旧：与旧稿过于相似报 SELF_REPEAT', () => {
  const x = '我把每天要做的事写在纸上，做完一项划掉一项，晚上看一眼纸面就知道这一天花在哪里。';
  const r = lintText(hotDraft(x), { persona: PERSONA, facts: JSON.stringify(FACTS), today: HOT_DAY, oldDrafts: [{ name: '2026-12-20/H-01-x.md', text: hotDraft(x) }] });
  assert.ok(has(r, 'SELF_REPEAT'));
  assert.match(msgOf(r, 'SELF_REPEAT'), /2026-12-20\/H-01-x\.md/);
});

test('常青稿不受影响：A / B 稿带了事实卡参数也照旧报版本号与日期，stats 没有 factsCount；line 越界仍报 FRONT_ENUM 且提示含 H', () => {
  const r = lint('那是 2024 年的事，装的是 v1.2.3。', {}, { facts: JSON.stringify(FACTS), hot: { categories: [] }, today: HOT_DAY });
  assert.ok(has(r, 'DATE') && has(r, 'VERSION'));
  assert.ok(!has(r, 'UNREGISTERED_DATE') && !has(r, 'FACTS_MISSING'));
  assert.equal(r.stats.factsCount, undefined);
  assert.equal(r.line, 'A');
  assert.deepEqual(Object.keys(r.stats).sort(), ['bodyChars', 'numbers', 'paragraphCount', 'titleLength']);
  const b = lint('速度快 3 倍，评分 5 星，完成了 80%。', { line: 'B' }, { facts: JSON.stringify(FACTS) });
  assert.ok(has(b, 'MULTIPLE_CLAIM') && has(b, 'STARS') && has(b, 'PERCENT'));
  const c = lint('正文。', { line: 'C' });
  assert.ok(has(c, 'FRONT_ENUM'));
  assert.match(msgOf(c, 'FRONT_ENUM'), /A 或 B 或 H/);
  assert.ok(!has(c, 'HOT_META_MISSING') && !has(c, 'FACTS_MISSING'));
});

// ========== 热点稿：轨道目录、报告与命令行 ==========
test('loadHotConfig：缺省用默认值；只取 hot 段；不合法抛 ConfigError', () => {
  assert.deepEqual(loadHotConfig(path.join(TMP, 'no-such-dir')), { ...DEFAULT_HOT, categories: [...DEFAULT_HOT.categories], source: '' });
  const root = makeRoot('root-hot-config', { hot: { freshDays: 3, minFacts: 2, categories: ['开源仓库'] } });
  assert.deepEqual(loadHotConfig(root), { freshDays: 3, minFacts: 2, categories: ['开源仓库'], source: path.join(root, 'config.json') });
  assert.deepEqual(loadHotConfig(makeRoot('root-hot-config-partial', { titleMax: 10 })), { ...DEFAULT_HOT, categories: [...DEFAULT_HOT.categories], source: path.join(TMP, 'root-hot-config-partial', 'config.json') });
  assert.deepEqual(loadHotConfig(makeRoot('root-hot-config-empty', { hot: { categories: [] } })).categories, []);
  assert.throws(() => loadHotConfig(makeRoot('root-hot-config-bad', { hot: { minFacts: 'three' } })), /minFacts 必须是非负整数.*three/);
  assert.throws(() => loadHotConfig(makeRoot('root-hot-config-bad2', { hot: [] })), /必须是一个 JSON 对象/);
  const broken = path.join(TMP, 'root-hot-config-broken');
  fs.mkdirSync(broken, { recursive: true });
  fs.writeFileSync(path.join(broken, 'config.json'), '{ "hot": ');
  assert.throws(() => loadHotConfig(broken), /不是合法 JSON/);
});

test('formatReport：热点稿报告标题写「热点稿机检」，统计行带事实卡条数与时效参数；常青稿报告不变', () => {
  const r = hotLint('正文。');
  r.root = path.join(TMP, 'x');
  r.config = { ...DEFAULT_CONFIG, source: '' };
  const s = formatReport(r);
  assert.match(s, /热点稿机检/);
  assert.match(s, /事实 7 天内、至少 3 条/);
  assert.match(s, /事实卡 3 条/);
  assert.match(s, /结论：不通过/);
});

test('lintFile：热点稿自动读同目录同名的 <稿名>.facts.json；没有事实卡报 FACTS_MISSING；JSON 坏了报 FACTS_INVALID_JSON；常青稿不读事实卡', () => {
  const root = makeRoot('root-hot-lintfile');
  const dir = path.join(root, '2026-12-21');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'H-01-星河.md');
  fs.writeFileSync(file, hotDraft(compliantHotBody()));
  fs.writeFileSync(path.join(dir, 'H-01-星河.facts.json'), JSON.stringify(FACTS));
  const r = lintFile(file, { root });
  assert.equal(r.errors.length, 0, r.errors.map(e => e.message).join('\n'));
  assert.equal(r.stats.factsCount, 3);
  assert.equal(r.factsPath, path.join(dir, 'H-01-星河.facts.json'));
  assert.deepEqual(r.hot, { ...DEFAULT_HOT, categories: [...DEFAULT_HOT.categories] });
  const noFacts = path.join(dir, 'H-02-无卡.md');
  fs.writeFileSync(noFacts, hotDraft('另一篇完全不同的短稿，只用来验证缺事实卡。'));
  const missing = lintFile(noFacts, { root });
  assert.ok(has(missing, 'FACTS_MISSING'));
  assert.match(msgOf(missing, 'FACTS_MISSING'), /H-02-无卡\.facts\.json/);
  const broken = path.join(dir, 'H-03-坏卡.md');
  fs.writeFileSync(broken, hotDraft('第三篇短稿，事实卡故意写坏，用来验证 JSON 语法错。'));
  fs.writeFileSync(path.join(dir, 'H-03-坏卡.facts.json'), '[{ "id": "f1",');
  assert.ok(has(lintFile(broken, { root }), 'FACTS_INVALID_JSON'));
  const evergreen = path.join(dir, 'A01.md');
  fs.writeFileSync(evergreen, draft(compliantBody()));
  const a = lintFile(evergreen, { root });
  assert.equal(a.stats.factsCount, undefined);
  assert.ok(!has(a, 'FACTS_MISSING'), '常青稿旁边没有事实卡也不报');
});

test('命令行：合规热点稿退出码 0，--json 的 stats 带 factsCount；缺事实卡退出码 1 并报 FACTS_MISSING', () => {
  const root = makeRoot('root-cli-hot');
  const dir = path.join(root, '2026-12-21');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'H-01-星河.md');
  fs.writeFileSync(file, hotDraft(compliantHotBody()));
  fs.writeFileSync(path.join(dir, 'H-01-星河.facts.json'), JSON.stringify(FACTS));
  const human = run([file, '--root', root]);
  assert.equal(human.status, 0, human.stdout + human.stderr);
  assert.match(human.stdout, /热点稿机检/);
  assert.match(human.stdout, /事实卡 3 条/);
  assert.match(human.stdout, /结论：通过（0 项错误，0 项警告）/);
  const r = run([file, '--root', root, '--json']);
  assert.equal(r.status, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  assert.equal(j.ok, true);
  assert.deepEqual(j.warnings, []);
  assert.equal(j.stats.factsCount, 3);
  assert.deepEqual(Object.keys(j).sort(), ['errors', 'ok', 'stats', 'warnings'], '顶层结构不变');
  const noFacts = path.join(dir, 'H-02-无卡.md');
  fs.writeFileSync(noFacts, hotDraft('另一篇完全不同的短稿，只用来验证缺事实卡。'));
  const bad = run([noFacts, '--root', root, '--json']);
  assert.equal(bad.status, 1);
  const jb = JSON.parse(bad.stdout);
  assert.equal(jb.ok, false);
  assert.ok(jb.errors.some(e => e.code === 'FACTS_MISSING' && /H-02-无卡\.facts\.json/.test(e.message)));
  assert.equal(jb.stats.factsCount, 0);
});

test('命令行：config.json 的 hot 段不合法，热点稿退出码 2；同目录的常青稿不受影响', () => {
  const root = makeRoot('root-cli-hot-badcfg', { hot: { minFacts: 'three' } });
  const dir = path.join(root, '2026-12-21');
  fs.mkdirSync(dir, { recursive: true });
  const hot = path.join(dir, 'H-01.md');
  fs.writeFileSync(hot, hotDraft('正文。'));
  const r = run([hot, '--root', root]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /minFacts 必须是非负整数/);
  const evergreen = path.join(dir, 'A01.md');
  fs.writeFileSync(evergreen, draft(compliantBody()));
  const a = run([evergreen, '--root', root, '--json']);
  assert.equal(a.status, 0, a.stdout + a.stderr);
});

test('命令行：config.json 的 hot 段生效（类别不在列表、最少条数、时效天数）', () => {
  const root = makeRoot('root-cli-hot-config', { hot: { minFacts: 4, categories: ['开源仓库'], freshDays: 0 } });
  const dir = path.join(root, '2026-12-21');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'H-01.md');
  fs.writeFileSync(file, hotDraft('正文。'));
  fs.writeFileSync(path.join(dir, 'H-01.facts.json'), JSON.stringify(FACTS));
  const r = run([file, '--root', root, '--json']);
  assert.equal(r.status, 1);
  const codes = JSON.parse(r.stdout).errors.map(e => e.code);
  assert.ok(codes.includes('HOT_CATEGORY') && codes.includes('FACTS_TOO_FEW') && codes.includes('FACTS_STALE'), codes.join(','));
});

test('自包含：脚本与口径库不引用技能目录之外的其它技能路径', () => {
  for (const f of ['lint.mjs', path.join('lib', 'text.mjs'), path.join('lib', 'platform.mjs')]) {
    const src = fs.readFileSync(path.join(HERE, f), 'utf8');
    assert.ok(!/\.dsh[\\/]skills/i.test(src), `${f} 不应出现 .dsh/skills 路径`);
    assert.ok(!/skills[\\/]+moshuo-distribute/.test(src), `${f} 不应引用 moshuo-distribute 的路径`);
    assert.ok(!/createRequire|require\(/.test(src), `${f} 不应再用 CommonJS require 引外部模块`);
  }
  assert.match(fs.readFileSync(path.join(HERE, 'lib', 'text.mjs'), 'utf8'), /口径来源：moshuo-distribute 的 similarity\.js.*2026-12-21 复制/);
  assert.match(fs.readFileSync(path.join(HERE, 'lib', 'platform.mjs'), 'utf8'), /口径来源：moshuo-distribute 的 constraints\.js.*2026-12-21 复制/);
});
