// push.mjs（入今日头条草稿箱）的单元测试：闸门判定纯函数 + 用假依赖跑命令行全流程。
// 运行：在技能根目录执行 npm test。夹具全部写在系统临时目录；不触网、不启动浏览器
// （浏览器、适配器、出口自检、等待、界面自动化脚本、草稿箱核对、wechatsync 命令行都是假实现，
//  机检在标明「真实机检」的用例里用 lint.mjs 跑临时目录里的合规稿）。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import {
  run, planFiles, pickExitCode, summarize, manualTodo, formatReport, lintNote,
  resolvePublishConfig, loadPublishConfig, publishPaths, articleKey, readRedline, redlinePathFor, realDeps, DEFAULT_PUBLISH,
  parseInterval, clipboardFiles, parseResultLine, interpretUiaResult, findDraftList, toEpochMs, verifyDraftInBox,
  parseJsonObject, interpretWechatsyncAuth, interpretWechatsyncSync,
} from './push.mjs';
import { narrative } from './lib/text.mjs';

const require = createRequire(import.meta.url);
const S = require('./publish/ledger.cjs');
const { acquireLock, releaseLock } = require('./publish/lock.cjs');

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PUSH_PATH = path.join(HERE, 'push.mjs');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'toutiao-push-'));
after(() => fs.rmSync(TMP, { recursive: true, force: true }));

// ---------- 夹具（合规正文搬自 lint.test.mjs：不含任何词表命中与数字，叙述性正文超过 1200 字）----------
const PERSONA = ['# 人设事实卡', '', '## 可用数字', '', '```numbers', '42', '千亿', '20亿', '2018', '```', ''].join('\n');
const FRONT = (title, o = {}) => `---\n${Object.entries({ title, line: 'A', topic: 'A01', skeleton: 'J1', opening: 'K1', hook: 'G3', digest: '把想做的事放在顺手的位置，比下决心更管用。', ai_note: 'true', calc: '[]', ...o }).map(([k, v]) => `${k}: ${v}`).join('\n')}\n---\n`;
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
const SHORTS = ['就这样。', '很简单。', '试试看。'];
/** 合规正文：11 段、每段 4 长 3 短、按 shift 轮换起点（shift 不同则内容键不同）。 */
function compliantBody(paras = 11, shift = 0) {
  const out = [];
  for (let k = 0; k < paras; k += 1) {
    const longs = [0, 1, 2, 3].map(j => SENTENCES[(k + j + shift) % SENTENCES.length]);
    out.push(`${longs[0]}${SHORTS[0]}${longs[1]}${SHORTS[1]}${longs[2]}${SHORTS[2]}${longs[3]}`);
  }
  return out.join('\n\n');
}

let seq = 0;
/**
 * 轨道目录：persona.md、config.json（publish 段指向临时 dataDir / profileDir）、可选 TEST_OK。稿件放 drafts/（不是日期目录，互不算旧稿）。
 * publish.adapter 缺省写成 builtin：原有用例继续跑内置接口路线，不受「缺省方式改成 uia」影响；要测别的在 publish 里覆盖
 * （传 adapter: undefined 会把这项从 config.json 里拿掉，用来验证缺省值）。
 */
function makeTrack(name, { publish = {}, testOk = true } = {}) {
  const root = path.join(TMP, `${name}-${++seq}`);
  fs.mkdirSync(path.join(root, 'drafts'), { recursive: true });
  fs.writeFileSync(path.join(root, 'persona.md'), PERSONA);
  if (testOk) fs.writeFileSync(path.join(root, 'TEST_OK'), '2026-12-21 核对：测试稿在后台是草稿');
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({ publish: { dataDir: path.join(root, 'data'), profileDir: path.join(root, 'profile'), adapter: 'builtin', ...publish } }));
  return root;
}
/** 写一篇稿（默认红线 PASS）；每篇正文起点轮换，内容键互不相同；redline 为 null 时不写结论文件。 */
let bodySeq = 0;
function writeDraft(root, name, { title = name, body = compliantBody(11, ++bodySeq), redline = 'PASS', rawRedline } = {}) {
  const file = path.join(root, 'drafts', `${name}.md`);
  fs.writeFileSync(file, FRONT(title) + body);
  if (rawRedline !== undefined) fs.writeFileSync(redlinePathFor(file), rawRedline);
  else if (redline !== null) fs.writeFileSync(redlinePathFor(file), JSON.stringify({ verdict: redline, mustFix: [] }));
  return file;
}
/** 预置账本：按给定记录写进 state.json。 */
function seedLedger(root, records) {
  const P = publishPaths(loadPublishConfig(root));
  const st = S.createEmptyState();
  for (const [key, r] of records) S.record(st, key, {}, 'toutiao', r);
  S.saveState(P.stateFile, st);
  return P;
}
const readLedger = root => S.loadState(publishPaths(loadPublishConfig(root)).stateFile);
const exists = p => fs.existsSync(p);

/**
 * 假依赖：记录调用次数；results 是 saveDraft 逐次返回的结果（{ throw: Error } 表示抛异常）；
 * uiaResults 是界面自动化脚本逐次返回的 { code, stdout, stderr }；verifyResults 是草稿箱核对逐次返回的 { matched, note }；
 * ws 是 wechatsync 的返回 { auth: […], sync: […] }，按调用顺序各取一个。不写就取「成功」的默认返回。platform 缺省报 win32。
 */
function makeDeps({ loginOk = true, egressOk = true, results = [], uiaResults = [], verifyResults = [], ws = {} } = {}) {
  const log = { launch: 0, close: 0, checkLogin: 0, egress: 0, sleep: [], saveDraft: [], goto: [], uia: [], uiaFiles: [], verify: [], wechatsync: [] };
  const queue = [...results];
  const uiaQueue = [...uiaResults];
  const verifyQueue = [...verifyResults];
  const wsAuth = [...(ws.auth || [])];
  const wsSync = [...(ws.sync || [])];
  const deps = {
    now: () => new Date(),
    rand: () => 0.5,
    lint: async () => ({ ok: true, errors: [], warnings: [] }),
    launch: async cfg => {
      log.launch += 1;
      log.launchCfg = cfg;
      return { context: { close: async () => { log.close += 1; }, waitForEvent: async () => {} }, page: { goto: async u => log.goto.push(u) } };
    },
    adapter: {
      checkLogin: async () => { log.checkLogin += 1; return loginOk ? { ok: true, adapterStatus: '', note: '已登录头条号：测试号' } : { ok: false, adapterStatus: 'NEED_LOGIN', note: '被跳到登录页：https://mp.toutiao.com/auth/page/login/' }; },
      saveDraft: async ({ meta, bodyMd }) => {
        const n = log.saveDraft.push({ title: meta.title, bodyMd });
        const r = queue.shift() || { status: 'draft', adapterStatus: 'SAVED_VIA_API', itemId: `745000${n}`, url: `https://mp.toutiao.com/profile_v4/graphic/publish?pgc_id=745000${n}`, note: '已存入头条草稿箱', screenshot: `shot-${n}.png` };
        if (r && r.throw) throw r.throw;
        return r;
      },
    },
    egress: async () => { log.egress += 1; return egressOk ? { ok: true, ip: '113.248.246.23', reason: '出口 113.248.246.23：中国 重庆 重庆 电信' } : { ok: false, ip: '1.2.3.4', reason: '出口在 美国（洛杉矶 洛杉矶），不是 CN' }; },
    sleep: async ms => { log.sleep.push(ms); },
    platform: () => 'win32',
    uia: async o => {
      log.uia.push(o);
      // 调脚本的那一刻临时正文文件应当已经写好
      log.uiaFiles.push({ html: exists(o.htmlFile) ? fs.readFileSync(o.htmlFile, 'utf8') : null, text: exists(o.textFile) ? fs.readFileSync(o.textFile, 'utf8') : null });
      return uiaQueue.shift() || { code: 0, stdout: 'RESULT:{"status":"saved","wordsShown":"1300","message":"页面显示「草稿已保存」"}\r\n', stderr: '' };
    },
    verify: async (page, title) => {
      log.verify.push(title);
      const v = verifyQueue.shift();
      return v === undefined ? { matched: true, note: '草稿箱共 3 条，标题精确命中' } : v;
    },
    wechatsync: async args => {
      log.wechatsync.push(args);
      const isAuth = args.includes('auth');
      const v = (isAuth ? wsAuth : wsSync).shift();
      if (v) return v;
      return isAuth
        ? { code: 0, stdout: JSON.stringify({ isAuthenticated: true, username: '测试号' }), stderr: '' }
        : { code: 0, stdout: JSON.stringify({ success: true, successCount: 1, failedCount: 0, results: [{ platform: 'toutiao', success: true, draftOnly: true }] }), stderr: '' };
    },
  };
  return { deps, log };
}
/** 默认假依赖但机检用真实实现（去掉 lint 键，run 里会补回真实 lint）。 */
function makeRealLintDeps(opts) {
  const { deps, log } = makeDeps(opts);
  delete deps.lint;
  return { deps, log };
}
/** 捕获输出：out 是结果（--json），errs 是过程日志与错误。 */
function capture() {
  const out = [];
  const errs = [];
  return { io: { out: s => out.push(s), err: s => errs.push(s) }, outText: () => out.join('\n'), errText: () => errs.join('\n') };
}

// ========== A. 纯函数 ==========
test('resolvePublishConfig：缺省补全；逐项覆盖；类型不对、不认识的字段、格式不对都抛中文错误', () => {
  assert.deepEqual(resolvePublishConfig(undefined), { ...DEFAULT_PUBLISH, egress: { ...DEFAULT_PUBLISH.egress, probeUrls: [...DEFAULT_PUBLISH.egress.probeUrls] } });
  assert.deepEqual(resolvePublishConfig(null).dailyLimit, 4);
  const c = resolvePublishConfig({ dailyLimit: 6, headless: true, chromePath: '', windowSize: '1280,800', intervalSeconds: '30-60', egress: { requireCountry: 'CN', probeUrls: ['https://a.example/ip'] } });
  assert.equal(c.dailyLimit, 6);
  assert.equal(c.headless, true);
  assert.equal(c.windowSize, '1280,800');
  assert.equal(c.intervalSeconds, '30-60');
  assert.deepEqual(c.egress.probeUrls, ['https://a.example/ip']);
  assert.equal(c.egress.geoUrl, DEFAULT_PUBLISH.egress.geoUrl, '没写的子字段补默认');
  const bad = [
    [{ dailyLimit: '4' }, /publish\.dailyLimit 必须是正整数/],
    [{ dailyLimit: 0 }, /正整数/],
    [{ maxConsecutiveFailures: 2.5 }, /正整数/],
    [{ headless: 'yes' }, /publish\.headless 必须是布尔值/],
    [{ requireTestOk: 1 }, /requireTestOk 必须是布尔值/],
    [{ dataDir: '' }, /dataDir 不能为空/],
    [{ profileDir: 3 }, /profileDir 必须是字符串/],
    [{ windowSize: '1440x900' }, /windowSize 要写成/],
    [{ intervalSeconds: '180-60' }, /intervalSeconds 要写成/],
    [{ intervalSeconds: 60 }, /intervalSeconds 必须是字符串/],
    [{ dailyLimt: 3 }, /不认识的字段/],
    [{ egress: [] }, /egress 必须是对象/],
    [{ egress: { probeUrls: [] } }, /非空/],
    [{ egress: { probeUrls: ['ftp://x'] } }, /http\(s\)/],
    [{ egress: { geoUrl: 'http://g/json' } }, /\{ip\}/],
    [{ egress: { requireCountry: 'China' } }, /两位国家代码/],
    [{ egress: { timout: 1 } }, /egress\.timout 是不认识的字段/],
    ['not an object', /publish 段必须是一个 JSON 对象/],
  ];
  for (const [raw, re] of bad) assert.throws(() => resolvePublishConfig(raw), re, JSON.stringify(raw));
});

test('loadPublishConfig / publishPaths：读轨道 config.json 的 publish 段，路径展开 ~；没有 root 时只用默认值', () => {
  const root = makeTrack('cfg', { publish: { dailyLimit: 2, dataDir: '~/tt-data', chromePath: '~/chrome.exe' } });
  const cfg = loadPublishConfig(root);
  assert.equal(cfg.dailyLimit, 2);
  assert.equal(cfg.dataDir, path.join(os.homedir(), 'tt-data'));
  assert.equal(cfg.chromePath, path.join(os.homedir(), 'chrome.exe'));
  assert.equal(cfg.source, path.join(root, 'config.json'));
  assert.deepEqual(publishPaths(cfg), { stateFile: path.join(os.homedir(), 'tt-data', 'state.json'), lockFile: path.join(os.homedir(), 'tt-data', 'publish.lock'), artifactsDir: path.join(os.homedir(), 'tt-data', 'artifacts') });
  const dflt = loadPublishConfig(null);
  assert.equal(dflt.dailyLimit, DEFAULT_PUBLISH.dailyLimit);
  assert.equal(dflt.dataDir, path.join(os.homedir(), '.moshuo-toutiao-publish'));
  fs.writeFileSync(path.join(root, 'config.json'), '{ bad json');
  assert.throws(() => loadPublishConfig(root), /不是合法 JSON/);
});

