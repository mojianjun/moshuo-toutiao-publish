#!/usr/bin/env node
/**
 * push.mjs —— 把过了红线盲测与机检的稿存入今日头条草稿箱。只存草稿，不发布。
 *
 * 用法：
 *   node scripts/push.mjs <稿.md> [更多稿.md…] [--json] [--root <轨道目录>]   入草稿箱（只存草稿）
 *   node scripts/push.mjs login                                               打开头条号登录页，登录后关闭窗口即结束
 *   node scripts/push.mjs check [--json] [--root <轨道目录>]                   只读检查登录态
 *   node scripts/push.mjs status [--json] [--root <轨道目录>]                  看今日账本
 *   node scripts/push.mjs resolve <稿.md> --status draft|none --confirmed      人工核实后改写状态
 *
 * 配置来自轨道目录 config.json 的 publish 段（缺省见 DEFAULT_PUBLISH）；轨道目录用 track.mjs 的 findRoot 定位，--root 可显式指定。
 *
 * 闸门顺序（前者不过不进后者）：
 *   1. 内容闸（不触网）：稿件同目录同名的 <稿名>.redline.json 必须存在且 verdict 为 PASS（REDLINE_NOT_PASS）；
 *      再用 lint.mjs 的 lintText 跑一遍本稿，参数与命令行 lint 相同，有错误跳过（LINT_FAILED）。
 *   2. 首次测试闸（不触网）：requireTestOk 为 true 且轨道目录下没有 TEST_OK → 全部跳过（TEST_GATE）。
 *   3. 账本判定（不触网）：按稿件内容键调用 ledger.decide → ALREADY_DRAFT / UNCERTAIN_LOCKED / SKIPPED_FUSE_RISK /
 *      SKIPPED_FUSE_FAILURES / SKIPPED_DAILY_LIMIT。内容键是 narrative 正文哈希（与 lint.mjs 的 narrative 口径一致）。
 *   4. 前三步后没有可入箱的稿：输出结果并结束，不启动浏览器。
 *   5. 登录态：持久化 Profile 浏览器整批只启动一次，checkLogin 未登录 → 全部 NEED_LOGIN，退出码 10，不写任何东西。
 *   6. 出口自检：checkEgress 不通过 → 零写入，退出码 2。
 *   7. 入箱：取发布锁（取不到报中文错误，退出码 1）。逐稿：随机等 3~7 秒 → saveDraft → record 写账本。
 *      某一稿结果不是 draft（failed 或 uncertain）：本批立即停止，其余稿记 SKIPPED_AFTER_FAILURE。最后释放锁。
 *   8. 输出：人读报告逐稿一行加「发布前人工待办」；--json 输出 { files, todo, exitCode }。
 *
 * 退出码：0 全部完成（每稿 draft 或 ALREADY_DRAFT）｜3 部分未完成｜2 出口自检不通过（零写入）｜10 需登录｜
 *        12 有结果不确定待人工核验｜1 用法或运行错误。多个原因同时存在时按 1 > 12 > 10 > 2 > 3 > 0 取最严重的那个。
 *
 * 红线（与 scripts/publish/*.cjs 一致）：只存草稿，不点发布；结果不确定的稿锁定、不重发，只有人工核实后 resolve 才解除；
 * 出口自检不通过零写入；登录失效、验证码、风控信号当天不再尝试；不提供跳过自检、调高日限的参数；
 * 不读取、不导出 Cookie，不打印请求体里的个人字段。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { findRoot, isMain, loadConfig as loadTrackConfig, normalizeText, parseCliArgs } from './track.mjs';
import { lintText, loadConfig as loadLintConfig, loadHotConfig, loadContext, factsPathFor, parseFrontmatter, parseHot } from './lint.mjs';
import { narrative, stripFrontmatter } from './lib/text.mjs';

const require = createRequire(import.meta.url);
const browser = require('./publish/browser.cjs');
const toutiaoAdapter = require('./publish/toutiao.cjs');
const { checkEgress } = require('./publish/egress.cjs');
const S = require('./publish/ledger.cjs');
const { acquireLock, releaseLock } = require('./publish/lock.cjs');

// ---------- 常量 ----------

const PLATFORM = 'toutiao';
const COMMANDS = ['login', 'check', 'status', 'resolve', 'help'];
const BOOL_FLAGS = ['json', 'confirmed', 'help'];
const KNOWN_KEYS = ['json', 'confirmed', 'help', 'h', 'root', 'status'];
const LOGIN_URL = 'https://mp.toutiao.com/auth/page/login/';
/** 头条号登录页实际提供的登录方式（口径来源：moshuo-distribute 的 cli.js，2026-12-21 复制）。 */
const LOGIN_HINT = '头条号可以扫码、手机验证码、密码、抖音、QQ、微信任一方式登录';

