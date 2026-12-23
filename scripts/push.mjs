#!/usr/bin/env node
/**
 * push.mjs —— 把过了红线盲测与机检的稿存入今日头条草稿箱。只存草稿，不发布。
 *
 * 用法：
 *   node scripts/push.mjs <稿.md> [更多稿.md…] [--json] [--root <轨道目录>] [--adapter uia|wechatsync|builtin]   入草稿箱（只存草稿）
 *   node scripts/push.mjs login                                               打开头条号登录页，登录后关闭窗口即结束
 *   node scripts/push.mjs check [--json] [--root <轨道目录>]                   只读检查登录态
 *   node scripts/push.mjs status [--json] [--root <轨道目录>]                  看今日账本
 *   node scripts/push.mjs resolve <稿.md> --status draft|none --confirmed      人工核实后改写状态
 *
 * 配置来自轨道目录 config.json 的 publish 段（缺省见 DEFAULT_PUBLISH）；轨道目录用 track.mjs 的 findRoot 定位，--root 可显式指定。
 *
 * 三种入箱方式（publish.adapter，--adapter 可临时覆盖）：
 *   uia（缺省，仅 Windows）——2026-12-21 实测唯一能走通的方式。普通方式启动 Chrome（不带自动化调试协议），用 Windows 界面自动化
 *       在头条号编辑器页写标题、粘贴带格式正文，让网页自己自动保存（scripts/publish/uia-draft.ps1），
 *       再用持久化配置浏览器调草稿箱只读接口按标题核对。写操作不经被接管的浏览器，头条不会返回 7050。
 *   wechatsync——调本机全局安装的 wechatsync 命令行（1.2.0），经用户自己 Chrome/Edge 里的扩展入箱。
 *   builtin——内置接口路线（scripts/publish/toutiao.cjs：在被自动化协议接管的浏览器里直接发存草稿请求）。
 *       2026-12-21 实测在头条返回 7050，仅作保留，不再是缺省。
 *
 * 闸门顺序（前者不过不进后者）：
 *   1. 内容闸（不触网）：稿件同目录同名的 <稿名>.redline.json 必须存在且 verdict 为 PASS（REDLINE_NOT_PASS）；
 *      再用 lint.mjs 的 lintText 跑一遍本稿，参数与命令行 lint 相同，有错误跳过（LINT_FAILED）。
 *   2. 首次测试闸（不触网）：requireTestOk 为 true 且轨道目录下没有 TEST_OK → 全部跳过（TEST_GATE）。
 *   3. 账本判定（不触网）：按稿件内容键调用 ledger.decide → ALREADY_DRAFT / UNCERTAIN_LOCKED / SKIPPED_FUSE_RISK /
 *      SKIPPED_FUSE_FAILURES / SKIPPED_DAILY_LIMIT。内容键是 narrative 正文哈希（与 lint.mjs 的 narrative 口径一致）。
 *   4. 前三步后没有可入箱的稿：输出结果并结束，不起浏览器、不起子进程。
 *   5. 之后的步骤因方式而异：
 *      uia：登录态（checkLogin）→ 出口自检（checkEgress），都用持久化配置浏览器、只读，整批一次：未登录 → 全部 NEED_LOGIN，
 *           退出码 10，零写入；出口不通过 → 退出码 2，零写入。预检完立刻关浏览器（普通 Chrome 要用同一个配置目录，不能同时开着）。
 *           然后取发布锁，逐稿：写临时正文（<稿名>.clipboard.html / .txt）→ 调 uia-draft.ps1 → 页面显示「草稿已保存」才继续
 *           → 等 verifyAfterSeconds 秒 → 起只读浏览器调 draft_list 按标题精确核对（命中 → draft / UIA_SAVED_VERIFIED；
 *           没命中 → uncertain / UIA_SAVED_UNVERIFIED）→ 写账本 → 篇间随机等 intervalSeconds（最后一篇不等）。
 *           判定为 draft 后做一步后处理（scripts/publish/cover.py + uia-cover.ps1，publish.cover.enabled 为 false 时跳过）：
 *           按标题生成封面（<dataDir>/cover/<内容键>.png，已存在不重复生成）→ 给这篇草稿设封面、取消勾选「头条首发」
 *           → 等 6 秒只读复核（封面数 > 0、未声明首发）。封面成败不改稿件的 status / code / 退出码（稿已在草稿箱里），
 *           只写进账本 note、--json 的 cover / coverNote / coverFile / exclusiveUnchecked 与人工待办。
 *           脚本结果 timeout（页面在期限内没出现保存状态，偶发）→ 等 20 秒，先只读核对草稿箱（第一次可能其实已保存、只是状态
 *           没被识别到，有了就不再粘一遍，避免同标题的重复草稿），没有才对同一篇重跑一次；第二次仍 timeout 才记 UIA_TIMEOUT。
 *           非 saved 的结果：UIA_TIMEOUT、pasted_failed → UIA_NOT_FOREGROUND、error → UIA_ERROR（退出码 3 且页面显示未登录
 *           → NEED_LOGIN），都是 failed 且本批立即停止；页面显示已保存但编辑器字数远少于正文 → uncertain / UIA_BODY_INCOMPLETE。
 *           非Windows 平台 → 中文报错、退出码 1。 *           已知副作用：只读核对要打开编辑器页，头条会顺带把最新一篇草稿重新保存一次（更新时间变、内容不变）。
 *      wechatsync：先 wechatsync auth toutiao --json，扩展未连接命令行 / 未配对 / 头条号未在扩展里登录 → 全部 EXTENSION_OFFLINE，
 *           退出码 10，零写入。取发布锁后逐稿 wechatsync sync <稿> -p toutiao --json，按 toutiao 那一项判定：
 *           成功 → draft / WECHATSYNC_SAVED；recoverable:false 且 code 为 AUTH_EXPIRED / EXTENSION_OFFLINE / RATE_LIMITED
 *           → 分别 NEED_LOGIN / EXTENSION_OFFLINE / RATE_LIMITED；其它失败 → failed；非 draft 本批立即停止。
 *           不做出口自检与登录态的浏览器检查（走的是用户自己的浏览器）。篇间等待同 uia。
 *      builtin：登录态 → 出口自检 → 取锁 → 逐稿随机等 3~7 秒 → saveDraft → 写账本，规则同原来。
 *   6. 输出：人读报告逐稿一行（带方式名）加「发布前人工待办」；--json 输出 { files（每项带 adapter）, todo, exitCode }。
 *
 * 退出码：0 全部完成（每稿 draft 或 ALREADY_DRAFT）｜3 部分未完成｜2 出口自检不通过（零写入）｜10 需登录或 Wechatsync 扩展未连接｜
 *        12 有结果不确定待人工核验｜1 用法或运行错误（含 uia 方式跑在非 Windows 上）。
 *        多个原因同时存在时按 1 > 12 > 10 > 2 > 3 > 0 取最严重的那个。
 *
 * 红线（与 scripts/publish/*.cjs 一致）：只存草稿，不点发布；结果不确定的稿锁定、不重发，只有人工核实后 resolve 才解除；
 * 出口自检不通过零写入；登录失效、验证码、风控信号当天不再尝试；不提供跳过自检、调高日限的参数；
 * 不读取、不导出 Cookie，不打印请求体里的个人字段。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { findRoot, isMain, loadConfig as loadTrackConfig, normalizeText, parseCliArgs } from './track.mjs';
import { lintText, loadConfig as loadLintConfig, loadHotConfig, loadContext, factsPathFor, parseFrontmatter, parseHot } from './lint.mjs';
import { markdownToPlain, countChars } from './export.mjs';
import { narrative, stripFrontmatter } from './lib/text.mjs';

const require = createRequire(import.meta.url);
const browser = require('./publish/browser.cjs');
const toutiaoAdapter = require('./publish/toutiao.cjs');
const { htmlForToutiao } = require('./publish/render.cjs');
const { checkEgress } = require('./publish/egress.cjs');
const S = require('./publish/ledger.cjs');
const { acquireLock, releaseLock } = require('./publish/lock.cjs');

// ---------- 常量 ----------

const PLATFORM = 'toutiao';
const COMMANDS = ['login', 'check', 'status', 'resolve', 'help'];
const BOOL_FLAGS = ['json', 'confirmed', 'help'];
const KNOWN_KEYS = ['json', 'confirmed', 'help', 'h', 'root', 'status', 'adapter'];
const LOGIN_URL = 'https://mp.toutiao.com/auth/page/login/';
/** 头条号登录页实际提供的登录方式（口径来源：moshuo-distribute 的 cli.js，2026-12-21 复制）。 */
const LOGIN_HINT = '头条号可以扫码、手机验证码、密码、抖音、QQ、微信任一方式登录';
/** 入箱方式（publish.adapter 的取值）。 */
const ADAPTERS = ['uia', 'wechatsync', 'builtin'];
const EDITOR_URL = toutiaoAdapter.EDITOR_URL;
/** 头条号草稿箱列表接口（只读；2026-12-21 实测在被自动化协议接管的浏览器里也照常返回 draft_list）。 */
const DRAFT_LIST_URL = 'https://mp.toutiao.com/mp/agw/creator_center/draft_list?type=2&count=50&app_id=1231';
/** uia 方式的入箱脚本（Windows PowerShell 5.1；文件须保持带 BOM 的 UTF-8，否则 5.1 读中文会乱）。 */
const UIA_SCRIPT = fileURLToPath(new URL('./publish/uia-draft.ps1', import.meta.url));
/** uia 方式的「设封面 + 取消头条首发」脚本（同样是带 BOM 的 UTF-8）。 */
const UIA_COVER_SCRIPT = fileURLToPath(new URL('./publish/uia-cover.ps1', import.meta.url));
/** 封面生成器（Pillow）。 */
const COVER_PY = fileURLToPath(new URL('./publish/cover.py', import.meta.url));
/** 生成封面、设封面两个子进程的硬超时（毫秒）。 */
const COVER_SPAWN_TIMEOUT_MS = 120000;
const UIA_COVER_SPAWN_TIMEOUT_MS = 300000;
/** 设完封面、复核前等这么久（给头条落库留时间）。 */
const COVER_RECHECK_MS = 6000;
/** 传给 wechatsync 的 --timeout（等扩展连接的上限，毫秒）与子进程硬超时。 */
const WECHATSYNC_TIMEOUT_MS = 180000;
const WECHATSYNC_SPAWN_TIMEOUT_MS = WECHATSYNC_TIMEOUT_MS + 120000;
/** uia 脚本自身有 LoadWait / SaveWait 两个期限，子进程硬超时在此基础上再放宽这么多毫秒。 */
const UIA_SPAWN_GRACE_MS = 120000;
/** 草稿箱核对：同名草稿的更新时间早于这么久，就当作同名旧稿，不算命中。 */
const VERIFY_FRESH_MS = 30 * 60 * 1000;
/** uia 脚本结果 timeout 时，重跑前先等这么久（给头条落库留时间）。 */
const UIA_RETRY_WAIT_MS = 20000;
/** uia 页面显示已保存，但编辑器显示的字数低于正文（不含空白）的这个比例 → 多半只存进了标题或正文被截断，记不确定。 */
const UIA_MIN_BODY_RATIO = 0.5;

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
  /** 入箱方式：uia（缺省）｜wechatsync｜builtin。 */
  adapter: 'uia',
  /** uia 方式的参数：chromePath 留空表示自动找（与 Playwright 用的同一个 chromePath 兜底）；两个等待是脚本内部的期限（saveWaitSeconds 给 90：2026-12-21 实测偶发保存状态出现得慢），verifyAfterSeconds 是页面显示已保存后、调只读接口核对前等几秒。 */
  uia: Object.freeze({ chromePath: '', loadWaitSeconds: 60, saveWaitSeconds: 90, verifyAfterSeconds: 6 }),
  /** uia 方式入箱后的封面后处理：enabled 为 false 整个跳过；python 留空按「环境变量 PYTHON → python → py -3」找解释器（需装 Pillow）；uncheckExclusive 为 false 时不取消「头条首发」。 */
  cover: Object.freeze({ enabled: true, python: '', width: 1080, height: 566, brand: '莫说科技', uncheckExclusive: true }),
  egress: Object.freeze({
    probeUrls: Object.freeze(['https://myip.ipip.net', 'https://4.ipw.cn']),
    geoUrl: 'http://ip-api.com/json/{ip}?fields=status,message,countryCode,country,regionName,city,isp,hosting,proxy',
    geoFallbackUrls: Object.freeze(['https://ipwho.is/{ip}', 'https://ipinfo.io/{ip}/json']),
    requireCountry: 'CN',
  }),
});