test('articleKey：叙述性正文哈希，空白与标点变化不改键，正文不同则键不同', () => {
  const a = articleKey(FRONT('甲') + compliantBody());
  const b = articleKey((FRONT('乙') + compliantBody()).replace(/，/g, '， ').replace(/\n\n/g, '\n\n\n'));
  assert.equal(a, b, '标题不参与、空白与标点变化不参与');
  assert.notEqual(a, articleKey(compliantBody(11, 1)));
  assert.equal(a.length, 16);
  assert.equal(a, articleKey(narrative(FRONT('甲') + compliantBody())));
});

test('readRedline：缺文件、verdict 不是 PASS、不是合法 JSON 都不通过；PASS 大小写与空白不敏感', () => {
  const root = makeTrack('redline');
  const pass = writeDraft(root, 'pass');
  assert.deepEqual(readRedline(pass), { ok: true, verdict: 'PASS', note: '' });
  assert.equal(readRedline(writeDraft(root, 'cond', { redline: 'CONDITIONAL' })).ok, false);
  assert.equal(readRedline(writeDraft(root, 'fail', { redline: 'FAIL' })).ok, false);
  assert.match(readRedline(writeDraft(root, 'fail', { redline: 'FAIL' })).note, /verdict 是「FAIL」/);
  assert.equal(readRedline(writeDraft(root, 'none', { redline: null })).ok, false);
  const broken = readRedline(writeDraft(root, 'broken', { rawRedline: '{"verdict": ' }));
  assert.equal(broken.ok, false);
  assert.match(broken.note, /不是合法 JSON/);
  assert.equal(readRedline(writeDraft(root, 'lower', { rawRedline: '{"verdict":" pass "}' })).ok, true);
  assert.equal(redlinePathFor(pass), path.join(root, 'drafts', 'pass.redline.json'));
  assert.equal(redlinePathFor('E:\\稿\\A01.MD'), 'E:\\稿\\A01.redline.json');
});

test('planFiles：闸门顺序 红线 → 机检 → 首次测试闸 → 账本；过了全部闸的稿 code 为空串', () => {
  const item = (o) => ({ file: 'f.md', title: 't', key: 'k', redline: { ok: true, note: '' }, lint: { ok: true, errors: [] }, ...o });
  const run_ = (items, extra = {}) => planFiles({ items, requireTestOk: true, testOk: true, decide: () => ({ action: 'run', code: 'NO_RECORD', reason: '' }), ...extra });
  const [a, b, c, d, e] = run_([
    item({ redline: { ok: false, note: '缺 redline' }, lint: null }),
    item({ lint: { ok: false, errors: [{ code: 'X', message: 'm' }] } }),
    item({ key: 'locked' }),
    item(),
    item({ file: 'g.md' }),
  ], { testOk: false, decide: it => it.key === 'locked' ? { action: 'skip', code: 'ALREADY_DRAFT', reason: '已于昨天存入' } : { action: 'run', code: '', reason: '' } });
  assert.deepEqual([a.code, b.code, d.code, e.code], ['REDLINE_NOT_PASS', 'LINT_FAILED', 'TEST_GATE', 'TEST_GATE']);
  assert.equal(a.note, '缺 redline');
  assert.match(b.note, /机检有 1 项错误：\[X\] m/);
  // 账本判定在测试闸之后：测试闸没过时根本不看账本（c 也是 TEST_GATE）
  assert.equal(c.code, 'TEST_GATE');
  const [f, g] = planFiles({ items: [item({ key: 'locked' }), item()], requireTestOk: false, testOk: false, decide: it => it.key === 'locked' ? { action: 'blocked', code: 'UNCERTAIN_LOCKED', reason: '先核实' } : { action: 'run', code: 'NO_RECORD', reason: '' } });
  assert.deepEqual([f.code, f.note, f.status, g.code, g.status], ['UNCERTAIN_LOCKED', '先核实', 'skipped', '', 'skipped']);
  assert.equal(run_([item()], { requireTestOk: false, testOk: false })[0].code, '', 'requireTestOk 为 false 时没有 TEST_OK 也放行');
  assert.deepEqual(Object.keys(a).sort(), ['code', 'file', 'index', 'key', 'note', 'pgcId', 'screenshot', 'status', 'title', 'url']);
});

test('lintNote：错误总数加前 3 条', () => {
  const errors = ['a', 'b', 'c', 'd', 'e'].map(m => ({ code: 'C', message: m }));
  assert.equal(lintNote(errors), '机检有 5 项错误：[C] a；[C] b；[C] c；…');
  assert.equal(lintNote(errors.slice(0, 2)), '机检有 2 项错误：[C] a；[C] b');
  assert.equal(lintNote([]), '机检有 0 项错误：');
});

test('pickExitCode：按 12 > 10 > 2 > 3 > 0 取最严重的那个；draft 与 ALREADY_DRAFT 都算完成', () => {
  const e = (status, code = '') => ({ status, code });
  assert.equal(pickExitCode([]), 0);
  assert.equal(pickExitCode([e('draft'), e('skipped', 'ALREADY_DRAFT')]), 0);
  assert.equal(pickExitCode([e('skipped', 'REDLINE_NOT_PASS')]), 3);
  assert.equal(pickExitCode([e('failed', 'SAVE_ERR_1')]), 3);
  assert.equal(pickExitCode([e('skipped', 'SKIPPED_EGRESS')]), 2);
  assert.equal(pickExitCode([e('skipped', 'SKIPPED_EGRESS'), e('skipped', 'TEST_GATE')]), 2);
  assert.equal(pickExitCode([e('skipped', 'NEED_LOGIN'), e('skipped', 'SKIPPED_EGRESS')]), 10);
  assert.equal(pickExitCode([e('skipped', 'UNCERTAIN_LOCKED'), e('skipped', 'NEED_LOGIN')]), 12);
  assert.equal(pickExitCode([e('uncertain', 'FOUND_IN_ARTICLE_LIST'), e('draft')]), 12);
});

test('summarize / manualTodo / formatReport：只带约定字段；待办逐稿一条，结果不确定的给 resolve 做法', () => {
  const entries = [
    { index: 0, file: 'a.md', title: '甲', key: 'k1', status: 'draft', code: 'SAVED_VIA_API', pgcId: '1', url: 'https://mp.toutiao.com/x?pgc_id=1', screenshot: 's.png', note: '已存入', extra: '不带出去' },
    { index: 1, file: 'b.md', title: '乙', key: 'k2', status: 'uncertain', code: 'FOUND_IN_ARTICLE_LIST', pgcId: '', url: '', screenshot: '', note: '请核对' },
    { index: 2, file: 'c.md', title: '丙', key: 'k3', status: 'skipped', code: 'ALREADY_DRAFT', pgcId: '', url: '', screenshot: '', note: '已于昨天存入' },
  ];
  const r = summarize(entries);
  assert.deepEqual(Object.keys(r), ['files', 'todo', 'exitCode']);
  assert.equal(r.exitCode, 12);
  assert.deepEqual(Object.keys(r.files[0]), ['file', 'title', 'status', 'code', 'pgcId', 'url', 'screenshot', 'note', 'adapter']);
  assert.equal(r.files.length, 3);
  assert.equal(r.todo.length, 2);
  assert.match(r.todo[0], /「甲」.*作品声明.*AI 生成.*不声明原创.*不勾「头条首发」.*72 小时.*没有封面/);
  assert.match(r.todo[1], /「乙」结果不确定.*resolve "b\.md" --status <draft\|none> --confirmed/);
  const text = formatReport(r, { root: 'R', stateFile: 'S', today: '2026-12-21' });
  assert.match(text, /【入草稿箱 2026-12-21】轨道目录：R｜账本：S/);
  assert.match(text, /1\. \[draft\]  SAVED_VIA_API  「甲」  pgc_id=1  https:\/\/mp\.toutiao\.com\/x\?pgc_id=1  已存入  截图：s\.png/);
  assert.match(text, /3\. \[skipped\]  ALREADY_DRAFT  「丙」  已于昨天存入/);
  assert.match(text, /发布前人工待办：\n  - 「甲」/);
  assert.ok(text.endsWith('退出码 12'));
});

// ========== B. 命令行（假依赖）==========
test('内容闸：redline 缺失或不是 PASS 的稿被跳过，不启动浏览器、不触网，退出码 3', async () => {
  const root = makeTrack('gate-redline');
  const missing = writeDraft(root, 'missing', { redline: null });
  const cond = writeDraft(root, 'cond', { redline: 'CONDITIONAL' });
  const { deps, log } = makeDeps();
  const c = capture();
  const r = await run([missing, cond, '--json'], c.io, deps);
  assert.equal(r.exitCode, 3);
  assert.deepEqual(r.report.files.map(f => f.code), ['REDLINE_NOT_PASS', 'REDLINE_NOT_PASS']);
  assert.match(r.report.files[0].note, /缺少 missing\.redline\.json/);
  assert.match(r.report.files[1].note, /verdict 是「CONDITIONAL」/);
  assert.equal(log.launch, 0);
  assert.equal(log.saveDraft.length, 0);
  assert.ok(!exists(path.join(root, 'data')), '账本目录都没建');
});

test('内容闸：真实机检有错误的稿记 LINT_FAILED，note 带前 3 条错误；红线没过的稿不再跑机检', async () => {
  const root = makeTrack('gate-lint');
  const bad = writeDraft(root, 'bad', { body: '太短的正文。' });
  const { deps, log } = makeDeps();
  let lintCalls = 0;
  const realLint = realDeps().lint;
  deps.lint = (file, rootDir, today) => { lintCalls += 1; return realLint(file, rootDir, today); };
  const noRedline = writeDraft(root, 'nored', { redline: null });
  const c = capture();
  const r = await run([bad, noRedline, '--json'], c.io, deps);
  assert.equal(r.exitCode, 3);
  assert.equal(r.report.files[0].code, 'LINT_FAILED');
  assert.equal(r.report.files[0].status, 'skipped');
  assert.match(r.report.files[0].note, /^机检有 \d+ 项错误：\[BODY_LENGTH\]/);
  assert.ok(r.report.files[0].note.split('；').length <= 4, '只带前 3 条');
  assert.equal(r.report.files[1].code, 'REDLINE_NOT_PASS');
  assert.equal(lintCalls, 1, '红线没过的稿不跑机检');
  assert.equal(log.launch, 0);
});

test('首次测试闸：requireTestOk 为 true 且没有 TEST_OK → 全部跳过、不启动浏览器，note 写明做法；requireTestOk 为 false 时放行', async () => {
  const root = makeTrack('gate-test', { testOk: false });
  const a = writeDraft(root, 'a');
  const b = writeDraft(root, 'b');
  const { deps, log } = makeDeps();
  const c = capture();
  const r = await run([a, b, '--json'], c.io, deps);
  assert.equal(r.exitCode, 3);
  assert.deepEqual(r.report.files.map(f => f.code), ['TEST_GATE', 'TEST_GATE']);
  assert.match(r.report.files[0].note, /【勿发-测试】/);
  assert.match(r.report.files[0].note, /TEST_OK/);
  assert.match(r.report.files[0].note, /草稿而不是已发布/);
  assert.equal(log.launch, 0);
  const r2 = await run([a, '--json', '--root', root], capture().io, makeDeps().deps);
  assert.equal(r2.report.files[0].code, 'TEST_GATE');
  // 关掉测试闸后放行
  const root2 = makeTrack('gate-test-off', { testOk: false, publish: { requireTestOk: false } });
  const f2 = writeDraft(root2, 'a');
  const d2 = makeDeps();
  const r3 = await run([f2, '--json'], capture().io, d2.deps);
  assert.equal(r3.exitCode, 0);
  assert.equal(r3.report.files[0].status, 'draft');
  assert.equal(d2.log.launch, 1);
});