export const DEFAULT_PUBLISH = Object.freeze({
  dataDir: '~/.moshuo-toutiao-publish',
  profileDir: '~/.moshuo-toutiao-publish/chrome-profile',
  chromePath: '',
  windowSize: '1440,900',
  headless: false,
  dailyLimit: 4,
  maxConsecutiveFailures: 2,
  intervalSeconds: '60-180',
  requireTestOk: true,
  egress: Object.freeze({
    probeUrls: Object.freeze(['https://myip.ipip.net', 'https://4.ipw.cn']),
    geoUrl: 'http://ip-api.com/json/{ip}?fields=status,message,countryCode,country,regionName,city,isp,hosting,proxy',
    requireCountry: 'CN',
  }),
});

const TEST_GATE_NOTE = '首次测试闸未开：轨道目录下没有 TEST_OK 文件。做法：① 在 config.json 的 publish 段临时写 "requireTestOk": false，用标题带「【勿发-测试】」的稿入一次草稿箱；② 到头条号后台核对它是草稿而不是已发布；③ 在轨道目录创建 TEST_OK 文件（内容写核对日期），再把 requireTestOk 改回 true';

const USAGE = [
  '用法：',
  '  node scripts/push.mjs <稿.md> [更多稿.md…] [--json] [--root <轨道目录>]   入草稿箱（只存草稿）',
  '  node scripts/push.mjs login                                               打开头条号登录页，登录后关闭窗口即结束',
  '  node scripts/push.mjs check [--json] [--root <轨道目录>]                   只读检查登录态',
  '  node scripts/push.mjs status [--json] [--root <轨道目录>]                  看今日账本',
  '  node scripts/push.mjs resolve <稿.md> --status draft|none --confirmed      人工核实后改写状态',
  '  --json             输出机读 JSON',
  '  --root <轨道目录>  轨道目录（读 config.json 的 publish 段与 TEST_OK）；缺省时从稿件所在目录向上找第一个含 persona.md 的目录',
  '退出码：0 全部完成；3 部分未完成；2 出口自检不通过（零写入）；10 需登录；12 有结果不确定待人工核验；1 用法或运行错误',
].join('\n');

// ---------- 小工具 ----------

const isPlainObject = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const sha256Hex = data => crypto.createHash('sha256').update(data).digest('hex');

class UsageError extends Error {}

// ---------- 配置 ----------

const copyDefaults = () => ({
  ...DEFAULT_PUBLISH,
  egress: { ...DEFAULT_PUBLISH.egress, probeUrls: [...DEFAULT_PUBLISH.egress.probeUrls] },
});

/**
 * 校验并补全 config.json 的 publish 段：字段缺失逐项补默认值，类型不对抛中文错误，不认识的字段也报错（防拼错）。
 * @returns 与 DEFAULT_PUBLISH 同结构的对象（路径仍是原样，未展开 ~）。
 */