const TEST_GATE_NOTE = '首次测试闸未开：轨道目录下没有 TEST_OK 文件。做法：① 在 config.json 的 publish 段临时写 "requireTestOk": false，用标题带「【勿发-测试】」的稿入一次草稿箱；② 到头条号后台核对它是草稿而不是已发布；③ 在轨道目录创建 TEST_OK 文件（内容写核对日期），再把 requireTestOk 改回 true';

const USAGE = [
  '用法：',
  '  node scripts/push.mjs <稿.md> [更多稿.md…] [--json] [--root <轨道目录>] [--adapter uia|wechatsync|builtin]   入草稿箱（只存草稿）',
  '  node scripts/push.mjs login                                               打开头条号登录页，登录后关闭窗口即结束',
  '  node scripts/push.mjs check [--json] [--root <轨道目录>]                   只读检查登录态',
  '  node scripts/push.mjs status [--json] [--root <轨道目录>]                  看今日账本',
  '  node scripts/push.mjs resolve <稿.md> --status draft|none --confirmed      人工核实后改写状态',
  '  --json             输出机读 JSON',
  '  --root <轨道目录>  轨道目录（读 config.json 的 publish 段与 TEST_OK）；缺省时从稿件所在目录向上找第一个含 persona.md 的目录',
  '  --adapter <方式>   临时覆盖 config.json 的 publish.adapter（缺省 uia）：',
  '                     uia = Windows 普通浏览器 + 界面自动化入箱，再用只读接口核对草稿箱（2026-12-21 实测能走通）；',
  '                     wechatsync = 经你浏览器里的 Wechatsync 扩展入箱；',
  '                     builtin = 内置接口路线，2026-12-21 实测头条返回 7050，仅作保留',
  '退出码：0 全部完成；3 部分未完成；2 出口自检不通过（零写入）；10 需登录或 Wechatsync 扩展未连接；12 有结果不确定待人工核验；1 用法或运行错误',
].join('\n');

// ---------- 小工具 ----------

const isPlainObject = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const sha256Hex = data => crypto.createHash('sha256').update(data).digest('hex');

class UsageError extends Error {}

/** 子进程输出解码：先按 UTF-8；出现替换符（多半是 GBK 输出）再按 GBK 解一次。 */
function decodeOutput(buf) {
  if (!buf || !Buffer.isBuffer(buf)) return String(buf || '');
  const utf8 = buf.toString('utf8');
  if (!utf8.includes('\uFFFD')) return utf8;
  try {
    return new TextDecoder('gbk').decode(buf);
  } catch {
    return utf8;
  }
}

/** 把 spawnSync 的结果收成 { code, signal, error, stdout, stderr }（错误信息是中文化前的原文，调用方再包中文说明）。 */
function collectSpawn(r) {
  return {
    code: r.status === null || r.status === undefined ? null : Number(r.status),
    signal: r.signal || '',
    error: r.error ? r.error.message : '',
    stdout: decodeOutput(r.stdout),
    stderr: decodeOutput(r.stderr),
  };
}

// ---------- 配置 ----------