test('账本判定：已入草稿 ALREADY_DRAFT 退出码 0，不启动浏览器', async () => {
  const root = makeTrack('ledger-draft');
  const file = writeDraft(root, 'a');
  const P = seedLedger(root, [[articleKey(fs.readFileSync(file, 'utf8')), { status: 'draft', adapterStatus: 'SAVED_VIA_API', itemId: '1' }]]);
  const { deps, log } = makeDeps();
  const c = capture();
  const r = await run([file], c.io, deps);
  assert.equal(r.exitCode, 0);
  assert.equal(r.report.files[0].code, 'ALREADY_DRAFT');
  assert.match(r.report.files[0].note, /存入草稿箱（1）/);
  assert.equal(log.launch, 0);
  assert.ok(!c.outText().includes('发布前人工待办'), '没入箱就没有待办');
  assert.ok(exists(P.stateFile));
});

test('账本判定：结果不确定锁定 UNCERTAIN_LOCKED 退出码 12，不启动浏览器，不重发', async () => {
  const root = makeTrack('ledger-uncertain');
  const file = writeDraft(root, 'a');
  seedLedger(root, [[articleKey(fs.readFileSync(file, 'utf8')), { status: 'uncertain', adapterStatus: 'FOUND_IN_ARTICLE_LIST', note: '请核对' }]]);
  const { deps, log } = makeDeps();
  const c = capture();
  const r = await run([file, '--json'], c.io, deps);
  assert.equal(r.exitCode, 12);
  assert.equal(r.report.files[0].code, 'UNCERTAIN_LOCKED');
  assert.match(r.report.files[0].note, /resolve --confirmed/);
  assert.equal(r.report.todo.length, 1);
  assert.match(r.report.todo[0], /resolve/);
  assert.equal(log.launch, 0);
});

test('账本判定：日限 SKIPPED_DAILY_LIMIT、连续失败熔断 SKIPPED_FUSE_FAILURES、风控信号 SKIPPED_FUSE_RISK，都是退出码 3 且不启动浏览器', async () => {
  const mk = async (name, records) => {
    const root = makeTrack(name);
    const file = writeDraft(root, 'a');
    seedLedger(root, records);
    const { deps, log } = makeDeps();
    const r = await run([file, '--json'], capture().io, deps);
    return { r, log };
  };
  const drafts = ['a', 'b', 'c', 'd'].map(k => [k, { status: 'draft', adapterStatus: 'SAVED_VIA_API', itemId: k }]);
  const lim = await mk('ledger-limit', drafts);
  assert.equal(lim.r.exitCode, 3);
  assert.equal(lim.r.report.files[0].code, 'SKIPPED_DAILY_LIMIT');
  assert.match(lim.r.report.files[0].note, /已入草稿 4 篇（上限 4）/);
  assert.equal(lim.log.launch, 0);
  const fuse = await mk('ledger-fuse', [['x', { status: 'failed', adapterStatus: 'SAVE_ERR_1' }], ['y', { status: 'failed', adapterStatus: 'SAVE_ERR_2' }]]);
  assert.equal(fuse.r.report.files[0].code, 'SKIPPED_FUSE_FAILURES');
  assert.match(fuse.r.report.files[0].note, /连续失败 2 次（上限 2）/);
  assert.equal(fuse.log.launch, 0);
  const risk = await mk('ledger-risk', [['x', { status: 'failed', adapterStatus: 'IP_RISK_7050' }]]);
  assert.equal(risk.r.report.files[0].code, 'SKIPPED_FUSE_RISK');
  assert.match(risk.r.report.files[0].note, /IP_RISK_7050/);
  assert.equal(risk.log.launch, 0);
  // 日限可以在 config.json 里调低（不能通过命令行参数绕过）
  const root = makeTrack('ledger-limit-2', { publish: { dailyLimit: 1 } });
  const file = writeDraft(root, 'a');
  seedLedger(root, [['a', { status: 'draft', adapterStatus: 'SAVED_VIA_API', itemId: 'a' }]]);
  const r = await run([file, '--json'], capture().io, makeDeps().deps);
  assert.equal(r.report.files[0].code, 'SKIPPED_DAILY_LIMIT');
  assert.match(r.report.files[0].note, /上限 1/);
});

test('登录态：未登录 → 全部 NEED_LOGIN，退出码 10，saveDraft 没被调用，不写任何东西', async () => {
  const root = makeTrack('login');
  const a = writeDraft(root, 'a');
  const b = writeDraft(root, 'b');
  const { deps, log } = makeDeps({ loginOk: false });
  const c = capture();
  const r = await run([a, b, '--json'], c.io, deps);
  assert.equal(r.exitCode, 10);
  assert.deepEqual(r.report.files.map(f => [f.status, f.code]), [['skipped', 'NEED_LOGIN'], ['skipped', 'NEED_LOGIN']]);
  assert.match(r.report.files[0].note, /push\.mjs login/);
  assert.equal(log.launch, 1, '整批只启动一次');
  assert.equal(log.checkLogin, 1);
  assert.equal(log.egress, 0, '未登录不做出口自检');
  assert.equal(log.saveDraft.length, 0);
  assert.equal(log.close, 1);
  assert.ok(!exists(path.join(root, 'data')), '账本、锁、截图都不写');
});

test('出口自检不通过 → 退出码 2、零写入：没有账本、没有锁、没有截图，saveDraft 没被调用', async () => {
  const root = makeTrack('egress');
  const a = writeDraft(root, 'a');
  const b = writeDraft(root, 'b');
  const { deps, log } = makeDeps({ egressOk: false });
  const c = capture();
  const r = await run([a, b, '--json'], c.io, deps);
  assert.equal(r.exitCode, 2);
  assert.deepEqual(r.report.files.map(f => f.code), ['SKIPPED_EGRESS', 'SKIPPED_EGRESS']);
  assert.match(r.report.files[0].note, /零写入/);
  assert.equal(log.egress, 1);
  assert.equal(log.saveDraft.length, 0);
  assert.deepEqual(log.sleep, []);
  assert.equal(log.close, 1);
  assert.ok(!exists(path.join(root, 'data')), '账本、锁、截图都不写');
});

test('正常：两稿都成功，退出码 0，账本两条 draft；整批只启动一次浏览器、锁已释放；人读报告逐稿一行带待办', async () => {
  const root = makeTrack('ok');
  const a = writeDraft(root, 'a', { title: '稿件甲' });
  const b = writeDraft(root, 'b', { title: '稿件乙' });
  const { deps, log } = makeDeps();
  const c = capture();
  const r = await run([a, b], c.io, deps);
  assert.equal(r.exitCode, 0);
  assert.deepEqual(r.report.files.map(f => [f.status, f.code, f.pgcId]), [['draft', 'SAVED_VIA_API', '7450001'], ['draft', 'SAVED_VIA_API', '7450002']]);
  assert.equal(log.launch, 1);
  assert.equal(log.checkLogin, 1);
  assert.equal(log.egress, 1);
  assert.equal(log.saveDraft.length, 2);
  assert.equal(log.saveDraft[0].title, '稿件甲');
  assert.ok(SENTENCES.some(s => log.saveDraft[0].bodyMd.includes(s)) && !log.saveDraft[0].bodyMd.includes('title:'), '传给适配器的是去掉 frontmatter 的正文');
  assert.equal(log.sleep.length, 2);
  for (const ms of log.sleep) assert.ok(ms >= 3000 && ms <= 7000, `间隔要在 3~7 秒：${ms}`);
  assert.equal(log.close, 1);
  const P = publishPaths(loadPublishConfig(root));
  assert.ok(!exists(P.lockFile), '锁已释放');
  const st = S.loadState(P.stateFile);
  const recs = Object.values(st.articles).map(x => x.platforms.toutiao);
  assert.equal(recs.length, 2);
  assert.ok(recs.every(x => x.status === 'draft' && x.adapterStatus === 'SAVED_VIA_API'));
  assert.equal(recs[0].itemId, '7450001');
  assert.equal(S.dayStats(st, 'toutiao').drafts, 2);
  const text = c.outText();
  assert.match(text, /1\. \[draft\]  SAVED_VIA_API  「稿件甲」  pgc_id=7450001  https:\/\/mp\.toutiao\.com\/profile_v4\/graphic\/publish\?pgc_id=7450001  已存入头条草稿箱  截图：shot-1\.png/);
  assert.match(text, /发布前人工待办：\n  - 「稿件甲」[\s\S]*「AI 生成」[\s\S]*\n  - 「稿件乙」/);
  assert.ok(text.endsWith('退出码 0'));
});

test('第一稿失败后本批停止：第二稿记 SKIPPED_AFTER_FAILURE，saveDraft 只调用一次，账本一条 failed，锁已释放，退出码 3', async () => {
  const root = makeTrack('stop');
  const a = writeDraft(root, 'a');
  const b = writeDraft(root, 'b');
  const c2 = writeDraft(root, 'c');
  const { deps, log } = makeDeps({ results: [{ status: 'failed', adapterStatus: 'IP_RISK_7050', itemId: '', url: '', screenshot: 'shot-1.png', note: '头条保存草稿返回错误 7050' }] });
  const c = capture();
  const r = await run([a, b, c2, '--json'], c.io, deps);
  assert.equal(r.exitCode, 3);
  assert.deepEqual(r.report.files.map(f => [f.status, f.code]), [['failed', 'IP_RISK_7050'], ['skipped', 'SKIPPED_AFTER_FAILURE'], ['skipped', 'SKIPPED_AFTER_FAILURE']]);
  assert.match(r.report.files[1].note, /前一稿「a」结果为 failed（IP_RISK_7050），本批停止/);
  assert.equal(log.saveDraft.length, 1);
  assert.equal(log.sleep.length, 1, '第二稿不再等待');
  const st = readLedger(root);
  assert.equal(Object.keys(st.articles).length, 1);
  assert.equal(Object.values(st.articles)[0].platforms.toutiao.status, 'failed');
  assert.equal(S.dayStats(st, 'toutiao').riskSignal, 'IP_RISK_7050');
  assert.ok(!exists(publishPaths(loadPublishConfig(root)).lockFile));
  assert.equal(r.report.todo.length, 0);
});

test('结果不确定（uncertain）→ 退出码 12，待办给出 resolve 做法，本批停止；适配器抛异常也记 uncertain', async () => {
  const root = makeTrack('uncertain');
  const a = writeDraft(root, 'a');
  const b = writeDraft(root, 'b');
  const { deps, log } = makeDeps({ results: [{ status: 'uncertain', adapterStatus: 'FOUND_IN_ARTICLE_LIST', itemId: '9', url: 'https://mp.toutiao.com/x?pgc_id=9', screenshot: '', note: '可能已被直接发出' }] });
  const c = capture();
  const r = await run([a, b, '--json'], c.io, deps);
  assert.equal(r.exitCode, 12);
  assert.deepEqual(r.report.files.map(f => [f.status, f.code]), [['uncertain', 'FOUND_IN_ARTICLE_LIST'], ['skipped', 'SKIPPED_AFTER_FAILURE']]);
  assert.equal(r.report.todo.length, 1);
  assert.match(r.report.todo[0], /「a」结果不确定.*resolve .*--status <draft\|none> --confirmed/);
  assert.equal(Object.values(readLedger(root).articles)[0].platforms.toutiao.status, 'uncertain');
  assert.equal(log.saveDraft.length, 1);
  // 适配器抛异常：请求可能已发出，记 uncertain EXCEPTION
  const root2 = makeTrack('uncertain-exc');
  const f2 = writeDraft(root2, 'a');
  const d2 = makeDeps({ results: [{ throw: new Error('页面崩溃') }] });
  const r2 = await run([f2, '--json'], capture().io, d2.deps);
  assert.equal(r2.exitCode, 12);
  assert.equal(r2.report.files[0].status, 'uncertain');
  assert.equal(r2.report.files[0].code, 'EXCEPTION');
  assert.match(r2.report.files[0].note, /执行异常：页面崩溃/);
  assert.equal(Object.values(readLedger(root2).articles)[0].platforms.toutiao.status, 'uncertain');
  assert.ok(!exists(publishPaths(loadPublishConfig(root2)).lockFile), '抛异常也释放锁');
});

test('--json：stdout 只有 { files, todo, exitCode }，files 元素只有约定字段；过程日志走 stderr', async () => {
  const root = makeTrack('json');
  const a = writeDraft(root, 'a');
  const b = writeDraft(root, 'b', { redline: 'FAIL' });
  const { deps } = makeDeps();
  const c = capture();
  const r = await run([a, b, '--json'], c.io, deps);
  const parsed = JSON.parse(c.outText());
  assert.deepEqual(parsed, r.report);
  assert.equal(parsed.exitCode, 3);
  assert.deepEqual(Object.keys(parsed), ['files', 'todo', 'exitCode']);
  assert.deepEqual(Object.keys(parsed.files[0]).sort(), ['adapter', 'code', 'file', 'note', 'pgcId', 'screenshot', 'status', 'title', 'url']);
  assert.equal(parsed.files[0].file, a);
  assert.equal(parsed.files[0].title, 'a');
  assert.ok(c.errText().includes('可入箱 1 篇'), '过程日志在 stderr');
  assert.ok(!c.outText().includes('可入箱'));
});