export function resolvePublishConfig(raw) {
  if (raw === undefined || raw === null) return copyDefaults();
  if (!isPlainObject(raw)) throw new Error('config.json 的 publish 段必须是一个 JSON 对象');
  const fail = (key, msg) => {
    throw new Error(`config.json 的 publish.${key} ${msg}`);
  };
  for (const k of Object.keys(raw)) if (!(k in DEFAULT_PUBLISH)) fail(k, '是不认识的字段');
  const out = copyDefaults();

  const strs = { dataDir: false, profileDir: false, chromePath: true, windowSize: false, intervalSeconds: false };
  for (const [k, allowEmpty] of Object.entries(strs)) {
    const v = raw[k];
    if (v === undefined) continue;
    if (typeof v !== 'string') fail(k, `必须是字符串，现在是 ${JSON.stringify(v)}`);
    if (!allowEmpty && !v.trim()) fail(k, '不能为空');
    out[k] = v;
  }
  if (!/^\d{1,5},\d{1,5}$/.test(out.windowSize)) fail('windowSize', `要写成 "宽,高"，例如 "1440,900"，现在是 ${JSON.stringify(out.windowSize)}`);
  const iv = /^(\d+)-(\d+)$/.exec(out.intervalSeconds);
  if (!iv || Number(iv[1]) > Number(iv[2])) fail('intervalSeconds', `要写成 "最小秒数-最大秒数"，例如 "60-180"，现在是 ${JSON.stringify(out.intervalSeconds)}`);

  for (const k of ['headless', 'requireTestOk']) {
    const v = raw[k];
    if (v === undefined) continue;
    if (typeof v !== 'boolean') fail(k, `必须是布尔值 true / false，现在是 ${JSON.stringify(v)}`);
    out[k] = v;
  }
  for (const k of ['dailyLimit', 'maxConsecutiveFailures']) {
    const v = raw[k];
    if (v === undefined) continue;
    if (!Number.isInteger(v) || v < 1) fail(k, `必须是正整数，现在是 ${JSON.stringify(v)}`);
    out[k] = v;
  }

  if (raw.egress !== undefined && raw.egress !== null) {
    const e = raw.egress;
    if (!isPlainObject(e)) fail('egress', '必须是对象');
    for (const k of Object.keys(e)) if (!(k in DEFAULT_PUBLISH.egress)) fail(`egress.${k}`, '是不认识的字段');
    if (e.probeUrls !== undefined) {
      const bad = !Array.isArray(e.probeUrls) || e.probeUrls.length === 0 || e.probeUrls.some(u => typeof u !== 'string' || !/^https?:\/\//i.test(u.trim()));
      if (bad) fail('egress.probeUrls', '必须是非空的 http(s) 地址数组');
      out.egress.probeUrls = e.probeUrls.map(u => u.trim());
    }
    if (e.geoUrl !== undefined) {
      if (typeof e.geoUrl !== 'string' || !e.geoUrl.includes('{ip}')) fail('egress.geoUrl', '必须是含 {ip} 占位符的地址字符串');
      out.egress.geoUrl = e.geoUrl;
    }
    if (e.requireCountry !== undefined) {
      if (typeof e.requireCountry !== 'string' || !/^[A-Za-z]{2}$/.test(e.requireCountry.trim())) fail('egress.requireCountry', '必须是两位国家代码，例如 "CN"');
      out.egress.requireCountry = e.requireCountry.trim();
    }
  }
  return out;
}

/**
 * 读轨道目录 config.json 的 publish 段（可缺省）。root 为空时只用默认值。
 * 返回的 dataDir / profileDir / chromePath 已展开 ~ 与环境变量成绝对路径。
 */
export function loadPublishConfig(root) {
  let data = {};
  let file = '';
  if (root) {
    file = path.join(root, 'config.json');
    if (fs.existsSync(file)) {
      try {
        data = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
      } catch (err) {
        throw new Error(`轨道目录的 config.json 不是合法 JSON（${file}）：${err.message}`);
      }
      if (!isPlainObject(data)) throw new Error(`轨道目录的 config.json 必须是一个 JSON 对象（${file}）`);
    }
  }
  const cfg = resolvePublishConfig(data.publish);
  cfg.dataDir = browser.expandHome(cfg.dataDir);
  cfg.profileDir = browser.expandHome(cfg.profileDir);
  cfg.chromePath = cfg.chromePath ? browser.expandHome(cfg.chromePath) : '';
  cfg.source = file;
  return cfg;
}

/** 账本、锁、截图的路径。 */
export function publishPaths(cfg) {
  return {
    stateFile: path.join(cfg.dataDir, 'state.json'),
    lockFile: path.join(cfg.dataDir, 'publish.lock'),
    artifactsDir: path.join(cfg.dataDir, 'artifacts'),
  };
}

/** 轨道目录整体配置 + publish 段：轨道 config.json 其余字段不合法时由 track.mjs 抛中文错误。 */
function loadRootConfig(root) {
  if (root) loadTrackConfig(root);
  return loadPublishConfig(root);
}

// ---------- 稿件检查（文件层，不触网） ----------

/** 稿件内容键：叙述性正文的哈希（空白与标点变化不改变键）；口径与 moshuo-distribute 的 articleKey 一致，narrative 与 lint.mjs 同一个。 */
export function articleKey(text) {
  const n = narrative(text);
  return sha256Hex(n || stripFrontmatter(text).replace(/\s+/g, '')).slice(0, 16);
}

/** 红线盲测的机读结论路径：稿件同目录、同名的 <稿名>.redline.json。 */
export function redlinePathFor(file) {
  return `${path.resolve(file).replace(/\.md$/i, '')}.redline.json`;
}

/** 读红线盲测结论：文件存在且 verdict 为 PASS 才算过。 */
export function readRedline(file) {
  const rf = redlinePathFor(file);
  const name = path.basename(rf);
  if (!fs.existsSync(rf)) return { ok: false, verdict: '', note: `红线盲测未通过：稿件同目录缺少 ${name}` };
  let data;
  try {
    data = JSON.parse(fs.readFileSync(rf, 'utf8').replace(/^\uFEFF/, ''));
  } catch (err) {
    return { ok: false, verdict: '', note: `红线盲测未通过：${name} 不是合法 JSON（${err.message}）` };
  }
  const verdict = String((data && data.verdict) ?? '').trim().toUpperCase();
  const ok = verdict === 'PASS';
  return { ok, verdict, note: ok ? '' : `红线盲测未通过：${name} 的 verdict 是「${verdict || '（空）'}」，不是 PASS` };
}

/**
 * 对一篇稿件跑机检，参数与命令行 lint（lint.mjs 的 lintFile）相同：root、config、facts、today。
 * 热点稿（line 为 H）另读同目录同名的事实卡与 config.json 的 hot 段。
 */
export function lintDraft(file, root, today) {
  const abs = path.resolve(file);
  const config = loadLintConfig(root);
  const text = fs.readFileSync(abs, 'utf8');
  const isHot = parseFrontmatter(text).meta.line === 'H';
  const hot = isHot ? loadHotConfig(root) : parseHot(undefined);
  const factsPath = factsPathFor(abs);
  const facts = isHot && fs.existsSync(factsPath) ? fs.readFileSync(factsPath, 'utf8') : null;
  const ctx = loadContext(root, abs);
  return lintText(text, { persona: ctx.persona, oldDrafts: ctx.oldDrafts, root, filePath: abs, config, hot, facts, today });
}

// ---------- 闸门判定（纯函数） ----------

/** 机检失败时的说明：错误总数加前 3 条。 */
export function lintNote(errors = []) {
  const head = errors.slice(0, 3).map(e => `[${e.code}] ${e.message}`);
  return `机检有 ${errors.length} 项错误：${head.join('；')}${errors.length > 3 ? '；…' : ''}`;
}

/**
 * 内容闸 → 首次测试闸 → 账本判定，逐稿给出结论。ready 的稿 code 为空串。
 * @param {{ items: Array<{ file: string, title: string, key: string, redline: { ok: boolean, note: string }, lint: { ok: boolean, errors: Array<{code:string,message:string}> } | null }>,
 *   requireTestOk: boolean, testOk: boolean, testGateNote?: string, decide: (item) => { action: string, code: string, reason: string } }} input
 *   redline 没过时 lint 可以是 null（不必再跑机检）。
 * @returns {Array<{ index: number, file: string, title: string, key: string, status: string, code: string, pgcId: string, url: string, screenshot: string, note: string }>}
 */
export function planFiles({ items, requireTestOk, testOk, testGateNote = TEST_GATE_NOTE, decide }) {
  return items.map((it, index) => {
    const entry = { index, file: it.file, title: it.title, key: it.key, status: 'skipped', code: '', pgcId: '', url: '', screenshot: '', note: '' };
    if (!it.redline.ok) {
      entry.code = 'REDLINE_NOT_PASS';
      entry.note = it.redline.note;
      return entry;
    }
    if (it.lint && !it.lint.ok) {
      entry.code = 'LINT_FAILED';
      entry.note = lintNote(it.lint.errors);
      return entry;
    }
    if (requireTestOk && !testOk) {
      entry.code = 'TEST_GATE';
      entry.note = testGateNote;
      return entry;
    }
    const d = decide(it);
    if (d.action !== 'run') {
      entry.code = d.code;
      entry.note = d.reason;
    }
    return entry;
  });
}

/** 退出码：按 1 > 12 > 10 > 2 > 3 > 0 取最严重的那个（1 由运行错误另算，这里不出现）。 */
export function pickExitCode(entries) {
  if (entries.some(e => e.status === 'uncertain' || e.code === 'UNCERTAIN_LOCKED')) return 12;
  if (entries.some(e => e.code === 'NEED_LOGIN')) return 10;
  if (entries.some(e => e.code === 'SKIPPED_EGRESS')) return 2;
  const incomplete = entries.some(e => !(e.status === 'draft' || (e.status === 'skipped' && e.code === 'ALREADY_DRAFT')));
  return incomplete ? 3 : 0;
}

/** 发布前人工待办：入箱成功的稿逐稿一条；结果不确定的稿给出核对与 resolve 的做法。 */
export function manualTodo(entries) {
  const todo = [];
  for (const e of entries) {
    if (e.status === 'draft') {
      todo.push(`「${e.title}」头条发布前在「发文 → 下一步 → 高级设置 → 作品声明」选「AI 生成」；不声明原创；不勾「头条首发」（声明后 72 小时内不能在其他平台发布）；草稿没有封面，发布前在后台选一张`);
    } else if (e.status === 'uncertain' || e.code === 'UNCERTAIN_LOCKED') {
      todo.push(`「${e.title}」结果不确定：立即到头条号后台核对草稿箱，确认后执行 node scripts/push.mjs resolve "${e.file}" --status <draft|none> --confirmed`);
    }
  }
  return todo;
}

/** 机读结果：只带约定的字段。 */
export function summarize(entries) {
  const files = entries.map(({ file, title, status, code, pgcId, url, screenshot, note }) => ({ file, title, status, code, pgcId, url, screenshot, note }));
  return { files, todo: manualTodo(entries), exitCode: pickExitCode(entries) };
}

/** 人读报告：逐稿一行（状态、code、标题、pgc_id、草稿链接、note、截图路径）加人工待办。 */
export function formatReport(result, { root, stateFile, today }) {
  const lines = [`【入草稿箱 ${today}】轨道目录：${root}｜账本：${stateFile}`];
  result.files.forEach((f, i) => {
    const parts = [`${i + 1}. [${f.status}]`, f.code || '-', `「${f.title}」`];
    if (f.pgcId) parts.push(`pgc_id=${f.pgcId}`);
    if (f.url) parts.push(f.url);
    if (f.note) parts.push(f.note);
    if (f.screenshot) parts.push(`截图：${f.screenshot}`);
    lines.push(parts.join('  '));
  });
  if (result.todo.length) {
    lines.push('发布前人工待办：');
    for (const t of result.todo) lines.push(`  - ${t}`);
  }
  lines.push(`退出码 ${result.exitCode}`);
  return lines.join('\n');
}

// ---------- 依赖 ----------

/** 真实依赖：适配器、浏览器、出口自检、等待、机检、时钟、随机数。测试里逐项替换成假实现。 */
export function realDeps() {
  return {
    adapter: toutiaoAdapter,
    launch: cfg => browser.launchProfileContext(cfg),
    egress: (page, cfg, o) => checkEgress(page, cfg, o),
    sleep: ms => browser.sleep(ms),
    lint: (file, root, today) => lintDraft(file, root, today),
    now: () => new Date(),
    rand: () => Math.random(),
  };
}

const launchCfg = cfg => ({ chromePath: cfg.chromePath, profileDir: cfg.profileDir, headless: cfg.headless, windowSize: cfg.windowSize });

// ---------- 参数 ----------

function parseArgs(argv) {
  const p = parseCliArgs(argv, { booleanKeys: BOOL_FLAGS });
  for (const k of Object.keys(p)) {
    if (k === '_' || KNOWN_KEYS.includes(k)) continue;
    throw new UsageError(`不认识的参数：--${k}`);
  }
  if (p.root !== undefined && p.root !== true) p.root = path.resolve(String(p.root));
  else if (p.root === true) throw new UsageError('--root 后面要跟轨道目录路径');
  if (p.status !== undefined && Array.isArray(p.status)) throw new UsageError('--status 只能给一次');
  return p;
}

/**
 * 定位轨道目录：--root 优先（必须是存在的目录；入箱时还必须含 persona.md，与 findRoot 的轨道目录定义一致）；
 * 否则从 startPath（文件或目录）向上找含 persona.md 的目录。required 为假时找不到返回 null（只用默认配置）。
 */
function locateRoot(rootOpt, startPath, { required }) {
  if (rootOpt) {
    if (!fs.existsSync(rootOpt) || !fs.statSync(rootOpt).isDirectory()) throw new UsageError(`--root 指定的轨道目录不存在：${rootOpt}`);
    if (required && !fs.existsSync(path.join(rootOpt, 'persona.md'))) throw new UsageError(`--root 指定的目录不是轨道目录（下面没有 persona.md）：${rootOpt}`);
    return rootOpt;
  }
  const root = findRoot(startPath);
  if (!root && required) throw new UsageError(`从 ${startPath} 向上没有找到含 persona.md 的轨道目录；请用 --root 指定轨道目录`);
  return root;
}

// ---------- 子命令 ----------

async function cmdPush(args, { out, err, d }) {
  const files = args._.map(f => path.resolve(f));
  if (!files.length) throw new UsageError('入草稿箱需要至少一个稿件路径');
  for (const f of files) {
    if (!fs.existsSync(f) || !fs.statSync(f).isFile()) throw new UsageError(`找不到稿件文件：${f}`);
  }
  const root = locateRoot(args.root, files[0], { required: true });
  const cfg = loadRootConfig(root);
  const P = publishPaths(cfg);
  const limits = { dailyLimit: cfg.dailyLimit, maxConsecutiveFailures: cfg.maxConsecutiveFailures };
  const now = d.now();
  const today = S.localDateKey(now);
  const st = S.loadState(P.stateFile);
  const testOk = fs.existsSync(path.join(root, 'TEST_OK'));

  // 1. 内容闸（不触网）：红线盲测结论 → 机检（红线没过的稿不再跑机检）
  const items = [];
  for (const file of files) {
    const text = normalizeText(fs.readFileSync(file, 'utf8'));
    const { meta, body } = parseFrontmatter(text);
    const redline = readRedline(file);
    const lint = redline.ok ? await d.lint(file, root, today) : null;
    items.push({ file, text, body, title: (meta.title || '').trim() || path.basename(file), key: articleKey(text), redline, lint });
  }
  // 2. 首次测试闸 → 3. 账本判定
  const entries = planFiles({ items, requireTestOk: cfg.requireTestOk, testOk, decide: it => S.decide(st, it.key, PLATFORM, limits, now) });
  const ready = entries.filter(e => e.code === '');

  if (ready.length) {
    err(`可入箱 ${ready.length} 篇，启动浏览器（Profile：${cfg.profileDir}）`);
    // 5. 登录态：整批只启动一次
    const { context, page } = await d.launch(launchCfg(cfg));
    try {
      const login = await d.adapter.checkLogin(page);
      if (!login.ok) {
        for (const e of ready) {
          e.code = 'NEED_LOGIN';
          e.note = `头条号未登录或登录态失效（${login.note}）；先执行 node scripts/push.mjs login`;
        }
        err('头条号未登录，本批不写入任何东西');
      } else {
        err(`登录态：${login.note}`);
        // 6. 出口自检：不通过零写入
        const eg = await d.egress(page, cfg.egress, { log: err });
        if (!eg.ok) {
          for (const e of ready) {
            e.code = 'SKIPPED_EGRESS';
            e.note = `出口自检不通过，零写入：${eg.reason}`;
          }
          err(`出口自检不通过，零写入：${eg.reason}`);
        } else {
          // 7. 取发布锁，逐稿入箱
          const lock = acquireLock(P.lockFile);
          if (!lock.acquired) throw new Error(`已有发布进程在运行（pid ${lock.holder && lock.holder.pid}），本次不执行`);
          try {
            for (let i = 0; i < ready.length; i += 1) {
              const e = ready[i];
              const it = items[e.index];
              // 入箱前按当下账本再判一次：日限以此刻已入箱的篇数为准
              const again = S.decide(st, e.key, PLATFORM, limits, d.now());
              if (again.action !== 'run') {
                e.code = again.code;
                e.note = again.reason;
                continue;
              }
              await d.sleep(3000 + d.rand() * 4000);
              let r;
              try {
                r = await d.adapter.saveDraft({ page, meta: { title: e.title }, bodyMd: it.body, artifactsDir: P.artifactsDir, log: err });
              } catch (err2) {
                // 请求可能已发出：结果记为不确定，锁定待人工核对
                r = { status: 'uncertain', adapterStatus: 'EXCEPTION', itemId: '', url: '', screenshot: '', note: `执行异常：${err2.message}。请到头条号后台草稿箱核对后 resolve` };
              }
              S.record(st, e.key, { title: e.title, sourcePath: e.file, sha: sha256Hex(it.text) }, PLATFORM, { status: r.status, adapterStatus: r.adapterStatus, itemId: r.itemId, url: r.url, note: r.note });
              S.saveState(P.stateFile, st);
              Object.assign(e, { status: r.status, code: r.adapterStatus || '', pgcId: r.itemId || '', url: r.url || '', screenshot: r.screenshot || '', note: r.note || '' });
              if (r.status !== 'draft') {
                for (const rest of ready.slice(i + 1)) {
                  rest.code = 'SKIPPED_AFTER_FAILURE';
                  rest.note = `前一稿「${e.title}」结果为 ${r.status}（${r.adapterStatus}），本批停止，这一稿没有尝试`;
                }
                break;
              }
            }
          } finally {
            releaseLock(P.lockFile);
          }
        }
      }
    } finally {
      await context.close().catch(() => {});
    }
  }

  const result = summarize(entries);
  if (args.json) out(JSON.stringify(result, null, 2));
  else out(formatReport(result, { root, stateFile: P.stateFile, today }));
  return { exitCode: result.exitCode, report: result };
}

async function cmdCheck(args, { out, d }) {
  const root = locateRoot(args.root, process.cwd(), { required: false });
  const cfg = loadRootConfig(root);
  const { context, page } = await d.launch(launchCfg(cfg));
  let r;
  try {
    r = await d.adapter.checkLogin(page);
  } finally {
    await context.close().catch(() => {});
  }
  const report = { ok: r.ok, note: r.note };
  if (args.json) out(JSON.stringify(report, null, 2));
  else out(`头条号：${r.ok ? '已登录' : '未登录'}  ${r.note}`);
  return { exitCode: r.ok ? 0 : 10, report };
}

function cmdStatus(args, { out, d }) {
  const root = locateRoot(args.root, process.cwd(), { required: false });
  const cfg = loadRootConfig(root);
  const P = publishPaths(cfg);
  const st = S.loadState(P.stateFile);
  const now = d.now();
  const today = S.dayStats(st, PLATFORM, now);
  const report = { date: S.localDateKey(now), today, dailyLimit: cfg.dailyLimit, maxConsecutiveFailures: cfg.maxConsecutiveFailures, stateFile: P.stateFile };
  if (args.json) out(JSON.stringify(report, null, 2));
  else {
    out(`今日账本（${report.date}，Asia/Shanghai）  账本文件：${P.stateFile}`);
    out(`头条：已入草稿 ${today.drafts} 篇（日限 ${cfg.dailyLimit}）｜今日尝试 ${today.attempts} 次｜连续失败 ${today.consecutiveFailures} 次（上限 ${cfg.maxConsecutiveFailures}）｜风控信号：${today.riskSignal || '无'}｜最近状态：${today.lastStatus || '今天还没有记录'}`);
  }
  return { exitCode: 0, report };
}

function cmdResolve(args, { out }) {
  const file = args._[0];
  if (!file) throw new UsageError('resolve 需要稿件路径：node scripts/push.mjs resolve <稿.md> --status draft|none --confirmed');
  const abs = path.resolve(file);
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) throw new UsageError(`找不到稿件文件：${abs}`);
  const status = args.status;
  if (!['draft', 'none'].includes(status)) throw new UsageError('--status 只能是 draft（确认已在草稿箱）或 none（确认未存入，可重跑）');
  if (!args.confirmed) throw new UsageError('resolve 需要 --confirmed：先到头条号后台核实草稿箱，再带上 --confirmed 执行');
  const root = locateRoot(args.root, abs, { required: false });
  const cfg = loadRootConfig(root);
  const P = publishPaths(cfg);
  const text = normalizeText(fs.readFileSync(abs, 'utf8'));
  const key = articleKey(text);
  const title = (parseFrontmatter(text).meta.title || '').trim() || path.basename(abs);
  const st = S.loadState(P.stateFile);
  S.resolve(st, key, PLATFORM, status, true);
  S.saveState(P.stateFile, st);
  out(`已把「${title}」记为「${status === 'draft' ? '已在草稿箱' : '未存入，可重跑'}」${status === 'none' ? `。重跑：node scripts/push.mjs "${abs}"` : ''}`);
  return { exitCode: 0, report: { file: abs, key, status } };
}