const copyDefaults = () => ({
  ...DEFAULT_PUBLISH,
  uia: { ...DEFAULT_PUBLISH.uia },
  cover: { ...DEFAULT_PUBLISH.cover },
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

  if (raw.adapter !== undefined) {
    if (typeof raw.adapter !== 'string' || !ADAPTERS.includes(raw.adapter)) fail('adapter', `只能是 ${ADAPTERS.join('、')} 之一，现在是 ${JSON.stringify(raw.adapter)}`);
    out.adapter = raw.adapter;
  }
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

  if (raw.uia !== undefined && raw.uia !== null) {
    const u = raw.uia;
    if (!isPlainObject(u)) fail('uia', '必须是对象');
    for (const k of Object.keys(u)) if (!(k in DEFAULT_PUBLISH.uia)) fail(`uia.${k}`, '是不认识的字段');
    if (u.chromePath !== undefined) {
      if (typeof u.chromePath !== 'string') fail('uia.chromePath', `必须是字符串，现在是 ${JSON.stringify(u.chromePath)}`);
      out.uia.chromePath = u.chromePath;
    }
    for (const [k, min] of [['loadWaitSeconds', 1], ['saveWaitSeconds', 1], ['verifyAfterSeconds', 0]]) {
      const v = u[k];
      if (v === undefined) continue;
      if (!Number.isInteger(v) || v < min) fail(`uia.${k}`, `必须是${min ? '正' : '非负'}整数，现在是 ${JSON.stringify(v)}`);
      out.uia[k] = v;
    }
  }

  if (raw.cover !== undefined && raw.cover !== null) {
    const c = raw.cover;
    if (!isPlainObject(c)) fail('cover', '必须是对象');
    for (const k of Object.keys(c)) if (!(k in DEFAULT_PUBLISH.cover)) fail(`cover.${k}`, '是不认识的字段');
    for (const k of ['enabled', 'uncheckExclusive']) {
      const v = c[k];
      if (v === undefined) continue;
      if (typeof v !== 'boolean') fail(`cover.${k}`, `必须是布尔值 true / false，现在是 ${JSON.stringify(v)}`);
      out.cover[k] = v;
    }
    for (const k of ['python', 'brand']) {
      const v = c[k];
      if (v === undefined) continue;
      if (typeof v !== 'string') fail(`cover.${k}`, `必须是字符串，现在是 ${JSON.stringify(v)}`);
      out.cover[k] = v;
    }
    for (const k of ['width', 'height']) {
      const v = c[k];
      if (v === undefined) continue;
      if (!Number.isInteger(v) || v < 1) fail(`cover.${k}`, `必须是正整数，现在是 ${JSON.stringify(v)}`);
      out.cover[k] = v;
    }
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
    if (e.geoFallbackUrls !== undefined) {
      const badFb = !Array.isArray(e.geoFallbackUrls) || e.geoFallbackUrls.some(u => typeof u !== 'string' || !u.includes('{ip}'));
      if (badFb) fail('egress.geoFallbackUrls', '必须是含 {ip} 占位符的地址字符串数组（可以为空数组）');
      out.egress.geoFallbackUrls = e.geoFallbackUrls.map(u => u.trim()).filter(Boolean);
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
 * 返回的 dataDir / profileDir / chromePath / uia.chromePath 已展开 ~ 与环境变量成绝对路径。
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
  cfg.uia.chromePath = cfg.uia.chromePath ? browser.expandHome(cfg.uia.chromePath) : '';
  cfg.cover.python = cfg.cover.python ? browser.expandHome(cfg.cover.python) : '';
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

/** intervalSeconds（"60-180"）解析成毫秒区间。 */
export function parseInterval(intervalSeconds) {
  const m = /^(\d+)-(\d+)$/.exec(String(intervalSeconds));
  if (!m) throw new Error(`intervalSeconds 要写成 "最小秒数-最大秒数"，例如 "60-180"，现在是 ${JSON.stringify(intervalSeconds)}`);
  return { minMs: Number(m[1]) * 1000, maxMs: Number(m[2]) * 1000 };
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

/** 退出码：按 1 > 12 > 10 > 2 > 3 > 0 取最严重的那个（1 由运行错误另算，这里不出现）。10 的口径：需登录，或 Wechatsync 扩展未连接。 */
export function pickExitCode(entries) {
  if (entries.some(e => e.status === 'uncertain' || e.code === 'UNCERTAIN_LOCKED')) return 12;
  if (entries.some(e => e.code === 'NEED_LOGIN' || e.code === 'EXTENSION_OFFLINE')) return 10;
  if (entries.some(e => e.code === 'SKIPPED_EGRESS')) return 2;
  const incomplete = entries.some(e => !(e.status === 'draft' || (e.status === 'skipped' && e.code === 'ALREADY_DRAFT')));
  return incomplete ? 3 : 0;
}

/**
 * 发布前人工待办：入箱成功的稿先一条 AI 生成声明；封面没设上（cover 不为 set）加一条选封面；
 * exclusiveUnchecked 不为 true 加一条取消「头条首发」；结果不确定的稿给出核对与 resolve 的做法。
 */
export function manualTodo(entries) {
  const todo = [];
  for (const e of entries) {
    if (e.status === 'draft') {
      todo.push(`「${e.title}」头条发布前在「发文 → 下一步 → 高级设置 → 作品声明」选「AI 生成」；不声明原创`);
      if (e.cover !== 'set') todo.push(`「${e.title}」发布前在头条号后台选一张封面`);
      if (e.exclusiveUnchecked !== true) todo.push(`「${e.title}」发布前取消勾选『头条首发』（声明后 72 小时内不能在其他平台发布）`);
    } else if (e.status === 'uncertain' || e.code === 'UNCERTAIN_LOCKED') {
      todo.push(`「${e.title}」结果不确定：立即到头条号后台核对草稿箱，确认后执行 node scripts/push.mjs resolve "${e.file}" --status <draft|none> --confirmed`);
    } else if (e.code === 'SKIPPED_SCREEN_LOCKED') {
      todo.push(`「${e.title}」电脑锁屏，本次没有入箱；解锁后重跑 node scripts/push.mjs "${e.file}" 补入箱`);
    }
  }
  return todo;
}

/** 机读结果：只带约定的字段（files 每项带 adapter 与封面后处理结果 cover / coverNote / coverFile / exclusiveUnchecked；没做过后处理的 cover 为 skipped）。 */
export function summarize(entries) {
  const files = entries.map(({ file, title, status, code, pgcId, url, screenshot, note, adapter, cover = 'skipped', coverNote = '', coverFile = '', exclusiveUnchecked = null }) =>
    ({ file, title, status, code, pgcId, url, screenshot, note, adapter, cover, coverNote, coverFile, exclusiveUnchecked }));
  return { files, todo: manualTodo(entries), exitCode: pickExitCode(entries) };
}

/** 人读报告：逐稿一行（状态、code、标题、pgc_id、草稿链接、note、截图路径、方式名），做过封面后处理的再加一行「封面：…」，最后是人工待办。 */
export function formatReport(result, { root, stateFile, today }) {
  const lines = [`【入草稿箱 ${today}】轨道目录：${root}｜账本：${stateFile}`];
  result.files.forEach((f, i) => {
    const parts = [`${i + 1}. [${f.status}]`, f.code || '-', `「${f.title}」`];
    if (f.pgcId) parts.push(`pgc_id=${f.pgcId}`);
    if (f.url) parts.push(f.url);
    if (f.note) parts.push(f.note);
    if (f.screenshot) parts.push(`截图：${f.screenshot}`);
    if (f.adapter) parts.push(`方式：${f.adapter}`);
    lines.push(parts.join('  '));
    if (f.status === 'draft' && f.coverNote) lines.push(`  封面：${f.coverNote}${f.coverFile ? `（${f.coverFile}）` : ''}`);
  });
  if (result.todo.length) {
    lines.push('发布前人工待办：');
    for (const t of result.todo) lines.push(`  - ${t}`);
  }
  lines.push(`退出码 ${result.exitCode}`);
  return lines.join('\n');
}

// ---------- 方式 uia：解读界面自动化脚本的输出（纯函数） ----------

/** uia 方式的临时正文文件：稿件同目录的 <稿名>.clipboard.html 与 <稿名>.clipboard.txt。 */
export function clipboardFiles(file) {
  const abs = path.resolve(file);
  const base = path.basename(abs, path.extname(abs));
  return { htmlFile: path.join(path.dirname(abs), `${base}.clipboard.html`), textFile: path.join(path.dirname(abs), `${base}.clipboard.txt`) };
}

/** 从 powershell 的输出里取 RESULT: 行并解析 JSON；找不到或不是 JSON 返回 null。 */
export function parseResultLine(stdout) {
  const text = String(stdout || '').replace(/^\uFEFF/, '');
  for (const line of text.split(/\r?\n/)) {
    const i = line.indexOf('RESULT:');
    if (i < 0) continue;
    try {
      return JSON.parse(line.slice(i + 'RESULT:'.length).trim());
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * 解读 uia-draft.ps1 的一次运行（纯函数）。
 * @param {{ code: number|null, signal?: string, error?: string, stdout?: string, stderr?: string }} r 退出码、中止信号、启动失败的错误、输出
 * @returns {{ status: 'draft'|'failed'|'uncertain', saved: boolean, code: string, note: string, wordsShown: string, message: string }}
 *   saved 为 true 表示页面出现了「草稿已保存」；此时 status 暂记 draft，仍要由调用方做草稿箱只读核对，命中才算数。
 *   退出码口径（脚本约定）：0 成功｜5 超时｜4 没能切到前台｜3 页面元素没找到（多半未登录）｜2 没等到窗口。
 */
export function interpretUiaResult(r) {
  const res = parseResultLine(r.stdout);
  const message = res && typeof res.message === 'string' ? res.message : '';
  const wordsShown = res && res.wordsShown !== undefined && res.wordsShown !== null ? String(res.wordsShown) : '';
  const st = res && typeof res.status === 'string' ? res.status : '';
  const code = r.code === null || r.code === undefined ? NaN : Number(r.code);
  const tail = [String(r.stderr || '').trim(), String(r.stdout || '').replace(/RESULT:[^\n]*/, '').trim()].filter(Boolean).join(' ').slice(-300);
  const base = { wordsShown, message };
  if (r.signal) return { ...base, saved: false, status: 'uncertain', code: 'UIA_EXCEPTION', note: `界面自动化脚本被中止（${r.signal}），是否已写入未知；请到头条号后台核对草稿箱后 resolve` };
  if (!res) {
    if (r.error) return { ...base, saved: false, status: 'failed', code: 'UIA_ERROR', note: `无法启动 powershell.exe：${r.error}` };
    return { ...base, saved: false, status: 'failed', code: 'UIA_ERROR', note: `界面自动化脚本没有输出 RESULT 行（退出码 ${r.code ?? '无'}）${tail ? `：${tail}` : ''}` };
  }
  if (st === 'saved' || (code === 0 && !st)) return { ...base, saved: true, status: 'draft', code: 'UIA_SAVED_VERIFIED', note: '' };
  if (st === 'timeout' || code === 5) return { ...base, saved: false, status: 'failed', code: 'UIA_TIMEOUT', note: `页面在等待时间内没有出现「草稿已保存」${message ? `：${message}` : ''}` };
  if (st === 'pasted_failed' || code === 4) {
    return { ...base, saved: false, status: 'failed', code: 'UIA_NOT_FOREGROUND', note: `头条窗口没能切到前台，正文没有粘贴${message ? `：${message}` : ''}；标题可能已填进编辑器，后台若留下一篇只有标题的草稿请手动删除` };
  }
  if (code === 3 && /未登录/.test(message)) return { ...base, saved: false, status: 'failed', code: 'NEED_LOGIN', note: `头条号未登录（界面自动化：${message}）；先执行 node scripts/push.mjs login` };
  if (code === 3) return { ...base, saved: false, status: 'failed', code: 'UIA_ERROR', note: `头条号编辑器页没找到需要的元素${message ? `：${message}` : ''}` };
  if (code === 2) return { ...base, saved: false, status: 'failed', code: 'UIA_ERROR', note: `没等到头条号窗口${message ? `：${message}` : ''}（Chrome 没起来，或配置目录被另一个浏览器占着）` };
  return { ...base, saved: false, status: 'failed', code: 'UIA_ERROR', note: `界面自动化脚本失败（退出码 ${r.code}${st ? `，status=${st}` : ''}）${message || tail ? `：${message || tail}` : ''}` };
}

// ---------- 方式 uia：草稿箱只读核对 ----------

/** 在接口返回里找 draft_list 数组：先看顶层与 data，再任意层级找键名为 draft_list 的数组；找不到返回 null。 */
export function findDraftList(res) {
  if (!res || typeof res !== 'object') return null;
  if (Array.isArray(res.draft_list)) return res.draft_list;
  if (res.data && Array.isArray(res.data.draft_list)) return res.data.draft_list;
  const stack = [res];
  const seen = new Set();
  while (stack.length) {
    const cur = stack.pop();
    if (!cur || typeof cur !== 'object' || seen.has(cur)) continue;
    seen.add(cur);
    for (const [k, v] of Object.entries(cur)) {
      if (k === 'draft_list' && Array.isArray(v)) return v;
      if (v && typeof v === 'object') stack.push(v);
    }
  }
  return null;
}

const normTitle = t => String(t ?? '').replace(/\s+/g, ' ').trim();

/** 草稿箱核对里「没命中」时封面相关字段的取值：都没有。 */
const NO_COVER_STATE = Object.freeze({ gid: '', covers: null, claimExclusive: null });

/**
 * 从 draft_list 的一项读出草稿编号、封面数、是否声明头条首发（纯函数）。
 * gid 是字符串；covers 是 graphic_extra.pgc_feed_covers（两层 JSON 字符串）解析后的数组长度；claimExclusive 来自 is_exclusive。
 * 解析不出来的项按「未知」给 null，不抛错。
 */
export function draftCoverState(d) {
  const out = { gid: '', covers: null, claimExclusive: null };
  if (!d || typeof d !== 'object') return out;
  if (d.gid !== undefined && d.gid !== null && String(d.gid).trim()) out.gid = String(d.gid).trim();
  try {
    let extra = d.graphic_extra;
    if (typeof extra === 'string') extra = JSON.parse(extra);
    let covers = extra && typeof extra === 'object' ? extra.pgc_feed_covers : undefined;
    if (typeof covers === 'string') covers = JSON.parse(covers);
    if (Array.isArray(covers)) out.covers = covers.length;
  } catch {
    // 解析失败按未知
  }
  const ex = d.is_exclusive;
  if (typeof ex === 'boolean') out.claimExclusive = ex;
  else if (ex === 0 || ex === 1) out.claimExclusive = ex === 1;
  else if (ex === '0' || ex === 'false') out.claimExclusive = false;
  else if (ex === '1' || ex === 'true') out.claimExclusive = true;
  return out;
}

/** 封面与首发状态的人读描述，例如「草稿 7721687608799822379，无封面，已声明头条首发」。 */
export function describeCoverState({ gid, covers, claimExclusive }) {
  const cover = covers === null || covers === undefined ? '封面状态未知' : covers > 0 ? `${covers} 张封面` : '无封面';
  const ex = claimExclusive === null || claimExclusive === undefined ? '头条首发状态未知' : claimExclusive ? '已声明头条首发' : '未声明头条首发';
  return `${gid ? `草稿 ${gid}，` : ''}${cover}，${ex}`;
}

/** update_time 转毫秒时间戳：秒 / 毫秒数字、数字字符串或日期字符串；认不出返回 null。 */
export function toEpochMs(v) {
  if (v === undefined || v === null || v === '') return null;
  if (typeof v === 'number') return Number.isFinite(v) ? (v > 1e12 ? v : v * 1000) : null;
  if (/^\d+$/.test(String(v))) {
    const n = Number(v);
    return n > 1e12 ? n : n * 1000;
  }
  const t = Date.parse(v);
  return Number.isNaN(t) ? null : t;
}

/**
 * 草稿箱只读核对（真实实现）：打开头条号编辑器页，用页面自己的登录态调草稿箱列表接口，按标题精确匹配。
 * 只发一个 GET 请求，不写任何东西。
 * @returns {Promise<{ matched: boolean, gid: string, covers: number|null, claimExclusive: boolean|null, note: string, count?: number }>}
 *   命中时 gid 是草稿编号、covers 是封面数、claimExclusive 是是否声明头条首发（解析不了为 null）。
 */
export async function verifyDraftInBox(page, title, { now = Date.now, freshMs = VERIFY_FRESH_MS } = {}) {
  await page.goto(EDITOR_URL, { waitUntil: 'domcontentloaded', timeout: 45000 });
  if (toutiaoAdapter.isLoginUrl(page.url())) return { matched: false, ...NO_COVER_STATE, note: `核对时被跳到登录页（${page.url()}），登录态可能已失效` };
  const res = await page.evaluate(async url => {
    const read = async r => {
      const t = await r.text();
      try {
        return JSON.parse(t);
      } catch {
        return { code: -1, message: `响应不是 JSON（HTTP ${r.status}）：${t.slice(0, 160)}` };
      }
    };
    try {
      return await read(await fetch(url, { credentials: 'include' }));
    } catch (e) {
      return { code: -1, message: String((e && e.message) || e) };
    }
  }, DRAFT_LIST_URL);
  const list = findDraftList(res);
  if (!list) return { matched: false, ...NO_COVER_STATE, note: `草稿箱列表接口没有返回 draft_list（${(res && (res.message || res.code)) || '无返回'}）` };
  const want = normTitle(title);
  const hit = list.find(d => d && typeof d === 'object' && normTitle(d.title) === want);
  if (!hit) return { matched: false, ...NO_COVER_STATE, note: `草稿箱 ${list.length} 条里没有标题为「${title}」的草稿`, count: list.length };
  const ts = toEpochMs(hit.update_time);
  if (ts !== null && now() - ts > freshMs) return { matched: false, ...NO_COVER_STATE, note: `草稿箱里的同名草稿更新于 ${new Date(ts).toISOString()}，不是刚入箱的这一篇`, count: list.length };
  const cs = draftCoverState(hit);
  const note = `草稿箱共 ${list.length} 条，标题精确命中（${describeCoverState(cs)}${ts !== null ? `，更新于 ${new Date(ts).toISOString()}` : ''}）`;
  return { matched: true, ...cs, note, count: list.length };
}

/**
 * 起一个持久化配置浏览器做只读核对，用完即关。
 * 为什么不是整批只起一次：普通 Chrome 入箱用的是同一个配置目录，Chrome 不允许两个实例同时占着一个配置目录
 * （后来者只会把地址交给先前的实例，也就是把这个窗口开在被接管的浏览器里，写操作又被 7050），
 * 所以核对浏览器只能在每篇入箱之后起、用完就关，下一篇入箱前配置目录是空的。
 * 刚关掉的 Chrome 可能还没释放配置目录锁，起不来就等 3 秒再试一次。
 */
async function withVerifyBrowser(d, cfg, fn) {
  let lastErr = new Error('核对浏览器没有启动');
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let h;
    try {
      h = await d.launch(launchCfg(cfg));
    } catch (err) {
      lastErr = err;
      if (attempt === 0) await d.sleep(3000);
      continue;
    }
    try {
      return await fn(h.page);
    } finally {
      await h.context.close().catch(() => {});
    }
  }
  throw lastErr;
}

// ---------- 方式 wechatsync：解读命令行输出（纯函数，口径来自本机 @wechatsync/cli 1.2.0 的 dist/index.js） ----------

/** 从命令输出里取 JSON 对象：取第一个 { 到最后一个 }（容忍前后夹带的非 JSON 输出），解析失败返回 null。 */
export function parseJsonObject(stdout) {
  const text = String(stdout || '').replace(/^\uFEFF/, '');
  const a = text.indexOf('{');
  const b = text.lastIndexOf('}');
  if (a < 0 || b <= a) return null;
  try {
    const v = JSON.parse(text.slice(a, b + 1));
    return v && typeof v === 'object' ? v : null;
  } catch {
    return null;
  }
}

const outputTail = r => [String(r.stderr || '').trim(), String(r.stdout || '').trim()].filter(Boolean).join(' ').slice(-300);

/**
 * 解读 wechatsync auth toutiao --json。1.2.0 的输出：扩展没连上时是 { success:false, error, errorDetail:{ code:'EXTENSION_OFFLINE' } }（退出码 1）；
 * 连上了是 checkAuth 的结果 { isAuthenticated, username?, error? }；不带平台名时是 { authenticated:[…], unauthenticated:[…] }，这里也兼容。
 * 扩展未连接 / 未配对 / 头条号未在扩展里登录 → { ok:false, note }；命令跑不起来或输出不是 JSON → 抛中文错误（退出码 1，零写入）。
 */
export function interpretWechatsyncAuth(r) {
  if (r.error) throw new Error(`无法运行 wechatsync：${r.error}。请确认已全局安装 @wechatsync/cli（本机验证版本 1.2.0）`);
  const j = parseJsonObject(r.stdout);
  if (!j) throw new Error(`wechatsync auth 的输出不是 JSON（退出码 ${r.code ?? '无'}）${outputTail(r) ? `：${outputTail(r)}` : ''}。请确认 wechatsync 命令可用（本机验证版本 1.2.0）`);
  const detail = j.errorDetail || {};
  if (detail.code === 'EXTENSION_OFFLINE') return { ok: false, note: `Wechatsync 扩展未连接命令行，或未配对（${j.error || detail.message || '扩展没有响应'}）` };
  const loggedIn = Array.isArray(j.authenticated)
    ? j.authenticated.some(p => p && String(p.id || p.platform || '').toLowerCase() === PLATFORM)
    : j.isAuthenticated === true;
  if (!loggedIn) {
    return { ok: false, note: `Wechatsync 扩展未连接命令行，或未配对；或头条号没有在扩展里登录（${j.error || detail.message || `isAuthenticated=${JSON.stringify(j.isAuthenticated)}`}）` };
  }
  return { ok: true, note: j.username ? `扩展已连接，头条号已登录：${j.username}` : '扩展已连接，头条号已登录' };
}

/** wechatsync 失败码映射：recoverable:false 的三个信号码原样用，其余加 WECHATSYNC_ 前缀。 */
const wsFailure = (status, code, note, url = '') => ({ status, code, note, url });

/**
 * 解读 wechatsync sync <稿> -p toutiao --json，只看 toutiao 那一项。1.2.0 的输出：
 *   成功路径 { success, syncId, title, successCount, failedCount, results:[{ platform, success, draftOnly?, postUrl?, error?, errorDetail:{ code, message, recoverable, agent_hint } }] }；
 *   扩展没连上 { success:false, error, errorDetail:{ code:'EXTENSION_OFFLINE' } }；请求发出去后出错 { success:false, error }（没有 errorDetail）。
 * @returns {{ status: 'draft'|'failed'|'uncertain', code: string, note: string, url: string }}
 */
export function interpretWechatsyncSync(r) {
  if (r.error) return wsFailure('failed', 'WECHATSYNC_ERROR', `无法运行 wechatsync：${r.error}`);
  const j = parseJsonObject(r.stdout);
  if (!j) return wsFailure('failed', 'WECHATSYNC_ERROR', `wechatsync sync 的输出不是 JSON（退出码 ${r.code ?? '无'}）${outputTail(r) ? `：${outputTail(r)}` : ''}`);
  const top = j.errorDetail || {};
  if (top.code) {
    if (top.code === 'EXTENSION_OFFLINE') return wsFailure('failed', 'EXTENSION_OFFLINE', `Wechatsync 扩展未连接命令行，或未配对（${j.error || top.message || '扩展没有响应'}）`);
    if (top.code === 'AUTH_EXPIRED') return wsFailure('failed', 'NEED_LOGIN', `头条号在 Wechatsync 扩展里登录态失效（${j.error || top.message || ''}）；在扩展里重新登录头条号`);
    if (top.code === 'RATE_LIMITED') return wsFailure('failed', 'RATE_LIMITED', `头条限流（${j.error || top.message || ''}），当天不再尝试`);
    return wsFailure('failed', `WECHATSYNC_${top.code}`, `${j.error || top.message || '同步失败'}${top.agent_hint ? `；建议：${top.agent_hint}` : ''}`);
  }
  const results = Array.isArray(j.results) ? j.results : [];
  const x = results.find(it => it && typeof it === 'object' && String(it.platform || '').toLowerCase() === PLATFORM);
  if (!x) {
    if (j.success === false) {
      return wsFailure('uncertain', 'WECHATSYNC_UNCONFIRMED', `wechatsync 没有返回头条那项结果（${j.error || '未知错误'}），是否已存入不确定；请到头条号后台核对草稿箱后 resolve`);
    }
    return wsFailure('failed', 'WECHATSYNC_NO_RESULT', `wechatsync 的返回里没有头条（toutiao）那一项：${JSON.stringify(j).slice(0, 200)}`);
  }
  if (x.success) {
    if (x.draftOnly === false) {
      return wsFailure('uncertain', 'WECHATSYNC_NOT_DRAFT_ONLY', `扩展报告同步成功但不是草稿（draftOnly=false${x.postUrl ? `，${x.postUrl}` : ''}），可能已被直接发出；请立即到头条号后台核对后 resolve`, x.postUrl || '');
    }
    return wsFailure('draft', 'WECHATSYNC_SAVED', `经 Wechatsync 扩展存入头条草稿箱（扩展报告成功${x.postUrl ? `：${x.postUrl}` : ''}）；草稿无封面，发布前在后台选一张`, x.postUrl || '');
  }
  const d = x.errorDetail || {};
  const dc = String(d.code || '');
  if (d.recoverable === false && dc === 'AUTH_EXPIRED') return wsFailure('failed', 'NEED_LOGIN', `头条号在 Wechatsync 扩展里登录态失效（${x.error || '未登录'}）；在扩展里重新登录头条号`);
  if (d.recoverable === false && dc === 'EXTENSION_OFFLINE') return wsFailure('failed', 'EXTENSION_OFFLINE', `Wechatsync 扩展未连接命令行，或未配对（${x.error || '扩展掉线'}）`);
  if (d.recoverable === false && dc === 'RATE_LIMITED') return wsFailure('failed', 'RATE_LIMITED', `头条限流（${x.error || '操作频繁'}），当天不再尝试${d.agent_hint ? `；建议：${d.agent_hint}` : ''}`);
  return wsFailure('failed', `WECHATSYNC_${dc || 'FAILED'}`, `${x.error || '未知错误'}${d.agent_hint ? `；建议：${d.agent_hint}` : ''}`);
}

// ---------- 方式 uia：封面后处理（纯函数） ----------

/** 路径只含可打印英文字符（设封面脚本靠剪贴板把路径粘进系统文件框，中文路径没验证过）。 */
const isAsciiPath = p => /^[\x20-\x7E]*$/.test(String(p));

/**
 * 封面文件路径：固定 <dataDir>/cover/<内容键>.png；含非英文字符时改用系统临时目录下的 moshuo-toutiao-publish-cover-<内容键>.png；
 * 仍含非英文字符就不做封面，file 为空串并给出原因。
 */
export function chooseCoverFile(dataDir, key, { tmpdir = () => os.tmpdir() } = {}) {
  const primary = path.join(dataDir, 'cover', `${key}.png`);
  if (isAsciiPath(primary)) return { file: primary, fallback: false, reason: '' };
  const alt = path.join(tmpdir(), `moshuo-toutiao-publish-cover-${key}.png`);
  if (isAsciiPath(alt)) return { file: alt, fallback: true, reason: '' };
  return { file: '', fallback: true, reason: `封面路径含非英文字符，设封面脚本没法把路径粘进系统文件框（${primary}；${alt}）` };
}

/** Python 解释器候选（纯函数）：配置 cover.python → 环境变量 PYTHON → python（PATH）→ py -3。每项是 [命令, …前缀参数]。 */
export function pythonCandidates(python, env = process.env) {
  const list = [];
  for (const p of [python, env.PYTHON]) if (p !== undefined && p !== null && String(p).trim()) list.push([String(p).trim()]);
  list.push(['python'], ['py', '-3']);
  return list;
}

/**
 * 解读 cover.py 的一次运行（纯函数）。
 * @returns {{ ok: boolean, file: string, note: string }} ok 时 file 是封面路径（脚本打到 stdout 的那一行，退而求其次是 --out 指定的路径）；失败时 note 是原因。
 */
export function interpretCoverGen(r, out) {
  const tail = [String(r.stderr || '').trim(), String(r.stdout || '').trim()].filter(Boolean).join(' ').slice(-300);
  if (r.signal) return { ok: false, file: '', note: `生成封面时 Python 被中止（${r.signal}）` };
  if (r.error) return { ok: false, file: '', note: `没有找到可用的 Python（${r.error}）；请在 config.json 的 publish.cover.python 指定解释器路径（需装 Pillow），或设置环境变量 PYTHON` };
  if (r.code !== 0) return { ok: false, file: '', note: `生成封面失败（退出码 ${r.code}）${tail ? `：${tail}` : ''}` };
  const line = String(r.stdout || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean).pop() || '';
  const file = [line, out].find(f => f && fs.existsSync(f)) || '';
  if (!file) return { ok: false, file: '', note: `生成封面失败：脚本退出码 0 但没有找到封面文件（${out}）` };
  return { ok: true, file, note: '' };
}

/** uia-cover.ps1 退出码的含义（脚本约定）。 */
const COVER_EXIT_MEANING = { 2: '参数错误', 3: '没等到窗口或页面元素（锁屏时也会这样）', 4: '文件框没出现或没关', 5: '上传失败', 6: '封面没设上', 7: '取消头条首发失败' };

/**
 * 解读 uia-cover.ps1 的一次运行（纯函数）。脚本输出 RESULT:{"status":"cover_set|cover_failed|upload_failed|dialog_missing|error|exclusive_unchecked",
 * "exclusiveUnchecked":true|false|null,"message":"…"}，退出码 0 成功。
 * @param {{ uncheckExclusive?: boolean }} o 是否传了 -UncheckExclusive：没传就不看 exclusiveUnchecked（给 null）
 * @returns {{ cover: 'set'|'failed', exclusiveUnchecked: boolean|null, note: string }}
 *   cover 为 failed 时 note 是原因（含脚本 status 与 message）；为 set 时 note 只在「首发没取消成」时有内容，否则为空串。
 */
export function interpretCoverUia(r, { uncheckExclusive = true } = {}) {
  const res = parseResultLine(r.stdout);
  const message = res && typeof res.message === 'string' ? res.message : '';
  const status = res && typeof res.status === 'string' ? res.status : '';
  const code = r.code === null || r.code === undefined ? NaN : Number(r.code);
  const tail = [String(r.stderr || '').trim(), String(r.stdout || '').replace(/RESULT:[^\n]*/, '').trim()].filter(Boolean).join(' ').slice(-300);
  const detail = `${status ? `脚本 status=${status}，` : ''}退出码 ${r.code ?? '无'}${message ? `：${message}` : tail ? `：${tail}` : ''}`;
  const flag = v => (v === true ? true : v === false ? false : null);
  if (r.signal) return { cover: 'failed', exclusiveUnchecked: null, note: `设封面时 PowerShell 被中止（${r.signal}），封面是否设上未知` };
  if (r.error) return { cover: 'failed', exclusiveUnchecked: null, note: `无法启动 powershell.exe：${r.error}` };
  if (!res) return { cover: 'failed', exclusiveUnchecked: null, note: `设封面脚本没有输出 RESULT 行（退出码 ${r.code ?? '无'}）${tail ? `：${tail}` : ''}` };
  const reported = uncheckExclusive ? flag(res.exclusiveUnchecked) : null;
  // 脚本以 status 为准：cover_set 时封面已设上（退出码 7 只表示「头条首发」没取消成）
  if (status !== 'cover_set') {
    const meaning = COVER_EXIT_MEANING[code] ? `（${COVER_EXIT_MEANING[code]}）` : '';
    return { cover: 'failed', exclusiveUnchecked: null, note: `设封面脚本失败${meaning}：${detail}` };
  }
  if (uncheckExclusive && reported !== true) return { cover: 'set', exclusiveUnchecked: reported, note: `头条首发未能取消勾选${message ? `（${message}）` : code !== 0 ? `（退出码 ${r.code}）` : '（脚本没有报告结果）'}` };
  return { cover: 'set', exclusiveUnchecked: reported, note: '' };
}

/** 稿件进草稿箱后的封面后处理没做（没启用、不是 uia 方式、稿件没进草稿箱）时的结果。 */
const coverSkipped = (coverNote = '') => ({ cover: 'skipped', coverNote, coverFile: '', exclusiveUnchecked: null });

/**
 * 封面后处理：生成封面 → 调 uia-cover.ps1 设封面并取消头条首发 → 等 COVER_RECHECK_MS 只读复核。
 * 只在 uia 方式、这一篇已判定 draft / UIA_SAVED_VERIFIED 时调用；成败只体现在返回值里，不抛错、不改稿件结论。
 * @param {object} v 判定 draft 的那次草稿箱核对结果（要有 gid）
 * @returns {Promise<{ cover: 'set'|'skipped'|'failed', coverNote: string, coverFile: string, exclusiveUnchecked: boolean|null }>}
 */
async function coverPostProcess({ e, cfg, err, d, v }) {
  const cc = cfg.cover;
  if (!cc.enabled) return coverSkipped('草稿无封面，发布前在后台选一张（封面后处理已关闭：publish.cover.enabled 为 false）');
  const fail = note => ({ cover: 'failed', coverNote: `封面未设置：${note}`, coverFile: '', exclusiveUnchecked: null });
  const gid = String(v.gid || '').trim();
  if (!gid) return fail('草稿箱核对没拿到草稿编号，没法对这篇草稿设封面');
  const chosen = chooseCoverFile(cfg.dataDir, e.key);
  if (!chosen.file) return fail(chosen.reason);
  const coverFile = chosen.file;

  // 1. 生成封面（已存在就不重复生成）
  if (fs.existsSync(coverFile)) {
    err(`封面已存在，不重复生成：${coverFile}`);
  } else {
    err(`生成封面：${coverFile}${chosen.fallback ? '（数据目录含非英文字符，改用系统临时目录）' : ''}`);
    let gen;
    try {
      gen = interpretCoverGen(await d.cover({ title: e.title, out: coverFile, brand: cc.brand, width: cc.width, height: cc.height, python: cc.python, script: COVER_PY }), coverFile);
    } catch (err2) {
      gen = { ok: false, file: '', note: `生成封面时执行异常：${err2.message}` };
    }
    if (!gen.ok) {
      err(`封面没有生成：${gen.note}`);
      return fail(gen.note);
    }
  }

  // 2. 设封面并取消头条首发
  err(`给草稿 ${gid} 设封面${cc.uncheckExclusive ? '并取消勾选「头条首发」' : ''}（界面自动化）`);
  let r;
  try {
    r = await d.coverUia({ gid, coverFile, uncheckExclusive: cc.uncheckExclusive, script: UIA_COVER_SCRIPT });
  } catch (err2) {
    err(`设封面脚本：执行异常（${err2.message}）`);
    return fail(`设封面脚本执行异常：${err2.message}`);
  }
  const u = interpretCoverUia(r, { uncheckExclusive: cc.uncheckExclusive });
  if (u.cover !== 'set') {
    err(`设封面脚本：${u.note}`);
    return fail(u.note);
  }
  if (u.note) err(`设封面脚本：封面已设置，但${u.note}`);

  // 3. 复核：只读接口再看一眼封面与首发状态
  err(`等 ${COVER_RECHECK_MS / 1000} 秒后用只读接口复核封面与头条首发`);
  await d.sleep(COVER_RECHECK_MS);
  let v2;
  try {
    v2 = await withVerifyBrowser(d, cfg, page => d.verify(page, e.title));
  } catch (err2) {
    v2 = { matched: false, failed: true, note: `复核没做成（${err2.message}）` };
  }
  const covered = v2.matched && v2.covers !== null && v2.covers !== undefined && v2.covers > 0;
  if (!covered) {
    const why = v2.failed ? v2.note : !v2.matched ? `复核没找到这篇草稿（${v2.note}）` : v2.covers === null || v2.covers === undefined ? `复核读不到封面状态（${v2.note}）` : '复核仍无封面';
    const note = `脚本报告已设置，但${why}`;
    err(`封面复核：${note}`);
    return { ...fail(note), exclusiveUnchecked: u.exclusiveUnchecked };
  }
  const parts = ['封面已设置'];
  let exclusiveUnchecked = u.exclusiveUnchecked;
  if (cc.uncheckExclusive) {
    // 脚本说取消了、复核却显示仍声明首发：以复核为准
    if (exclusiveUnchecked === true && v2.claimExclusive === true) exclusiveUnchecked = false;
    parts.push(exclusiveUnchecked === true ? '头条首发已取消勾选' : u.note || '头条首发未能取消勾选（复核显示仍声明头条首发）');
  }
  const coverNote = parts.join('；');
  err(`封面复核：${coverNote}（${v2.note}）`);
  return { cover: 'set', coverNote, coverFile, exclusiveUnchecked };
}

// ---------- 依赖 ----------

/**
 * 调 uia-draft.ps1（真实实现）。Windows PowerShell 5.1 必须用 powershell.exe -NoProfile -STA -ExecutionPolicy Bypass -File 调用。
 * 只传脚本已有的参数：-Title -HtmlFile -TextFile，外加 -Profile（技能的配置目录，登录态在这里）、-Chrome（配了才传）、两个等待秒数。
 * @returns {{ code: number|null, signal: string, error: string, stdout: string, stderr: string }}
 */
function runUiaScript({ title, htmlFile, textFile, profileDir, chromePath = '', loadWaitSeconds = DEFAULT_PUBLISH.uia.loadWaitSeconds, saveWaitSeconds = DEFAULT_PUBLISH.uia.saveWaitSeconds, script = UIA_SCRIPT }) {
  const args = ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', script, '-Title', String(title), '-HtmlFile', htmlFile, '-TextFile', textFile];
  if (profileDir) args.push('-Profile', profileDir);
  if (chromePath) args.push('-Chrome', chromePath);
  if (loadWaitSeconds) args.push('-LoadWaitSeconds', String(loadWaitSeconds));
  if (saveWaitSeconds) args.push('-SaveWaitSeconds', String(saveWaitSeconds));
  const r = spawnSync('powershell.exe', args, {
    windowsHide: true,
    timeout: (Number(loadWaitSeconds) || 0) * 1000 + (Number(saveWaitSeconds) || 0) * 1000 + UIA_SPAWN_GRACE_MS,
    maxBuffer: 16 * 1024 * 1024,
  });
  return collectSpawn(r);
}

/** cmd.exe 下的参数加引号：Windows 文件名不允许双引号，包一层引号防空格把路径拆开即可。 */
const quoteCmdArg = s => `"${String(s)}"`;

/**
 * 调 wechatsync 命令行（真实实现）。全局 --timeout 放在子命令前（commander 缺省允许放后，但放前最稳）。
 * Windows 上 wechatsync 是 .cmd 垫片，必须经 cmd.exe（shell:true），参数逐个加引号；其它平台直接起。
 */
function runWechatsyncBin(args) {
  const opts = { windowsHide: true, timeout: WECHATSYNC_SPAWN_TIMEOUT_MS, maxBuffer: 32 * 1024 * 1024 };
  const r = process.platform === 'win32' ? spawnSync(['wechatsync', ...args].map(quoteCmdArg).join(' '), { ...opts, shell: true }) : spawnSync('wechatsync', args, opts);
  return collectSpawn(r);
}

/**
 * 调 cover.py 生成封面（真实实现）。解释器按「cover.python → 环境变量 PYTHON → python → py -3」逐个试，起不来（或只是 Windows 的
 * python 占位程序，退出码 9009）就换下一个；找到后带 PYTHONUTF8 / PYTHONIOENCODING 跑脚本，硬超时 COVER_SPAWN_TIMEOUT_MS。
 */
function runCoverGen({ title, out, brand, width, height, python = '', script = COVER_PY }) {
  const args = ['--title', String(title), '--out', out];
  if (brand) args.push('--brand', String(brand));
  args.push('--width', String(width), '--height', String(height));
  const env = { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' };
  let last = null;
  for (const [cmd, ...pre] of pythonCandidates(python)) {
    const r = collectSpawn(spawnSync(cmd, [...pre, script, ...args], { windowsHide: true, timeout: COVER_SPAWN_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024, env }));
    if (r.error || r.code === 9009) {
      last = r;
      continue;
    }
    if (r.code === 0 && !fs.existsSync(out)) return { ...r, code: 1, stderr: `cover.py 退出码 0 但没有生成封面文件：${out}` };
    return r;
  }
  return last || { code: null, signal: '', error: 'spawnSync ENOENT（没有找到 python）', stdout: '', stderr: '' };
}

/**
 * 调 uia-cover.ps1（真实实现）：-Gid 草稿编号 -CoverFile 封面路径，uncheckExclusive 为 true 时加 -UncheckExclusive。
 * 脚本自己启动并关闭技能专用 Chrome；锁屏时退出码 3。
 */
function runCoverUiaScript({ gid, coverFile, uncheckExclusive = true, script = UIA_COVER_SCRIPT }) {
  const args = ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', script, '-Gid', String(gid), '-CoverFile', coverFile];
  if (uncheckExclusive) args.push('-UncheckExclusive');
  return collectSpawn(spawnSync('powershell.exe', args, { windowsHide: true, timeout: UIA_COVER_SPAWN_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 }));
}

/** 真实依赖：适配器、浏览器、出口自检、等待、机检、时钟、随机数、界面自动化脚本、草稿箱只读核对、封面生成与设封面脚本、wechatsync 命令行、平台。测试里逐项替换成假实现。 */
export function realDeps() {
  return {
    adapter: toutiaoAdapter,
    launch: cfg => browser.launchProfileContext(cfg),
    egress: (page, cfg, o) => checkEgress(page, cfg, o),
    sleep: ms => browser.sleep(ms),
    lint: (file, root, today) => lintDraft(file, root, today),
    now: () => new Date(),
    rand: () => Math.random(),
    uia: o => runUiaScript(o),
    verify: (page, title) => verifyDraftInBox(page, title),
    cover: o => runCoverGen(o),
    coverUia: o => runCoverUiaScript(o),
    wechatsync: args => runWechatsyncBin(args),
    platform: () => process.platform,
    locked: () => detectScreenLocked(),
  };
}

/**
 * 锁屏检测（Windows）：锁屏时输入桌面不可访问。锁屏状态下界面自动化全部失效（窗口激活不了、按键发不出去、页面不渲染），
 * 2026-12-22、12-23 早上 07:30 的定时运行都因此在「未登录」上误判。非 Windows 一律返回没锁。
 */
export async function detectScreenLocked() {
  if (process.platform !== 'win32') return false;
  const ps = "Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public class L { [DllImport(\"user32.dll\")] public static extern IntPtr OpenInputDesktop(uint f, bool i, uint a); [DllImport(\"user32.dll\")] public static extern bool CloseDesktop(IntPtr h); }'; $d = [L]::OpenInputDesktop(0, $false, 256); if ($d -eq [IntPtr]::Zero) { 'locked' } else { [void][L]::CloseDesktop($d); 'unlocked' }";
  return new Promise(resolve => {
    try {
      const child = spawn('powershell.exe', ['-NoProfile', '-Command', ps], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
      let out = '';
      const timer = setTimeout(() => { child.kill(); resolve(false); }, 20000);
      child.stdout.on('data', buf => { out += buf; });
      child.on('error', () => { clearTimeout(timer); resolve(false); });
      child.on('close', () => { clearTimeout(timer); resolve(out.trim() === 'locked'); });
    } catch {
      resolve(false);
    }
  });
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

/** --adapter 的取值：只能是 uia / wechatsync / builtin（大小写不敏感），只能给一次。 */
function resolveAdapterOption(v) {
  if (Array.isArray(v)) throw new UsageError('--adapter 只能给一次');
  const s = String(v).trim().toLowerCase();
  if (!ADAPTERS.includes(s)) throw new UsageError(`--adapter 只能是 ${ADAPTERS.join('、')} 之一，现在是 ${JSON.stringify(v)}`);
  return s;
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

// ---------- 入箱：三种方式共用的片段 ----------

/** 把一次入箱结果写进账本并回填到逐稿条目（r.code 就是账本里的 adapterStatus）。 */
function commitResult(e, it, r, { st, P }) {
  S.record(st, e.key, { title: e.title, sourcePath: e.file, sha: sha256Hex(it.text) }, PLATFORM, { status: r.status, adapterStatus: r.code, itemId: r.itemId || '', url: r.url || '', note: r.note || '' });
  S.saveState(P.stateFile, st);
  Object.assign(e, { status: r.status, code: r.code, pgcId: r.itemId || '', url: r.url || '', screenshot: r.screenshot || '', note: r.note || '' });
  if (r.cover) Object.assign(e, r.cover);
}

/** 某一稿结果不是 draft：本批立即停止，其余稿记 SKIPPED_AFTER_FAILURE。 */
function stopBatch(ready, i, e) {
  for (const rest of ready.slice(i + 1)) {
    rest.code = 'SKIPPED_AFTER_FAILURE';
    rest.note = `前一稿「${e.title}」结果为 ${e.status}（${e.code}），本批停止，这一稿没有尝试`;
  }
}

/** 取发布锁：取不到报中文错误（退出码 1）。 */
function takeLock(P) {
  const lock = acquireLock(P.lockFile);
  if (!lock.acquired) throw new Error(`已有发布进程在运行（pid ${lock.holder && lock.holder.pid}），本次不执行`);
}

/** 入箱前按当下账本再判一次（日限以此刻已入箱的篇数为准）；不跑返回 false 并把结论写进条目。 */
function recheckLedger(e, { st, limits, d }) {
  const again = S.decide(st, e.key, PLATFORM, limits, d.now());
  if (again.action === 'run') return true;
  e.code = again.code;
  e.note = again.reason;
  return false;
}

const intervalWait = (d, interval) => d.sleep(interval.minMs + d.rand() * (interval.maxMs - interval.minMs));

/** uia 入箱结束：核对命中的稿删掉临时正文文件；其余（失败、没核对上）保留，路径已写进 note，便于人工粘贴。 */
function cleanupClipboardFiles(entries) {
  for (const e of entries) {
    if (!e.clipboard || e.status !== 'draft') continue;
    for (const f of Object.values(e.clipboard)) {
      try {
        fs.unlinkSync(f);
      } catch {
        // 文件已不在
      }
    }
  }
}

const tempFilesNote = files => `；临时正文文件保留：${files.htmlFile}、${files.textFile}（可手动粘贴）`;

// ---------- 入箱方式：builtin（内置接口路线） ----------

/**
 * 内置接口路线。2026-12-21 实测：在被自动化调试协议接管的浏览器里发存草稿请求，头条返回 7050；连头条网页自己的自动保存也一样。
 * 根因是浏览器被自动化协议接管，与 IP、登录会话无关。所以仅作保留，不再是缺省。
 */
async function runBuiltin({ ready, items, cfg, P, limits, st, err, d }) {
  err(`可入箱 ${ready.length} 篇，方式 builtin（内置接口路线；2026-12-21 实测在头条返回 7050，仅作保留）。启动浏览器（Profile：${cfg.profileDir}）`);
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
        takeLock(P);
        try {
          for (let i = 0; i < ready.length; i += 1) {
            const e = ready[i];
            const it = items[e.index];
            // 入箱前按当下账本再判一次：日限以此刻已入箱的篇数为准
            if (!recheckLedger(e, { st, limits, d })) continue;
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
              stopBatch(ready, i, e);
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

// ---------- 入箱方式：uia（普通浏览器 + 界面自动化，缺省，仅 Windows） ----------

/**
 * 一篇稿的 uia 入箱：写临时正文 → 调脚本（timeout 只重跑一次）→ 页面显示已保存后用只读接口核对草稿箱 → 判定 draft 后做封面后处理。
 * 封面后处理的结论挂在返回值的 cover 字段上（{ cover, coverNote, coverFile, exclusiveUnchecked }），不改 status / code。
 */
async function uiaPushOne({ e, it, cfg, err, d }) {
  const files = clipboardFiles(it.file);
  // 正文：本轨道不配图，渲染后出现 <img> 一律拒存——在启动任何浏览器之前
  const html = htmlForToutiao(it.body);
  if (toutiaoAdapter.hasImage(html)) {
    return { status: 'failed', code: 'IMAGE_IN_BODY', note: '正文含 <img> 标签，本轨道不配图，已拒存（没有启动浏览器）：先用 node scripts/lint.mjs 机检并去掉配图' };
  }
  const plain = markdownToPlain(it.body);
  fs.writeFileSync(files.htmlFile, html, 'utf8');
  fs.writeFileSync(files.textFile, plain, 'utf8');
  // 记在条目上：入箱结束时 draft 的删掉，其余保留（路径写进 note）
  e.clipboard = files;
  err(`入箱「${e.title}」：普通 Chrome 打开头条号编辑器，界面自动化写标题、粘贴带格式正文（临时文件 ${files.htmlFile}）`);
  const call = () => d.uia({ title: e.title, htmlFile: files.htmlFile, textFile: files.textFile, profileDir: cfg.profileDir, chromePath: cfg.uia.chromePath || cfg.chromePath, loadWaitSeconds: cfg.uia.loadWaitSeconds, saveWaitSeconds: cfg.uia.saveWaitSeconds, script: UIA_SCRIPT });
  const logResult = r => err(`界面自动化返回：${r.code}${r.message ? `（${r.message}）` : ''}${r.wordsShown ? `，编辑器显示 ${r.wordsShown} 字` : ''}`);
  // 判定 draft：先把入箱结论定下来，再做封面后处理（封面成败只追加到 note 与 cover 字段）
  const finishDraft = async (v, base) => {
    const cover = await coverPostProcess({ e, cfg, err, d, v });
    return { status: 'draft', code: 'UIA_SAVED_VERIFIED', note: `${base}；${cover.coverNote}`, cover };
  };
  let first;
  try {
    first = interpretUiaResult(await call());
  } catch (err2) {
    // 脚本可能已经跑了一半：结果不确定，锁定待人工核对
    return { status: 'uncertain', code: 'UIA_EXCEPTION', note: `界面自动化脚本执行异常：${err2.message}。请到头条号后台核对草稿箱后 resolve` };
  }
  logResult(first);
  if (first.code === 'UIA_TIMEOUT') {
    // 偶发：页面在期限内没出现保存状态。先只读核对草稿箱——第一次可能其实已经保存、只是状态没被识别到，
    // 草稿箱里有了就不再粘一遍（否则多出一篇同标题的草稿）；没有才对同一篇重跑一次。只重跑这一种情况、只重跑一次。
    err(`页面没在 ${cfg.uia.saveWaitSeconds} 秒内出现保存状态：等 ${UIA_RETRY_WAIT_MS / 1000} 秒，先只读核对草稿箱，没有再重跑一次`);
    await d.sleep(UIA_RETRY_WAIT_MS);
    let pre;
    try {
      pre = await withVerifyBrowser(d, cfg, page => d.verify(page, e.title));
    } catch (err2) {
      pre = { matched: false, note: `预核对没做成（${err2.message}）` };
    }
    if (pre.matched) {
      err(`草稿箱预核对：命中（${pre.note}），不再重跑`);
      return await finishDraft(pre, `普通浏览器方式入箱，草稿箱只读核对命中（第一次页面没出现保存状态：${first.message}；核对：${pre.note}）`);
    }
    err(`草稿箱预核对：未命中（${pre.note}），同一篇重跑一次`);
    try {
      first = interpretUiaResult(await call());
    } catch (err2) {
      return { status: 'uncertain', code: 'UIA_EXCEPTION', note: `界面自动化脚本重跑时执行异常：${err2.message}。请到头条号后台核对草稿箱后 resolve` };
    }
    logResult(first);
  }
  if (!first.saved) return { status: first.status, code: first.code, note: first.note };

  // 页面显示已保存，但编辑器显示的字数远少于正文：多半只存进了标题或正文被截断，结果不确定
  const shownWords = Number(first.wordsShown);
  const expectedWords = countChars(plain);
  if (Number.isFinite(shownWords) && shownWords > 0 && expectedWords > 0 && shownWords < expectedWords * UIA_MIN_BODY_RATIO) {
    err(`编辑器显示 ${shownWords} 字，正文约 ${expectedWords} 字：疑似没存全`);
    return { status: 'uncertain', code: 'UIA_BODY_INCOMPLETE', note: `页面显示已保存，但编辑器只显示 ${shownWords} 字（正文约 ${expectedWords} 字），可能只存进了标题或正文被截断；请到头条号后台核对后 resolve` };
  }

  // 页面显示「草稿已保存」：等几秒让草稿落库，再用只读接口到草稿箱按标题精确核对
  err(`等 ${cfg.uia.verifyAfterSeconds} 秒后用只读接口核对草稿箱（标题精确匹配）`);
  await d.sleep(cfg.uia.verifyAfterSeconds * 1000);
  let v;
  try {
    v = await withVerifyBrowser(d, cfg, page => d.verify(page, e.title));
  } catch (err2) {
    return { status: 'uncertain', code: 'UIA_SAVED_UNVERIFIED', note: `页面显示已保存，但草稿箱只读核对没做成（${err2.message}）；请到头条号后台核对后 resolve` };
  }
  // 脚本的 message 本身就是「页面显示「草稿已保存」」这样的完整句子，原样带上
  const shown = `${first.message || '页面显示「草稿已保存」'}${first.wordsShown ? `，编辑器显示 ${first.wordsShown} 字` : ''}`;
  if (v.matched) {
    err(`草稿箱核对：命中（${v.note}）`);
    return await finishDraft(v, `普通浏览器方式入箱，草稿箱只读核对命中（${shown}；${v.note}）`);
  }
  err(`草稿箱核对：未命中（${v.note}）`);
  return { status: 'uncertain', code: 'UIA_SAVED_UNVERIFIED', note: `页面显示已保存但草稿箱没找到，请到头条号后台核对后 resolve（${shown}；${v.note}）` };
}

async function runUia({ ready, items, cfg, P, limits, st, err, d }) {
  if (d.platform() !== 'win32') {
    throw new Error('uia 方式只支持 Windows（依赖 powershell.exe 与 Windows 界面自动化）：请在轨道目录 config.json 的 publish.adapter 改为 wechatsync，或用 --adapter wechatsync / --adapter builtin');
  }
  const interval = parseInterval(cfg.intervalSeconds);
  err(`可入箱 ${ready.length} 篇，方式 uia（普通 Chrome + 界面自动化，不经自动化调试协议）。先用持久化配置浏览器做只读预检（Profile：${cfg.profileDir}）`);
  if (await d.locked()) {
    // 锁屏：不启浏览器、不查登录态（页面不渲染会被误判成未登录并触发当天熔断）、不写账本，稿子原样保留
    for (const e of ready) {
      e.code = 'SKIPPED_SCREEN_LOCKED';
      e.note = '电脑处于锁屏状态，界面自动化无法进行（窗口无法激活、页面不渲染）；本次不写入任何东西，解锁后重跑补入箱';
    }
    err('电脑处于锁屏状态，本批不入箱，稿子保留');
    return;
  }
  // 5. 登录态 → 6. 出口自检：只读，整批一次。做完立刻关浏览器：普通 Chrome 入箱要用同一个配置目录，两者不能同时开着。
  const { context, page } = await d.launch(launchCfg(cfg));
  let passed = false;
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
      const eg = await d.egress(page, cfg.egress, { log: err });
      if (!eg.ok) {
        for (const e of ready) {
          e.code = 'SKIPPED_EGRESS';
          e.note = `出口自检不通过，零写入：${eg.reason}`;
        }
        err(`出口自检不通过，零写入：${eg.reason}`);
      } else {
        passed = true;
      }
    }
  } finally {
    await context.close().catch(() => {});
  }
  if (!passed) return;

  // 7. 取发布锁，逐稿入箱
  takeLock(P);
  try {
    for (let i = 0; i < ready.length; i += 1) {
      const e = ready[i];
      const it = items[e.index];
      if (!recheckLedger(e, { st, limits, d })) continue;
      const r = await uiaPushOne({ e, it, cfg, err, d });
      if (r.status !== 'draft' && e.clipboard) r.note += tempFilesNote(e.clipboard);
      commitResult(e, it, r, { st, P });
      if (r.status !== 'draft') {
        stopBatch(ready, i, e);
        break;
      }
      // 8. 篇间随机等待 intervalSeconds（最后一篇不等）
      if (i < ready.length - 1) await intervalWait(d, interval);
    }
  } finally {
    releaseLock(P.lockFile);
  }
}

// ---------- 入箱方式：wechatsync（经用户浏览器里的扩展） ----------

async function runWechatsync({ ready, items, cfg, P, limits, st, err, d }) {
  const interval = parseInterval(cfg.intervalSeconds);
  const timeout = ['--timeout', String(WECHATSYNC_TIMEOUT_MS)];
  err(`可入箱 ${ready.length} 篇，方式 wechatsync（经你自己 Chrome/Edge 里的 Wechatsync 扩展入箱；不做出口自检与登录态的浏览器检查）`);
  // 预检：扩展连上了命令行，且头条号在扩展里是登录状态。不通过零写入。
  const pre = interpretWechatsyncAuth(await d.wechatsync([...timeout, 'auth', PLATFORM, '--json']));
  if (!pre.ok) {
    const fix = '。处理：打开装有 Wechatsync 扩展的 Chrome/Edge，确认已配对（wechatsync doctor --json），并在扩展里登录头条号';
    for (const e of ready) {
      e.code = 'EXTENSION_OFFLINE';
      e.note = `${pre.note}${fix}`;
    }
    err(`Wechatsync 不可用，本批不写入任何东西：${pre.note}`);
    return;
  }
  err(`Wechatsync：${pre.note}`);

  takeLock(P);
  try {
    for (let i = 0; i < ready.length; i += 1) {
      const e = ready[i];
      const it = items[e.index];
      if (!recheckLedger(e, { st, limits, d })) continue;
      err(`入箱「${e.title}」：wechatsync sync，只同步到头条`);
      let r;
      try {
        r = interpretWechatsyncSync(await d.wechatsync([...timeout, 'sync', it.file, '-p', PLATFORM, '--json']));
      } catch (err2) {
        // 命令可能已经把稿交给了扩展：结果不确定，锁定待人工核对
        r = { status: 'uncertain', code: 'WECHATSYNC_UNCONFIRMED', note: `wechatsync 执行异常：${err2.message}。请到头条号后台核对草稿箱后 resolve` };
      }
      err(`wechatsync 返回：${r.status}（${r.code}）${r.note}`);
      commitResult(e, it, r, { st, P });
      if (r.status !== 'draft') {
        stopBatch(ready, i, e);
        break;
      }
      // 篇间随机等待 intervalSeconds（最后一篇不等）
      if (i < ready.length - 1) await intervalWait(d, interval);
    }
  } finally {
    releaseLock(P.lockFile);
  }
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
  const adapter = args.adapter !== undefined ? resolveAdapterOption(args.adapter) : cfg.adapter;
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
  for (const e of entries) e.adapter = adapter;
  const ready = entries.filter(e => e.code === '');

  // 4. 没有可入箱的稿：直接结束，不起浏览器、不起子进程
  if (ready.length) {
    const ctx = { ready, items, cfg, P, limits, st, err, d };
    try {
      // 5–7. 按方式入箱（见文件头「闸门顺序」）
      if (adapter === 'builtin') await runBuiltin(ctx);
      else if (adapter === 'uia') await runUia(ctx);
      else await runWechatsync(ctx);
    } finally {
      cleanupClipboardFiles(entries);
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
 * @param {object} [deps] 依赖覆盖（adapter / launch / egress / sleep / lint / now / rand / uia / verify / cover / coverUia / wechatsync / platform），默认真实实现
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