test('发布锁被占用 → 中文错误、退出码 1、不入箱、不写账本', async () => {
  const root = makeTrack('lock');
  const a = writeDraft(root, 'a');
  const P = publishPaths(loadPublishConfig(root));
  const got = acquireLock(P.lockFile);
  assert.equal(got.acquired, true);
  try {
    const { deps, log } = makeDeps();
    const c = capture();
    const r = await run([a], c.io, deps);
    assert.equal(r.exitCode, 1);
    assert.match(c.errText(), new RegExp(`已有发布进程在运行（pid ${process.pid}）`));
    assert.equal(log.saveDraft.length, 0);
    assert.equal(log.close, 1);
    assert.ok(!exists(P.stateFile));
  } finally {
    releaseLock(P.lockFile);
  }
  // 残锁（持有者已不在）会被清掉，照常入箱
  fs.writeFileSync(P.lockFile, JSON.stringify({ pid: 999999999, startedAt: 'x' }));
  const d2 = makeDeps();
  const r2 = await run([a], capture().io, d2.deps);
  assert.equal(r2.exitCode, 0);
  assert.equal(d2.log.saveDraft.length, 1);
});

test('入箱前按当下账本再判一次：日限只够一篇时第二篇记 SKIPPED_DAILY_LIMIT，不多存', async () => {
  const root = makeTrack('recheck', { publish: { dailyLimit: 1 } });
  const a = writeDraft(root, 'a');
  const b = writeDraft(root, 'b');
  const { deps, log } = makeDeps();
  const r = await run([a, b, '--json'], capture().io, deps);
  assert.equal(r.exitCode, 3);
  assert.deepEqual(r.report.files.map(f => [f.status, f.code]), [['draft', 'SAVED_VIA_API'], ['skipped', 'SKIPPED_DAILY_LIMIT']]);
  assert.equal(log.saveDraft.length, 1);
  assert.equal(S.dayStats(readLedger(root), 'toutiao').drafts, 1);
});

test('status：输出今日账本（已入草稿篇数、尝试次数、连续失败、风控信号）；--json 结构', async () => {
  const root = makeTrack('status');
  const a = writeDraft(root, 'a');
  const b = writeDraft(root, 'b');
  await run([a, b, '--json'], capture().io, makeDeps().deps);
  const c = capture();
  const r = await run(['status', '--json', '--root', root], c.io, makeDeps().deps);
  assert.equal(r.exitCode, 0);
  const parsed = JSON.parse(c.outText());
  assert.deepEqual(parsed, r.report);
  assert.equal(parsed.today.drafts, 2);
  assert.equal(parsed.today.attempts, 2);
  assert.equal(parsed.today.consecutiveFailures, 0);
  assert.equal(parsed.today.riskSignal, '');
  assert.equal(parsed.dailyLimit, 4);
  assert.equal(parsed.maxConsecutiveFailures, 2);
  assert.equal(parsed.stateFile, publishPaths(loadPublishConfig(root)).stateFile);
  assert.match(parsed.date, /^\d{4}-\d{2}-\d{2}$/);
  const h = capture();
  await run(['status', '--root', root], h.io, makeDeps().deps);
  assert.match(h.outText(), /今日账本（\d{4}-\d{2}-\d{2}，Asia\/Shanghai）/);
  assert.match(h.outText(), /已入草稿 2 篇（日限 4）｜今日尝试 2 次｜连续失败 0 次（上限 2）｜风控信号：无｜最近状态：SAVED_VIA_API/);
});

test('resolve：必须带 --confirmed 与合法 --status；none 清除记录后可重跑入箱，draft 记为人工确认后重跑得 ALREADY_DRAFT', async () => {
  const root = makeTrack('resolve');
  const a = writeDraft(root, 'a');
  await run([a, '--json'], capture().io, makeDeps({ results: [{ status: 'uncertain', adapterStatus: 'SAVE_UNCONFIRMED', note: '没响应' }] }).deps);
  const P = publishPaths(loadPublishConfig(root));
  // 不带 --confirmed：退出码 1，账本不动
  let c = capture();
  let r = await run(['resolve', a, '--status', 'none'], c.io, makeDeps().deps);
  assert.equal(r.exitCode, 1);
  assert.match(c.errText(), /--confirmed/);
  assert.equal(Object.values(readLedger(root).articles)[0].platforms.toutiao.status, 'uncertain');
  // --status 不合法
  r = await run(['resolve', a, '--status', 'published', '--confirmed'], capture().io, makeDeps().deps);
  assert.equal(r.exitCode, 1);
  r = await run(['resolve', a, '--confirmed'], capture().io, makeDeps().deps);
  assert.equal(r.exitCode, 1);
  r = await run(['resolve', path.join(root, 'nope.md'), '--status', 'none', '--confirmed'], capture().io, makeDeps().deps);
  assert.equal(r.exitCode, 1);
  // --status none --confirmed：记录清除，重跑会再次入箱
  c = capture();
  r = await run(['resolve', a, '--status', 'none', '--confirmed', '--root', root], c.io, makeDeps().deps);
  assert.equal(r.exitCode, 0);
  assert.match(c.outText(), /已把「a」记为「未存入，可重跑」/);
  assert.equal(S.platformRecord(readLedger(root), articleKey(fs.readFileSync(a, 'utf8')), 'toutiao'), null);
  const d2 = makeDeps();
  r = await run([a, '--json'], capture().io, d2.deps);
  assert.equal(r.exitCode, 0);
  assert.equal(d2.log.saveDraft.length, 1, '清除后重新入箱');
  // --status draft --confirmed：记为人工确认，重跑得 ALREADY_DRAFT
  c = capture();
  r = await run(['resolve', a, '--status', 'draft', '--confirmed'], c.io, makeDeps().deps);
  assert.equal(r.exitCode, 0);
  assert.match(c.outText(), /已把「a」记为「已在草稿箱」/);
  assert.equal(S.platformRecord(readLedger(root), articleKey(fs.readFileSync(a, 'utf8')), 'toutiao').adapterStatus, 'MANUAL_CONFIRMED');
  const d3 = makeDeps();
  r = await run([a, '--json'], capture().io, d3.deps);
  assert.equal(r.exitCode, 0);
  assert.equal(r.report.files[0].code, 'ALREADY_DRAFT');
  assert.equal(d3.log.launch, 0);
  assert.equal(S.dayStats(readLedger(root), 'toutiao').drafts, 2, '人工确认 draft 也计入今日篇数');
});

test('check：已登录退出码 0、未登录退出码 10；--json 输出 { ok, note }；浏览器会关闭', async () => {
  const root = makeTrack('check');
  const okD = makeDeps();
  let c = capture();
  let r = await run(['check', '--json', '--root', root], c.io, okD.deps);
  assert.equal(r.exitCode, 0);
  assert.deepEqual(JSON.parse(c.outText()), { ok: true, note: '已登录头条号：测试号' });
  assert.equal(okD.log.launch, 1);
  assert.equal(okD.log.close, 1);
  const badD = makeDeps({ loginOk: false });
  c = capture();
  r = await run(['check', '--root', root], c.io, badD.deps);
  assert.equal(r.exitCode, 10);
  assert.match(c.outText(), /头条号：未登录/);
  assert.equal(badD.log.close, 1);
});

test('login：打开头条号登录页、提示登录方式、等窗口关闭后结束（假 launch）', async () => {
  const root = makeTrack('login-cmd');
  const { deps, log } = makeDeps();
  const c = capture();
  const r = await run(['login', '--root', root], c.io, deps);
  assert.equal(r.exitCode, 0);
  assert.deepEqual(log.goto, ['https://mp.toutiao.com/auth/page/login/']);
  assert.equal(log.launchCfg.headless, false, '登录必须有头');
  assert.equal(log.launchCfg.profileDir, path.join(root, 'profile'));
  assert.match(c.outText(), /扫码、手机验证码、密码、抖音、QQ、微信任一方式登录；登录完成后直接关闭浏览器窗口/);
  assert.match(c.outText(), /浏览器已关闭/);
});

test('用法与运行错误都是退出码 1：缺文件、文件不存在、未知参数、找不到轨道目录、config.json 的 publish 段类型不对、账本损坏', async () => {
  const root = makeTrack('usage');
  const a = writeDraft(root, 'a');
  const cases = [
    [[], /缺少稿件路径/],
    [[path.join(root, 'drafts', 'nope.md')], /找不到稿件文件/],
    [[a, '--force'], /不认识的参数：--force/],
    [[a, '--root', path.join(TMP, 'nowhere')], /轨道目录不存在/],
    [[a, '--root', TMP], /不是轨道目录（下面没有 persona\.md）/],
    [['resolve'], /resolve 需要稿件路径/],
  ];
  for (const [argv, re] of cases) {
    const c = capture();
    const r = await run([...argv, '--json'], c.io, makeDeps().deps);
    assert.equal(r.exitCode, 1, argv.join(' '));
    assert.match(c.errText(), re, argv.join(' '));
    assert.equal(c.outText(), '', '出错时 stdout 不输出');
  }
  const badCfg = makeTrack('bad-cfg', { publish: { dailyLimit: '4' } });
  const f2 = writeDraft(badCfg, 'a');
  let c = capture();
  let r = await run([f2], c.io, makeDeps().deps);
  assert.equal(r.exitCode, 1);
  assert.match(c.errText(), /publish\.dailyLimit 必须是正整数/);
  const corrupt = makeTrack('corrupt');
  const f3 = writeDraft(corrupt, 'a');
  fs.mkdirSync(path.join(corrupt, 'data'), { recursive: true });
  fs.writeFileSync(path.join(corrupt, 'data', 'state.json'), 'not json');
  c = capture();
  r = await run([f3], c.io, makeDeps().deps);
  assert.equal(r.exitCode, 1);
  assert.match(c.errText(), /账本/);
});

test('真实机检：合规稿放行进入入箱；轨道 config.json 的机检篇幅参数照命令行 lint 的口径生效', async () => {
  const root = makeTrack('real-lint');
  const a = writeDraft(root, 'a', { title: '把习惯交给环境', body: compliantBody(11, 0) });
  const b = writeDraft(root, 'b', { title: '笔记是为了想清楚', body: compliantBody(11, 1) });
  const { deps, log } = makeRealLintDeps();
  const c = capture();
  const r = await run([a, b, '--json'], c.io, deps);
  assert.equal(r.exitCode, 0, c.errText());
  assert.deepEqual(r.report.files.map(f => f.status), ['draft', 'draft']);
  assert.equal(log.saveDraft.length, 2);
  assert.equal(S.dayStats(readLedger(root), 'toutiao').drafts, 2);
  // 机检篇幅参数来自轨道 config.json（而不是 publish 段）：把 bodyMax 调小后合规稿也过不了
  const root2 = makeTrack('real-lint-2');
  fs.writeFileSync(path.join(root2, 'config.json'), JSON.stringify({ bodyMin: 100, bodyMax: 200, publish: { dataDir: path.join(root2, 'data'), profileDir: path.join(root2, 'profile') } }));
  const f2 = writeDraft(root2, 'a', { title: '把习惯交给环境' });
  const d2 = makeRealLintDeps();
  const r2 = await run([f2, '--json'], capture().io, d2.deps);
  assert.equal(r2.exitCode, 3);
  assert.equal(r2.report.files[0].code, 'LINT_FAILED');
  assert.match(r2.report.files[0].note, /BODY_LENGTH/);
  assert.equal(d2.log.launch, 0);
});