async function cmdLogin(args, { out, d }) {
  const root = locateRoot(args.root, process.cwd(), { required: false });
  const cfg = loadRootConfig(root);
  const { context, page } = await d.launch({ ...launchCfg(cfg), headless: false });
  await page.goto(LOGIN_URL, { waitUntil: 'domcontentloaded', timeout: 45000 });
  out(`已打开头条号登录页。${LOGIN_HINT}；登录完成后直接关闭浏览器窗口，本命令随即结束。`);
  await context.waitForEvent('close', { timeout: 0 });
  out('浏览器已关闭。可用 node scripts/push.mjs check 确认登录态。');
  return { exitCode: 0, report: null };
}

// ---------- 入口 ----------

/**
 * 命令行入口：解析参数、分发子命令、把运行错误转成退出码 1。不调用 process.exit。
 * @param {string[]} argv process.argv.slice(2)
 * @param {{ out?: (s: string) => void, err?: (s: string) => void }} [io] 输出：out 是结果（--json 走这里），err 是过程日志与错误
 * @param {object} [deps] 依赖覆盖（adapter / launch / egress / sleep / lint / now / rand），默认真实实现
 * @returns {Promise<{ exitCode: number, report: object | null }>}
 */
export async function run(argv, io = {}, deps = {}) {
  const out = io.out ?? (s => console.log(s));
  const err = io.err ?? (s => console.error(s));
  const d = { ...realDeps(), ...deps };
  try {
    const args = parseArgs(argv);
    if (args.help || args.h) {
      out(USAGE);
      return { exitCode: 0, report: null };
    }
    const positional = [...args._];
    const first = positional[0];
    const cmd = COMMANDS.includes(first) ? first : 'push';
    if (cmd === 'push') {
      if (!first) throw new UsageError('缺少稿件路径');
      return await cmdPush({ ...args, _: positional }, { out, err, d });
    }
    positional.shift();
    if (cmd === 'help') {
      out(USAGE);
      return { exitCode: 0, report: null };
    }
    if (cmd === 'login') return await cmdLogin({ ...args, _: positional }, { out, d });
    if (cmd === 'check') return await cmdCheck({ ...args, _: positional }, { out, d });
    if (cmd === 'status') return cmdStatus({ ...args, _: positional }, { out, d });
    return cmdResolve({ ...args, _: positional }, { out, d });
  } catch (e) {
    err(`错误：${e.message}${e instanceof UsageError ? `\n${USAGE}` : ''}`);
    return { exitCode: 1, report: null };
  }
}

if (isMain(import.meta.url)) {
  run(process.argv.slice(2)).then(
    r => {
      process.exitCode = r.exitCode;
    },
    e => {
      console.error(`错误：${e.message}`);
      process.exitCode = 1;
    },
  );
}