// ========== C. 配置与纯函数：三种入箱方式 ==========
test('配置：缺省 adapter 是 uia，uia 子段补缺省值；adapter 取值非法、uia 子段类型不对都抛中文错误；parseInterval', () => {
  const dflt = resolvePublishConfig(undefined);
  assert.equal(dflt.adapter, 'uia');
  assert.deepEqual(dflt.uia, { chromePath: '', loadWaitSeconds: 60, saveWaitSeconds: 90, verifyAfterSeconds: 6 });
  const c = resolvePublishConfig({ adapter: 'wechatsync', uia: { chromePath: '~/chrome.exe', loadWaitSeconds: 30, verifyAfterSeconds: 0 } });
  assert.equal(c.adapter, 'wechatsync');
  assert.deepEqual(c.uia, { chromePath: '~/chrome.exe', loadWaitSeconds: 30, saveWaitSeconds: 90, verifyAfterSeconds: 0 });
  const bad = [
    [{ adapter: 'playwright' }, /publish\.adapter 只能是 uia、wechatsync、builtin 之一，现在是 "playwright"/],
    [{ adapter: 'UIA' }, /publish\.adapter 只能是 uia、wechatsync、builtin 之一/],
    [{ adapter: 1 }, /publish\.adapter 只能是 uia、wechatsync、builtin 之一/],
    [{ uia: [] }, /publish\.uia 必须是对象/],
    [{ uia: { chromPath: 'x' } }, /publish\.uia\.chromPath 是不认识的字段/],
    [{ uia: { chromePath: 3 } }, /publish\.uia\.chromePath 必须是字符串/],
    [{ uia: { loadWaitSeconds: 0 } }, /publish\.uia\.loadWaitSeconds 必须是正整数/],
    [{ uia: { saveWaitSeconds: 2.5 } }, /publish\.uia\.saveWaitSeconds 必须是正整数/],
    [{ uia: { verifyAfterSeconds: -1 } }, /publish\.uia\.verifyAfterSeconds 必须是非负整数/],
  ];
  for (const [raw, re] of bad) assert.throws(() => resolvePublishConfig(raw), re, JSON.stringify(raw));
  assert.deepEqual(parseInterval('60-180'), { minMs: 60000, maxMs: 180000 });
  assert.throws(() => parseInterval('60'), /intervalSeconds 要写成/);
  // loadPublishConfig 把 uia.chromePath 的 ~ 展开
  const root = makeTrack('cfg-uia', { publish: { adapter: 'uia', uia: { chromePath: '~/chrome.exe' } } });
  assert.equal(loadPublishConfig(root).uia.chromePath, path.join(os.homedir(), 'chrome.exe'));
});

test('interpretUiaResult：按退出码与 RESULT.status 映射；没有 RESULT 行、被中止、启动失败；带 BOM 也能解析', () => {
  const R = (code, obj, extra = {}) => ({ code, stdout: `RESULT:${JSON.stringify(obj)}\r\n`, stderr: '', ...extra });
  const saved = interpretUiaResult(R(0, { status: 'saved', wordsShown: '1300', message: '页面显示「草稿已保存」' }));
  assert.deepEqual([saved.saved, saved.status, saved.code, saved.wordsShown], [true, 'draft', 'UIA_SAVED_VERIFIED', '1300']);
  const t = interpretUiaResult(R(5, { status: 'timeout', message: '等待 60 秒没看到「草稿已保存」，最后状态「」' }));
  assert.deepEqual([t.saved, t.status, t.code], [false, 'failed', 'UIA_TIMEOUT']);
  assert.match(t.note, /没有出现「草稿已保存」/);
  const pf = interpretUiaResult(R(4, { status: 'pasted_failed', message: '头条窗口没能切到前台，放弃粘贴正文' }));
  assert.deepEqual([pf.status, pf.code], ['failed', 'UIA_NOT_FOREGROUND']);
  assert.match(pf.note, /只有标题的草稿/);
  const nl = interpretUiaResult(R(3, { status: 'error', message: '页面没出现标题输入框（当前窗口：登录-头条号），可能未登录' }));
  assert.deepEqual([nl.status, nl.code], ['failed', 'NEED_LOGIN']);
  assert.match(nl.note, /头条号未登录.*push\.mjs login/);
  assert.deepEqual([interpretUiaResult(R(3, { status: 'error', message: '没找到正文编辑框' })).code], ['UIA_ERROR']);
  const e2 = interpretUiaResult(R(2, { status: 'error', message: '没等到头条号窗口' }));
  assert.deepEqual([e2.status, e2.code], ['failed', 'UIA_ERROR']);
  assert.match(e2.note, /没等到头条号窗口/);
  const e1 = interpretUiaResult(R(1, {}, { stdout: '', stderr: '未找到本机 Chrome 或 Edge' }));
  assert.deepEqual([e1.status, e1.code], ['failed', 'UIA_ERROR']);
  assert.match(e1.note, /没有输出 RESULT 行.*未找到本机 Chrome/);
  const enoent = interpretUiaResult({ code: null, error: 'spawnSync powershell.exe ENOENT', stdout: '', stderr: '' });
  assert.deepEqual([enoent.status, enoent.code], ['failed', 'UIA_ERROR']);
  assert.match(enoent.note, /无法启动 powershell\.exe/);
  const killed = interpretUiaResult({ code: null, signal: 'SIGTERM', stdout: '', stderr: '' });
  assert.deepEqual([killed.status, killed.code], ['uncertain', 'UIA_EXCEPTION']);
  // 退出码 0 但没写 status 也算 saved；status 与退出码冲突时以 status 为准
  assert.equal(interpretUiaResult(R(0, {})).saved, true);
  assert.equal(interpretUiaResult(R(0, { status: 'timeout', message: 'x' })).code, 'UIA_TIMEOUT');
  assert.equal(interpretUiaResult({ code: 0, stdout: '\uFEFFRESULT:{"status":"saved"}\n' }).saved, true);
});

test('findDraftList / toEpochMs / parseJsonObject / parseResultLine / clipboardFiles', () => {
  assert.deepEqual(findDraftList({ data: { draft_list: [{ title: 'a' }] } }), [{ title: 'a' }]);
  assert.deepEqual(findDraftList({ draft_list: [{ title: 'b' }] }), [{ title: 'b' }]);
  assert.deepEqual(findDraftList({ code: 0, data: { x: { draft_list: [1] } } }), [1]);
  assert.equal(findDraftList({ code: 0, data: {} }), null);
  assert.equal(findDraftList(null), null);
  assert.equal(toEpochMs(1790000000), 1790000000000);
  assert.equal(toEpochMs(1790000000000), 1790000000000);
  assert.equal(toEpochMs('1790000000'), 1790000000000);
  assert.equal(toEpochMs('2026-12-21T06:00:00Z'), Date.parse('2026-12-21T06:00:00Z'));
  assert.equal(toEpochMs(undefined), null);
  assert.equal(toEpochMs('abc'), null);
  assert.deepEqual(parseJsonObject('noise\n{"a":1}\n'), { a: 1 });
  assert.equal(parseJsonObject('nothing'), null);
  assert.equal(parseJsonObject('{bad}'), null);
  assert.deepEqual(parseResultLine('x\nRESULT:{"status":"saved"}\n'), { status: 'saved' });
  assert.equal(parseResultLine('RESULT:{bad}'), null);
  assert.equal(parseResultLine(''), null);
  assert.deepEqual(clipboardFiles('E:\\稿\\A01.md'), { htmlFile: 'E:\\稿\\A01.clipboard.html', textFile: 'E:\\稿\\A01.clipboard.txt' });
});

test('verifyDraftInBox（真实只读核对 + 假页面）：标题精确命中、未命中、同名旧稿、跳到登录页、接口没返回 draft_list', async () => {
  const EDITOR = 'https://mp.toutiao.com/profile_v4/graphic/publish';
  const now = Date.parse('2026-12-21T06:00:00Z');
  let evalArgs = null;
  const mkPage = (res, url = EDITOR) => ({ url: () => url, goto: async () => {}, evaluate: async (fn, arg) => { evalArgs = arg; return res; } });
  const recent = Math.floor(now / 1000) - 30;
  const hit = await verifyDraftInBox(mkPage({ code: 0, data: { draft_list: [{ title: '把习惯交给环境', update_time: recent }, { title: '别的', update_time: recent }] } }), '把习惯交给环境', { now: () => now });
  assert.deepEqual([hit.matched, hit.count], [true, 2]);
  assert.match(hit.note, /标题精确命中/);
  assert.equal(evalArgs, 'https://mp.toutiao.com/mp/agw/creator_center/draft_list?type=2&count=50&app_id=1231', '调的是草稿箱列表接口');
  // 标题两侧空白不参与匹配
  assert.equal((await verifyDraftInBox(mkPage({ data: { draft_list: [{ title: ' 把习惯交给环境 ' }] } }), '把习惯交给环境', { now: () => now })).matched, true);
  const miss = await verifyDraftInBox(mkPage({ data: { draft_list: [{ title: '把习惯交给环境（二）', update_time: recent }] } }), '把习惯交给环境', { now: () => now });
  assert.deepEqual([miss.matched, miss.count], [false, 1]);
  assert.match(miss.note, /没有标题为「把习惯交给环境」的草稿/);
  const stale = await verifyDraftInBox(mkPage({ data: { draft_list: [{ title: '把习惯交给环境', update_time: recent - 3600 }] } }), '把习惯交给环境', { now: () => now });
  assert.deepEqual([stale.matched, stale.count], [false, 1]);
  assert.match(stale.note, /同名草稿更新于.*不是刚入箱/);
  // 没有 update_time 字段就只看标题
  assert.equal((await verifyDraftInBox(mkPage({ data: { draft_list: [{ title: '把习惯交给环境' }] } }), '把习惯交给环境', { now: () => now })).matched, true);
  const login = await verifyDraftInBox(mkPage({}, 'https://mp.toutiao.com/auth/page/login/'), 'x', { now: () => now });
  assert.equal(login.matched, false);
  assert.match(login.note, /被跳到登录页/);
  const none = await verifyDraftInBox(mkPage({ message: 'error', code: 1 }), 'x', { now: () => now });
  assert.equal(none.matched, false);
  assert.match(none.note, /没有返回 draft_list/);
});

test('interpretWechatsyncAuth / interpretWechatsyncSync：按本机 1.2.0 的输出结构判定', () => {
  const R = (code, obj, extra = {}) => ({ code, stdout: JSON.stringify(obj, null, 2), stderr: '', ...extra });
  assert.deepEqual(interpretWechatsyncAuth(R(0, { isAuthenticated: true, username: '测试号' })), { ok: true, note: '扩展已连接，头条号已登录：测试号' });
  assert.equal(interpretWechatsyncAuth(R(0, { authenticatedCount: 1, authenticated: [{ id: 'toutiao', isAuthenticated: true }], unauthenticated: [] })).ok, true);
  const off = interpretWechatsyncAuth(R(1, { success: false, error: 'Chrome/Edge 扩展未连接 (timeout)', errorDetail: { code: 'EXTENSION_OFFLINE', recoverable: false } }));
  assert.equal(off.ok, false);
  assert.match(off.note, /扩展未连接命令行，或未配对（Chrome\/Edge 扩展未连接/);
  const nl = interpretWechatsyncAuth(R(0, { isAuthenticated: false, error: '未登录' }));
  assert.equal(nl.ok, false);
  assert.match(nl.note, /扩展未连接命令行，或未配对；或头条号没有在扩展里登录（未登录）/);
  assert.throws(() => interpretWechatsyncAuth({ code: 1, stdout: '', stderr: '不是内部或外部命令' }), /wechatsync auth 的输出不是 JSON.*不是内部或外部命令/);
  assert.throws(() => interpretWechatsyncAuth({ code: null, error: 'spawnSync wechatsync ENOENT' }), /无法运行 wechatsync/);

  const ok = interpretWechatsyncSync(R(0, { success: true, syncId: 's1', successCount: 1, failedCount: 0, results: [{ platform: 'toutiao', success: true, draftOnly: true, postUrl: 'https://x/1' }] }));
  assert.deepEqual([ok.status, ok.code, ok.url], ['draft', 'WECHATSYNC_SAVED', 'https://x/1']);
  const rl = interpretWechatsyncSync(R(0, { success: false, successCount: 0, failedCount: 1, results: [{ platform: 'toutiao', success: false, error: '操作频繁', errorDetail: { code: 'RATE_LIMITED', recoverable: false } }] }));
  assert.deepEqual([rl.status, rl.code], ['failed', 'RATE_LIMITED']);
  assert.deepEqual([interpretWechatsyncSync(R(0, { results: [{ platform: 'toutiao', success: false, error: '未登录', errorDetail: { code: 'AUTH_EXPIRED', recoverable: false } }] })).code], ['NEED_LOGIN']);
  assert.deepEqual([interpretWechatsyncSync(R(0, { results: [{ platform: 'toutiao', success: false, error: 'x', errorDetail: { code: 'EXTENSION_OFFLINE', recoverable: false } }] })).code], ['EXTENSION_OFFLINE']);
  const tl = interpretWechatsyncSync(R(0, { results: [{ platform: 'toutiao', success: false, error: '标题过长', errorDetail: { code: 'TITLE_TOO_LONG', recoverable: true, agent_hint: 'Shorten the title' } }] }));
  assert.deepEqual([tl.status, tl.code], ['failed', 'WECHATSYNC_TITLE_TOO_LONG']);
  assert.match(tl.note, /标题过长；建议：Shorten the title/);
  const top = interpretWechatsyncSync(R(1, { success: false, error: '扩展未连接', errorDetail: { code: 'EXTENSION_OFFLINE', recoverable: false } }));
  assert.deepEqual([top.status, top.code], ['failed', 'EXTENSION_OFFLINE']);
  const unc = interpretWechatsyncSync(R(1, { success: false, error: 'WebSocket 连接已断开' }));
  assert.deepEqual([unc.status, unc.code], ['uncertain', 'WECHATSYNC_UNCONFIRMED']);
  const nd = interpretWechatsyncSync(R(0, { success: true, results: [{ platform: 'toutiao', success: true, draftOnly: false, postUrl: 'https://www.toutiao.com/article/1/' }] }));
  assert.deepEqual([nd.status, nd.code], ['uncertain', 'WECHATSYNC_NOT_DRAFT_ONLY']);
  assert.deepEqual([interpretWechatsyncSync({ code: 1, stdout: 'nope' }).code], ['WECHATSYNC_ERROR']);
  // 只看 toutiao 那一项：别的平台失败不影响
  assert.equal(interpretWechatsyncSync(R(0, { success: false, results: [{ platform: 'csdn', success: false, error: 'e', errorDetail: { code: 'SYNC_FAILED', recoverable: false } }, { platform: 'toutiao', success: true, draftOnly: true }] })).status, 'draft');
});

// ========== D. 入箱方式 uia（缺省）：命令行全流程（假依赖） ==========
test('uia（缺省方式）：两篇都 saved 且草稿箱核对命中 → draft / UIA_SAVED_VERIFIED，退出码 0，账本两条；预检一次 + 每篇核对一次只读浏览器；篇间等待落在 intervalSeconds 内；临时文件已删', async () => {
  const root = makeTrack('uia-ok', { publish: { adapter: undefined, intervalSeconds: '10-20', uia: { verifyAfterSeconds: 3 } } });
  assert.equal(loadPublishConfig(root).adapter, 'uia', '配置里不写 adapter 就是 uia');
  const a = writeDraft(root, 'a', { title: '稿件甲' });
  const b = writeDraft(root, 'b', { title: '稿件乙' });
  const { deps, log } = makeDeps();
  const c = capture();
  const r = await run([a, b], c.io, deps);
  assert.equal(r.exitCode, 0, c.errText());
  assert.deepEqual(r.report.files.map(f => [f.status, f.code, f.adapter, f.pgcId, f.url]), [['draft', 'UIA_SAVED_VERIFIED', 'uia', '', ''], ['draft', 'UIA_SAVED_VERIFIED', 'uia', '', '']]);
  assert.match(r.report.files[0].note, /^普通浏览器方式入箱，草稿箱只读核对命中（页面显示「草稿已保存」，编辑器显示 1300 字；草稿箱共 3 条，标题精确命中）；草稿无封面/);
  // 传给脚本的参数与临时文件
  assert.deepEqual(log.uia.map(o => o.title), ['稿件甲', '稿件乙']);
  assert.equal(log.uia[0].profileDir, path.join(root, 'profile'), 'Profile 传技能的配置目录（登录态在这里）');
  assert.equal(log.uia[0].chromePath, '');
  assert.equal(log.uia[0].loadWaitSeconds, 60);
  assert.equal(log.uia[0].saveWaitSeconds, 90);
  assert.equal(log.uia[0].script, path.join(HERE, 'publish', 'uia-draft.ps1'));
  assert.equal(log.uia[0].htmlFile, path.join(root, 'drafts', 'a.clipboard.html'));
  assert.equal(log.uia[0].textFile, path.join(root, 'drafts', 'a.clipboard.txt'));
  assert.match(log.uiaFiles[0].html, /<p>/);
  assert.ok(!log.uiaFiles[0].html.includes('title:'), 'html 不带 frontmatter');
  assert.ok(!log.uiaFiles[0].html.includes('<h1'), 'html 不带 H1（标题单独填）');
  assert.ok(SENTENCES.some(s => log.uiaFiles[0].text.includes(s)));
  assert.ok(!log.uiaFiles[0].text.includes('<p>'), 'txt 是纯文本');
  // 等待：每篇核对前等 verifyAfterSeconds（3 秒），篇间一次 15 秒（10-20 的中点，rand=0.5），最后一篇不等
  assert.deepEqual(log.sleep, [3000, 15000, 3000]);
  // 浏览器：预检 1 次 + 每篇核对 1 次，都关掉了；内置接口路线没被调用
  assert.equal(log.launch, 3);
  assert.equal(log.close, 3);
  assert.equal(log.checkLogin, 1);
  assert.equal(log.egress, 1);
  assert.deepEqual(log.verify, ['稿件甲', '稿件乙']);
  assert.equal(log.saveDraft.length, 0);
  // 账本
  const st = readLedger(root);
  const recs = Object.values(st.articles).map(x => x.platforms.toutiao);
  assert.equal(recs.length, 2);
  assert.ok(recs.every(x => x.status === 'draft' && x.adapterStatus === 'UIA_SAVED_VERIFIED' && x.itemId === '' && x.url === ''));
  assert.equal(S.dayStats(st, 'toutiao').drafts, 2);
  // 临时文件与锁
  for (const f of ['a.clipboard.html', 'a.clipboard.txt', 'b.clipboard.html', 'b.clipboard.txt']) assert.ok(!exists(path.join(root, 'drafts', f)), f);
  assert.ok(!exists(publishPaths(loadPublishConfig(root)).lockFile));
  // 人读报告带方式名与待办
  const text = c.outText();
  assert.match(text, /1\. \[draft\]  UIA_SAVED_VERIFIED  「稿件甲」[\s\S]*?方式：uia\n/);
  assert.match(text, /2\. \[draft\]  UIA_SAVED_VERIFIED  「稿件乙」[\s\S]*?方式：uia\n/);
  assert.match(text, /发布前人工待办：\n  - 「稿件甲」/);
  assert.ok(text.endsWith('退出码 0'));
});

test('uia：--json 的 files 每项带 adapter；过程日志写明方式', async () => {
  const root = makeTrack('uia-json', { publish: { adapter: 'uia' } });
  const a = writeDraft(root, 'a');
  const { deps } = makeDeps();
  const c = capture();
  const r = await run([a, '--json'], c.io, deps);
  assert.equal(r.exitCode, 0);
  assert.deepEqual(Object.keys(r.report.files[0]).sort(), ['adapter', 'code', 'file', 'note', 'pgcId', 'screenshot', 'status', 'title', 'url']);
  assert.equal(JSON.parse(c.outText()).files[0].adapter, 'uia');
  assert.match(c.errText(), /可入箱 1 篇，方式 uia/);
  assert.ok(!c.outText().includes('可入箱'));
});

test('uia：页面已保存但草稿箱核对没命中 → uncertain / UIA_SAVED_UNVERIFIED，退出码 12，待办给 resolve，本批停止，临时文件保留并在 note 里给路径', async () => {
  const root = makeTrack('uia-unverified', { publish: { adapter: 'uia', uia: { verifyAfterSeconds: 1 } } });
  const a = writeDraft(root, 'a');
  const b = writeDraft(root, 'b');
  const { deps, log } = makeDeps({ verifyResults: [{ matched: false, note: '草稿箱 2 条里没有标题为「a」的草稿', count: 2 }] });
  const c = capture();
  const r = await run([a, b, '--json'], c.io, deps);
  assert.equal(r.exitCode, 12);
  assert.deepEqual(r.report.files.map(f => [f.status, f.code]), [['uncertain', 'UIA_SAVED_UNVERIFIED'], ['skipped', 'SKIPPED_AFTER_FAILURE']]);
  assert.match(r.report.files[0].note, /页面显示已保存但草稿箱没找到，请到头条号后台核对后 resolve.*草稿箱 2 条里没有/);
  assert.match(r.report.files[0].note, /临时正文文件保留：.*a\.clipboard\.html、.*a\.clipboard\.txt/);
  assert.equal(r.report.files[0].adapter, 'uia');
  assert.equal(r.report.todo.length, 1);
  assert.match(r.report.todo[0], /「a」结果不确定.*resolve ".*a\.md" --status <draft\|none> --confirmed/);
  assert.equal(log.uia.length, 1, '第二篇没有尝试');
  assert.deepEqual(log.verify, ['a']);
  assert.equal(log.launch, 2);
  assert.deepEqual(log.sleep, [1000]);
  const rec = Object.values(readLedger(root).articles)[0].platforms.toutiao;
  assert.deepEqual([rec.status, rec.adapterStatus], ['uncertain', 'UIA_SAVED_UNVERIFIED']);
  assert.ok(exists(path.join(root, 'drafts', 'a.clipboard.html')) && exists(path.join(root, 'drafts', 'a.clipboard.txt')), '失败时保留临时文件');
  assert.ok(!exists(path.join(root, 'drafts', 'b.clipboard.html')));
  assert.match(c.errText(), /草稿箱核对：未命中/);
  // 重跑：结果不确定锁定，不重发
  const r2 = await run([a, '--json'], capture().io, makeDeps().deps);
  assert.equal(r2.exitCode, 12);
  assert.equal(r2.report.files[0].code, 'UNCERTAIN_LOCKED');
});

test('uia：脚本两次都超时（退出码 5），中间草稿箱预核对未命中 → failed / UIA_TIMEOUT，退出码 3，本批停止；临时文件保留', async () => {
  const root = makeTrack('uia-timeout', { publish: { adapter: 'uia' } });
  const a = writeDraft(root, 'a');
  const b = writeDraft(root, 'b');
  const c2 = writeDraft(root, 'c');
  const timeout = { code: 5, stdout: 'RESULT:{"status":"timeout","wordsShown":"1300","message":"等待 90 秒没看到「草稿已保存」，最后状态「草稿保存中」"}', stderr: '' };
  const { deps, log } = makeDeps({ uiaResults: [timeout, timeout], verifyResults: [{ matched: false, note: '草稿箱 1 条里没有标题为「a」的草稿', count: 1 }] });
  const c = capture();
  const r = await run([a, b, c2, '--json'], c.io, deps);
  assert.equal(r.exitCode, 3);
  assert.deepEqual(r.report.files.map(f => [f.status, f.code]), [['failed', 'UIA_TIMEOUT'], ['skipped', 'SKIPPED_AFTER_FAILURE'], ['skipped', 'SKIPPED_AFTER_FAILURE']]);
  assert.match(r.report.files[0].note, /没有出现「草稿已保存」.*草稿保存中.*a\.clipboard\.html/);
  assert.match(r.report.files[1].note, /前一稿「a」结果为 failed（UIA_TIMEOUT），本批停止/);
  assert.equal(log.uia.length, 2, '第一次超时后对同一篇重跑了一次');
  assert.deepEqual(log.uia.map(o => o.title), ['a', 'a']);
  assert.equal(log.verify.length, 1, '重跑前只读预核对一次');
  assert.equal(log.launch, 2, '预检一次 + 预核对的只读浏览器一次');
  assert.equal(log.close, 2);
  assert.deepEqual(log.sleep, [20000], '只等了重跑前的 20 秒，没有核对后等待，也没有篇间等待');
  const st = readLedger(root);
  const rec = Object.values(st.articles)[0].platforms.toutiao;
  assert.deepEqual([rec.status, rec.adapterStatus], ['failed', 'UIA_TIMEOUT']);
  assert.equal(S.dayStats(st, 'toutiao').consecutiveFailures, 1);
  assert.ok(exists(path.join(root, 'drafts', 'a.clipboard.txt')));
  assert.ok(!exists(publishPaths(loadPublishConfig(root)).lockFile), '锁已释放');
});

test('uia：脚本第一次超时（退出码 5），草稿箱预核对已命中 → 不重跑，draft / UIA_SAVED_VERIFIED，退出码 0', async () => {
  const root = makeTrack('uia-timeout-saved', { publish: { adapter: 'uia' } });
  const a = writeDraft(root, 'a');
  const { deps, log } = makeDeps({ uiaResults: [{ code: 5, stdout: 'RESULT:{"status":"timeout","wordsShown":"","message":"等待 90 秒没看到「草稿已保存」，最后状态「」"}', stderr: '' }] });
  const c = capture();
  const r = await run([a, '--json'], c.io, deps);
  assert.equal(r.exitCode, 0, c.errText());
  assert.deepEqual(r.report.files.map(f => [f.status, f.code]), [['draft', 'UIA_SAVED_VERIFIED']]);
  assert.match(r.report.files[0].note, /第一次页面没出现保存状态.*核对：草稿箱共 3 条，标题精确命中/);
  assert.equal(log.uia.length, 1, '草稿箱里已经有了，不再粘一遍');
  assert.equal(log.verify.length, 1);
  assert.ok(!exists(path.join(root, 'drafts', 'a.clipboard.txt')), '成功后临时文件已删');
});

test('uia：脚本退出码 3 且 message 含「未登录」→ NEED_LOGIN，退出码 10，本批停止，账本记 NEED_LOGIN 当天熔断；退出码 3 不含未登录 → UIA_ERROR 退出码 3', async () => {
  const root = makeTrack('uia-login', { publish: { adapter: 'uia' } });
  const a = writeDraft(root, 'a');
  const b = writeDraft(root, 'b');
  const { deps, log } = makeDeps({ uiaResults: [{ code: 3, stdout: 'RESULT:{"status":"error","message":"页面没出现标题输入框（当前窗口：登录-头条号），可能未登录"}', stderr: '' }] });
  const r = await run([a, b, '--json'], capture().io, deps);
  assert.equal(r.exitCode, 10);
  assert.deepEqual(r.report.files.map(f => [f.status, f.code]), [['failed', 'NEED_LOGIN'], ['skipped', 'SKIPPED_AFTER_FAILURE']]);
  assert.match(r.report.files[0].note, /头条号未登录.*push\.mjs login/);
  assert.equal(log.uia.length, 1);
  assert.equal(log.verify.length, 0);
  assert.equal(S.dayStats(readLedger(root), 'toutiao').riskSignal, 'NEED_LOGIN');
  // 当天再跑第二篇：风控 / 登录信号熔断
  const r2 = await run([b, '--json'], capture().io, makeDeps().deps);
  assert.equal(r2.exitCode, 3);
  assert.equal(r2.report.files[0].code, 'SKIPPED_FUSE_RISK');
  // 退出码 3 但不是未登录：UIA_ERROR，退出码 3
  const root2 = makeTrack('uia-elem', { publish: { adapter: 'uia' } });
  const a2 = writeDraft(root2, 'a');
  const d2 = makeDeps({ uiaResults: [{ code: 3, stdout: 'RESULT:{"status":"error","message":"没找到正文编辑框"}', stderr: '' }] });
  const r3 = await run([a2, '--json'], capture().io, d2.deps);
  assert.equal(r3.exitCode, 3);
  assert.deepEqual([r3.report.files[0].status, r3.report.files[0].code], ['failed', 'UIA_ERROR']);
});

test('uia：非 Windows 平台 → 中文报错「uia 方式只支持 Windows」，退出码 1；不起浏览器、不调脚本、不写账本', async () => {
  const root = makeTrack('uia-platform', { publish: { adapter: 'uia' } });
  const a = writeDraft(root, 'a');
  const { deps, log } = makeDeps();
  deps.platform = () => 'linux';
  const c = capture();
  const r = await run([a, '--json'], c.io, deps);
  assert.equal(r.exitCode, 1);
  assert.match(c.errText(), /错误：uia 方式只支持 Windows/);
  assert.equal(c.outText(), '');
  assert.equal(log.launch, 0);
  assert.equal(log.uia.length, 0);
  assert.ok(!exists(path.join(root, 'data')));
});

test('uia：入箱前的只读预检沿用——未登录 → 全部 NEED_LOGIN 退出码 10 零写入（预检浏览器已关、脚本没被调用）；出口不通过 → 退出码 2 零写入；锁被占 → 退出码 1', async () => {
  const root = makeTrack('uia-precheck', { publish: { adapter: 'uia' } });
  const a = writeDraft(root, 'a');
  const b = writeDraft(root, 'b');
  const d1 = makeDeps({ loginOk: false });
  let r = await run([a, b, '--json'], capture().io, d1.deps);
  assert.equal(r.exitCode, 10);
  assert.deepEqual(r.report.files.map(f => [f.status, f.code]), [['skipped', 'NEED_LOGIN'], ['skipped', 'NEED_LOGIN']]);
  assert.equal(d1.log.launch, 1);
  assert.equal(d1.log.close, 1, '预检浏览器已关闭');
  assert.equal(d1.log.egress, 0);
  assert.equal(d1.log.uia.length, 0);
  assert.ok(!exists(path.join(root, 'data')));
  const d2 = makeDeps({ egressOk: false });
  r = await run([a, b, '--json'], capture().io, d2.deps);
  assert.equal(r.exitCode, 2);
  assert.deepEqual(r.report.files.map(f => f.code), ['SKIPPED_EGRESS', 'SKIPPED_EGRESS']);
  assert.equal(d2.log.uia.length, 0);
  assert.equal(d2.log.close, 1);
  assert.ok(!exists(path.join(root, 'data')));
  const P = publishPaths(loadPublishConfig(root));
  const got = acquireLock(P.lockFile);
  try {
    const d3 = makeDeps();
    const c = capture();
    r = await run([a, '--json'], c.io, d3.deps);
    assert.equal(r.exitCode, 1);
    assert.match(c.errText(), /已有发布进程在运行/);
    assert.equal(d3.log.uia.length, 0, '没取到锁就不调脚本');
    assert.equal(d3.log.close, 1);
    assert.ok(!exists(P.stateFile));
  } finally {
    releaseLock(P.lockFile);
  }
});

test('uia：正文含 <img> → 在启动入箱脚本之前拒存 IMAGE_IN_BODY，不写临时文件', async () => {
  const root = makeTrack('uia-img', { publish: { adapter: 'uia' } });
  const a = writeDraft(root, 'a', { body: `${compliantBody()}\n\n![配图](https://example.com/a.png)` });
  const { deps, log } = makeDeps();
  const r = await run([a, '--json'], capture().io, deps);
  assert.equal(r.exitCode, 3);
  assert.deepEqual([r.report.files[0].status, r.report.files[0].code], ['failed', 'IMAGE_IN_BODY']);
  assert.ok(!/临时正文文件保留/.test(r.report.files[0].note));
  assert.equal(log.uia.length, 0);
  assert.ok(!exists(path.join(root, 'drafts', 'a.clipboard.html')));
});

test('uia：核对浏览器起不来 → 等 3 秒重试一次；重试成功照常核对；两次都失败记 uncertain / UIA_SAVED_UNVERIFIED', async () => {
  const root = makeTrack('uia-verify-launch', { publish: { adapter: 'uia', uia: { verifyAfterSeconds: 0 } } });
  const a = writeDraft(root, 'a');
  const { deps, log } = makeDeps();
  const baseLaunch = deps.launch;
  let n = 0;
  deps.launch = async cfg => { n += 1; if (n === 2) throw new Error('Target closed'); return baseLaunch(cfg); };
  let r = await run([a, '--json'], capture().io, deps);
  assert.equal(r.exitCode, 0, '预检是第 1 次，核对第 2 次失败、第 3 次成功');
  assert.equal(log.launch, 2, '成功的启动记 2 次（预检 + 重试后的核对）');
  assert.deepEqual(log.sleep, [0, 3000]);
  assert.deepEqual(log.verify, ['a']);
  // 两次都起不来：页面显示已保存但没核对成 → uncertain
  const b = writeDraft(root, 'b');
  const d2 = makeDeps();
  const base2 = d2.deps.launch;
  let m = 0;
  d2.deps.launch = async cfg => { m += 1; if (m >= 2) throw new Error('未找到 playwright-core'); return base2(cfg); };
  r = await run([b, '--json'], capture().io, d2.deps);
  assert.equal(r.exitCode, 12);
  assert.deepEqual([r.report.files[0].status, r.report.files[0].code], ['uncertain', 'UIA_SAVED_UNVERIFIED']);
  assert.match(r.report.files[0].note, /只读核对没做成（未找到 playwright-core）/);
  assert.equal(d2.log.close, 1, '只关掉预检那一次');
});

test('uia：uia.chromePath 配了就传给脚本，没配用顶层 chromePath 兜底；loadWait / saveWait 透传', async () => {
  const root = makeTrack('uia-chrome', { publish: { adapter: 'uia', chromePath: 'C:\\top\\chrome.exe', uia: { loadWaitSeconds: 20, saveWaitSeconds: 30 } } });
  const a = writeDraft(root, 'a');
  const { deps, log } = makeDeps();
  await run([a, '--json'], capture().io, deps);
  assert.equal(log.uia[0].chromePath, 'C:\\top\\chrome.exe');
  assert.equal(log.uia[0].loadWaitSeconds, 20);
  assert.equal(log.uia[0].saveWaitSeconds, 30);
  assert.equal(log.sleep[0], 6000, 'verifyAfterSeconds 缺省 6 秒');
  const root2 = makeTrack('uia-chrome-2', { publish: { adapter: 'uia', uia: { chromePath: '~/uia-chrome.exe' } } });
  const b = writeDraft(root2, 'a');
  const d2 = makeDeps();
  await run([b, '--json'], capture().io, d2.deps);
  assert.equal(d2.log.uia[0].chromePath, path.join(os.homedir(), 'uia-chrome.exe'));
});

// ========== E. 入箱方式 wechatsync：命令行全流程（假依赖） ==========
test('wechatsync：预检头条号未登录 / 扩展离线 → 全部 EXTENSION_OFFLINE，退出码 10，零写入，不调 sync、不起浏览器；输出不是 JSON → 中文报错退出码 1', async () => {
  const root = makeTrack('ws-off', { publish: { adapter: 'wechatsync' } });
  const a = writeDraft(root, 'a');
  const b = writeDraft(root, 'b');
  const notLogged = makeDeps({ ws: { auth: [{ code: 0, stdout: JSON.stringify({ isAuthenticated: false, error: '未登录' }), stderr: '' }] } });
  let r = await run([a, b, '--json'], capture().io, notLogged.deps);
  assert.equal(r.exitCode, 10);
  assert.deepEqual(r.report.files.map(f => [f.status, f.code, f.adapter]), [['skipped', 'EXTENSION_OFFLINE', 'wechatsync'], ['skipped', 'EXTENSION_OFFLINE', 'wechatsync']]);
  assert.match(r.report.files[0].note, /扩展未连接命令行，或未配对.*未登录.*wechatsync doctor/);
  assert.deepEqual(notLogged.log.wechatsync, [['--timeout', '180000', 'auth', 'toutiao', '--json']]);
  assert.equal(notLogged.log.launch, 0, 'wechatsync 不起技能的浏览器');
  assert.equal(notLogged.log.egress, 0, '不做出口自检');
  assert.ok(!exists(path.join(root, 'data')), '零写入');
  const offline = makeDeps({ ws: { auth: [{ code: 1, stdout: JSON.stringify({ success: false, error: 'Chrome/Edge 扩展未连接 (timeout)', errorDetail: { code: 'EXTENSION_OFFLINE', recoverable: false, agent_hint: 'Ensure Chrome/Edge is open' } }), stderr: '' }] } });
  r = await run([a, '--json'], capture().io, offline.deps);
  assert.equal(r.exitCode, 10);
  assert.equal(r.report.files[0].code, 'EXTENSION_OFFLINE');
  assert.match(r.report.files[0].note, /扩展未连接命令行，或未配对（Chrome\/Edge 扩展未连接/);
  // 不带平台名的 auth 返回 { authenticated: […] } 也认
  const list = makeDeps({ ws: { auth: [{ code: 0, stdout: JSON.stringify({ authenticatedCount: 0, authenticated: [], unauthenticated: [{ id: 'toutiao' }] }), stderr: '' }] } });
  r = await run([a, '--json'], capture().io, list.deps);
  assert.equal(r.exitCode, 10);
  assert.equal(r.report.files[0].code, 'EXTENSION_OFFLINE');
  // 命令不存在 / 输出不是 JSON：运行错误，退出码 1
  const broken = makeDeps({ ws: { auth: [{ code: 1, stdout: '', stderr: "'wechatsync' 不是内部或外部命令，也不是可运行的程序" }] } });
  const c = capture();
  r = await run([a, '--json'], c.io, broken.deps);
  assert.equal(r.exitCode, 1);
  assert.match(c.errText(), /wechatsync auth 的输出不是 JSON.*不是内部或外部命令/);
  assert.ok(!exists(path.join(root, 'data')));
});

test('wechatsync：sync 成功 → draft / WECHATSYNC_SAVED，退出码 0，账本两条，不起浏览器；命令是 --timeout <毫秒> sync <稿> -p toutiao --json；篇间等待用 intervalSeconds；人读报告带方式名', async () => {
  const root = makeTrack('ws-ok', { publish: { adapter: 'wechatsync', intervalSeconds: '10-20' } });
  const a = writeDraft(root, 'a', { title: '稿件甲' });
  const b = writeDraft(root, 'b', { title: '稿件乙' });
  const { deps, log } = makeDeps({ ws: { sync: [
    { code: 0, stdout: JSON.stringify({ success: true, syncId: 's1', title: '稿件甲', successCount: 1, failedCount: 0, results: [{ platform: 'toutiao', success: true, draftOnly: true, postUrl: 'https://mp.toutiao.com/profile_v4/graphic/publish?pgc_id=1' }] }), stderr: '' },
    { code: 0, stdout: JSON.stringify({ success: true, results: [{ platform: 'toutiao', success: true, draftOnly: true }] }), stderr: '' },
  ] } });
  const c = capture();
  const r = await run([a, b], c.io, deps);
  assert.equal(r.exitCode, 0, c.errText());
  assert.deepEqual(r.report.files.map(f => [f.status, f.code, f.adapter, f.url]), [['draft', 'WECHATSYNC_SAVED', 'wechatsync', 'https://mp.toutiao.com/profile_v4/graphic/publish?pgc_id=1'], ['draft', 'WECHATSYNC_SAVED', 'wechatsync', '']]);
  assert.match(r.report.files[0].note, /经 Wechatsync 扩展存入头条草稿箱.*草稿无封面/);
  assert.deepEqual(log.wechatsync, [
    ['--timeout', '180000', 'auth', 'toutiao', '--json'],
    ['--timeout', '180000', 'sync', a, '-p', 'toutiao', '--json'],
    ['--timeout', '180000', 'sync', b, '-p', 'toutiao', '--json'],
  ]);
  assert.equal(log.launch, 0);
  assert.equal(log.checkLogin, 0);
  assert.equal(log.egress, 0);
  assert.deepEqual(log.sleep, [15000]);
  const st = readLedger(root);
  const recs = Object.values(st.articles).map(x => x.platforms.toutiao);
  assert.equal(recs.length, 2);
  assert.ok(recs.every(x => x.status === 'draft' && x.adapterStatus === 'WECHATSYNC_SAVED'));
  assert.equal(S.dayStats(st, 'toutiao').drafts, 2);
  assert.ok(!exists(publishPaths(loadPublishConfig(root)).lockFile), '锁已释放');
  assert.match(c.outText(), /1\. \[draft\]  WECHATSYNC_SAVED  「稿件甲」[\s\S]*?方式：wechatsync\n/);
  assert.match(c.outText(), /发布前人工待办：\n  - 「稿件甲」/);
  assert.ok(c.outText().endsWith('退出码 0'));
});

test('wechatsync：RATE_LIMITED（recoverable:false）→ failed，退出码 3，本批停止，当天熔断；AUTH_EXPIRED → NEED_LOGIN 退出码 10；EXTENSION_OFFLINE → 退出码 10；其它失败与顶层 success:false', async () => {
  const mk = async (name, item) => {
    const root = makeTrack(name, { publish: { adapter: 'wechatsync' } });
    const a = writeDraft(root, 'a');
    const b = writeDraft(root, 'b');
    const { deps, log } = makeDeps({ ws: { sync: [{ code: 0, stdout: JSON.stringify({ success: false, successCount: 0, failedCount: 1, results: [item] }), stderr: '' }] } });
    const r = await run([a, b, '--json'], capture().io, deps);
    return { r, root, b, log };
  };
  const rate = await mk('ws-rate', { platform: 'toutiao', success: false, error: '操作频繁，请稍后再试', timestamp: Date.now(), errorDetail: { code: 'RATE_LIMITED', message: '操作频繁，请稍后再试', recoverable: false, agent_hint: "Rate limited by 'toutiao'. Stop retrying immediately and advise the user to try again later." } });
  assert.equal(rate.r.exitCode, 3);
  assert.deepEqual(rate.r.report.files.map(f => [f.status, f.code]), [['failed', 'RATE_LIMITED'], ['skipped', 'SKIPPED_AFTER_FAILURE']]);
  assert.match(rate.r.report.files[0].note, /头条限流（操作频繁，请稍后再试），当天不再尝试/);
  assert.equal(rate.log.wechatsync.length, 2, 'auth + 第一篇 sync，第二篇不再调');
  assert.deepEqual(rate.log.sleep, [], '失败后没有篇间等待');
  assert.equal(S.dayStats(readLedger(rate.root), 'toutiao').riskSignal, 'RATE_LIMITED');
  const again = await run([rate.b, '--json'], capture().io, makeDeps().deps);
  assert.equal(again.report.files[0].code, 'SKIPPED_FUSE_RISK');
  const auth = await mk('ws-auth-expired', { platform: 'toutiao', success: false, error: '未登录', errorDetail: { code: 'AUTH_EXPIRED', recoverable: false } });
  assert.equal(auth.r.exitCode, 10);
  assert.deepEqual(auth.r.report.files.map(f => [f.status, f.code]), [['failed', 'NEED_LOGIN'], ['skipped', 'SKIPPED_AFTER_FAILURE']]);
  const ext = await mk('ws-ext', { platform: 'toutiao', success: false, error: '扩展掉线', errorDetail: { code: 'EXTENSION_OFFLINE', recoverable: false } });
  assert.equal(ext.r.exitCode, 10);
  assert.equal(ext.r.report.files[0].code, 'EXTENSION_OFFLINE');
  // 可恢复的失败（标题过长）：failed、加 WECHATSYNC_ 前缀、本批停止
  const long = await mk('ws-title', { platform: 'toutiao', success: false, error: 'toutiao 标题不能超过 30 个字符', errorDetail: { code: 'TITLE_TOO_LONG', recoverable: true, agent_hint: 'Shorten the title' } });
  assert.equal(long.r.exitCode, 3);
  assert.deepEqual([long.r.report.files[0].status, long.r.report.files[0].code], ['failed', 'WECHATSYNC_TITLE_TOO_LONG']);
  assert.match(long.r.report.files[0].note, /Shorten the title/);
  // 顶层 success:false 且没有 errorDetail、没有 results：请求可能已发出 → uncertain
  const root = makeTrack('ws-unconfirmed', { publish: { adapter: 'wechatsync' } });
  const a = writeDraft(root, 'a');
  const u = makeDeps({ ws: { sync: [{ code: 1, stdout: JSON.stringify({ success: false, error: 'WebSocket 连接已断开' }), stderr: '' }] } });
  let r = await run([a, '--json'], capture().io, u.deps);
  assert.equal(r.exitCode, 12);
  assert.deepEqual([r.report.files[0].status, r.report.files[0].code], ['uncertain', 'WECHATSYNC_UNCONFIRMED']);
  assert.equal(Object.values(readLedger(root).articles)[0].platforms.toutiao.status, 'uncertain');
  // 扩展报告成功但 draftOnly=false：可能被直接发出 → uncertain
  const root2 = makeTrack('ws-notdraft', { publish: { adapter: 'wechatsync' } });
  const a2 = writeDraft(root2, 'a');
  const nd = makeDeps({ ws: { sync: [{ code: 0, stdout: JSON.stringify({ success: true, results: [{ platform: 'toutiao', success: true, draftOnly: false, postUrl: 'https://www.toutiao.com/article/1/' }] }), stderr: '' }] } });
  r = await run([a2, '--json'], capture().io, nd.deps);
  assert.equal(r.exitCode, 12);
  assert.equal(r.report.files[0].code, 'WECHATSYNC_NOT_DRAFT_ONLY');
  assert.equal(r.report.files[0].url, 'https://www.toutiao.com/article/1/');
});

test('wechatsync：内容闸、测试闸、账本闸照常生效（不触网、不起命令）；入箱前按当下账本再判一次', async () => {
  const root = makeTrack('ws-gates', { publish: { adapter: 'wechatsync', dailyLimit: 1 } });
  const bad = writeDraft(root, 'bad', { redline: 'FAIL' });
  const a = writeDraft(root, 'a');
  const b = writeDraft(root, 'b');
  const { deps, log } = makeDeps();
  const r = await run([bad, a, b, '--json'], capture().io, deps);
  assert.equal(r.exitCode, 3);
  assert.deepEqual(r.report.files.map(f => [f.status, f.code]), [['skipped', 'REDLINE_NOT_PASS'], ['draft', 'WECHATSYNC_SAVED'], ['skipped', 'SKIPPED_DAILY_LIMIT']]);
  assert.equal(log.wechatsync.filter(x => x.includes('sync')).length, 1);
  // 篇间等待在第一篇之后照常发生一次（60-180 的中点），第二篇入箱前按当下账本复判才被日限拦下
  assert.deepEqual(log.sleep, [120000]);
});

// ========== F. --adapter 覆盖与配置校验 ==========
test('--adapter 临时覆盖配置：配置 builtin 给 wechatsync 就走扩展路线；配置 uia 给 builtin（大小写不敏感）就走内置路线；取值非法 → 中文报错退出码 1', async () => {
  const root = makeTrack('adapter-override');
  const a = writeDraft(root, 'a');
  const w = makeDeps();
  let r = await run([a, '--adapter', 'wechatsync', '--json'], capture().io, w.deps);
  assert.equal(r.exitCode, 0);
  assert.deepEqual([r.report.files[0].status, r.report.files[0].code, r.report.files[0].adapter], ['draft', 'WECHATSYNC_SAVED', 'wechatsync']);
  assert.equal(w.log.wechatsync.length, 2);
  assert.equal(w.log.launch, 0);
  assert.equal(w.log.saveDraft.length, 0);
  const root2 = makeTrack('adapter-override-2', { publish: { adapter: 'uia' } });
  const a2 = writeDraft(root2, 'a');
  const u = makeDeps();
  r = await run([a2, '--adapter', 'BUILTIN', '--json'], capture().io, u.deps);
  assert.equal(r.exitCode, 0);
  assert.deepEqual([r.report.files[0].status, r.report.files[0].code, r.report.files[0].adapter], ['draft', 'SAVED_VIA_API', 'builtin']);
  assert.equal(u.log.saveDraft.length, 1);
  assert.equal(u.log.uia.length, 0);
  for (const v of ['foo', 'UIAA', '']) {
    const c = capture();
    r = await run([a, '--adapter', v, '--json'], c.io, makeDeps().deps);
    assert.equal(r.exitCode, 1, v);
    assert.match(c.errText(), /--adapter 只能是 uia、wechatsync、builtin 之一/);
    assert.equal(c.outText(), '');
  }
  const c = capture();
  r = await run([a, '--adapter', 'uia', '--adapter', 'builtin', '--json'], c.io, makeDeps().deps);
  assert.equal(r.exitCode, 1);
  assert.match(c.errText(), /--adapter 只能给一次/);
});

test('配置 publish.adapter 取值非法、uia 子段不合法 → 中文报错、退出码 1，不启动浏览器', async () => {
  const cases = [
    ['bad-adapter', { adapter: 'playwright' }, /publish\.adapter 只能是 uia、wechatsync、builtin 之一，现在是 "playwright"/],
    ['bad-uia-1', { uia: [] }, /publish\.uia 必须是对象/],
    ['bad-uia-2', { uia: { loadWaitSeconds: 0 } }, /publish\.uia\.loadWaitSeconds 必须是正整数/],
    ['bad-uia-3', { uia: { timout: 1 } }, /publish\.uia\.timout 是不认识的字段/],
  ];
  for (const [name, publish, re] of cases) {
    const root = makeTrack(name, { publish });
    const a = writeDraft(root, 'a');
    const { deps, log } = makeDeps();
    const c = capture();
    const r = await run([a, '--json'], c.io, deps);
    assert.equal(r.exitCode, 1, name);
    assert.match(c.errText(), re, name);
    assert.equal(log.launch, 0, name);
    assert.equal(c.outText(), '', name);
  }
});

test('builtin：代码与帮助写明 2026-12-21 实测头条返回 7050、仅作保留；--help 与无参用法同步列出 --adapter', () => {
  const help = spawnSync(process.execPath, [PUSH_PATH, 'help'], { encoding: 'utf8' });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /--adapter uia\|wechatsync\|builtin/);
  assert.match(help.stdout, /builtin = 内置接口路线，2026-12-21 实测头条返回 7050，仅作保留/);
  assert.match(help.stdout, /退出码：0 全部完成；3 部分未完成；2 出口自检不通过（零写入）；10 需登录或 Wechatsync 扩展未连接；12 有结果不确定待人工核验；1 用法或运行错误/);
  const none = spawnSync(process.execPath, [PUSH_PATH], { encoding: 'utf8' });
  assert.equal(none.status, 1);
  assert.match(none.stderr, /--adapter uia\|wechatsync\|builtin/);
});

test('真实子进程：status --json 正常退出码 0；无参数退出码 1；--help 退出码 0', () => {
  const root = makeTrack('spawn');
  const st = spawnSync(process.execPath, [PUSH_PATH, 'status', '--json', '--root', root], { encoding: 'utf8' });
  assert.equal(st.status, 0, st.stderr);
  assert.match(st.stdout, /"today"/);
  const none = spawnSync(process.execPath, [PUSH_PATH], { encoding: 'utf8' });
  assert.equal(none.status, 1);
  assert.match(none.stderr, /缺少稿件路径/);
  const help = spawnSync(process.execPath, [PUSH_PATH, '--help'], { encoding: 'utf8' });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /入草稿箱（只存草稿）/);
});
