'use strict';

/**
 * 账本：按「稿件内容键 + 平台」记录入草稿结果，用于幂等、每日上限、熔断与锁定。
 * 口径来源：moshuo-distribute 的 lib/state.js，2026-12-21 复制，逐行对照原实现；
 * 它依赖的 readJson / writeJsonAtomic / nowIso / localDateKey 来自同技能的 lib/util.js，原样搬在文件开头。
 * 平台只有 toutiao（PLATFORM_IDS）。
 *
 * - 已入草稿（draft）的稿重跑时跳过，不会在草稿箱里存出第二份；
 * - 结果不确定（uncertain）的稿锁定，只有人工核实后用 resolve 改写才解除；
 * - 当日入草稿数达到上限即跳过；连续失败达到上限、或出现风控信号，当天不再尝试。
 * 本模块不提供强制重发开关。
 */

const fs = require('fs');
const path = require('path');

// ---------- 口径来源：moshuo-distribute 的 lib/util.js ----------
const DEFAULT_TZ = 'Asia/Shanghai';
const nowIso = () => new Date().toISOString();

/** 指定时区的本地日期键 `YYYY-MM-DD`（默认 Asia/Shanghai）。 */
function localDateKey(d = new Date(), timeZone = DEFAULT_TZ) {
  const date = d instanceof Date ? d : new Date(d);
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    }).formatToParts(date);
    const get = t => (parts.find(p => p.type === t) || {}).value;
    return `${get('year')}-${get('month')}-${get('day')}`;
  } catch {
    return date.toISOString().slice(0, 10);
  }
}

function readJson(file, fallback) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return fallback;
    throw err;
  }
  if (!raw.trim()) return fallback;
  return JSON.parse(raw);
}

/** 原子写 JSON（临时文件 + 重命名）。 */
function writeJsonAtomic(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, file);
}
// ---------- util.js 到此 ----------

const PLATFORM_IDS = ['toutiao'];
/** 平台风控或登录信号：出现任一，当天该平台不再尝试。 */
const RISK_SIGNALS = new Set(['NEED_LOGIN', 'NEED_SMS_VERIFY', 'RATE_LIMITED', 'VERIFY_REQUIRED', 'REALTIME_VERIFY_TIMEOUT', 'IP_RISK_7050']);

function createEmptyState() {
  return { schemaVersion: 1, createdAt: nowIso(), updatedAt: nowIso(), articles: {}, history: [] };
}

/** 账本文件损坏时直接抛错（中文说明），不静默覆盖（覆盖会让已入草稿的稿被重复执行）。 */
function loadState(file) {
  let st;
  try {
    st = readJson(file, null);
  } catch (err) {
    if (err.code === 'ENOENT') return createEmptyState();
    throw new Error(`账本文件损坏或不是合法 JSON（${file}）：${err.message}。为避免重复入草稿不会覆盖它，请人工检查后再跑`);
  }
  if (st === null) return createEmptyState();
  if (typeof st !== 'object' || Array.isArray(st)) throw new Error(`账本格式异常（非 JSON 对象）：${file}`);
  st.schemaVersion = st.schemaVersion || 1;
  st.articles = st.articles && typeof st.articles === 'object' ? st.articles : {};
  st.history = Array.isArray(st.history) ? st.history : [];
  return st;
}

function saveState(file, st) {
  if (st.history.length > 2000) st.history = st.history.slice(-2000);
  writeJsonAtomic(file, st);
}

function getArticle(st, key) {
  return (st.articles && st.articles[key]) || null;
}

function ensureArticle(st, key, info) {
  if (!st.articles[key]) {
    st.articles[key] = { key, title: '', sourcePath: '', sha: '', firstSeenAt: nowIso(), platforms: {}, ...(info || {}) };
  }
  return st.articles[key];
}

function platformRecord(st, key, pid) {
  const a = getArticle(st, key);
  return a && a.platforms ? a.platforms[pid] || null : null;
}

/**
 * 登记一次结果。
 * @param {{ status: 'draft'|'failed'|'uncertain'|'skipped', adapterStatus?: string, itemId?: string, url?: string, note?: string, at?: string }} r
 */
function record(st, key, info, pid, r) {
  const a = ensureArticle(st, key, info);
  const at = r.at || nowIso();
  const prev = a.platforms[pid] || { attempts: 0 };
  const entry = {
    status: r.status,
    adapterStatus: r.adapterStatus || '',
    itemId: r.itemId || (r.status === 'draft' ? prev.itemId || '' : ''),
    url: r.url || '',
    note: r.note || '',
    attempts: prev.attempts + (r.status === 'skipped' ? 0 : 1),
    at,
  };
  // skipped 不覆盖此前的最终状态，只保留最新一条说明
  a.platforms[pid] = r.status === 'skipped' && prev.status ? { ...prev, lastSkip: entry } : entry;
  st.history.push({ at, key, platform: pid, result: r.status, adapterStatus: r.adapterStatus || '', message: r.note || '' });
  return a.platforms[pid];
}

/** 人工核实后改写平台状态：confirmed 为 true 才生效。status 取 'draft'（确认已在草稿箱）或 'none'（确认未存入，可重跑）。 */
function resolve(st, key, pid, status, confirmed) {
  if (!confirmed) throw new Error('resolve 需要 --confirmed：先到平台后台核实草稿箱后再执行');
  if (!['draft', 'none'].includes(status)) throw new Error("status 只能是 'draft' 或 'none'");
  const a = ensureArticle(st, key);
  if (status === 'none') delete a.platforms[pid];
  else a.platforms[pid] = { ...(a.platforms[pid] || {}), status: 'draft', adapterStatus: 'MANUAL_CONFIRMED', at: nowIso() };
  st.history.push({ at: nowIso(), key, platform: pid, result: status === 'draft' ? 'draft' : 'resolved-none', adapterStatus: 'MANUAL_CONFIRMED', message: '人工核实' });
}

/** 某平台「今天」的账本统计。 */
function dayStats(st, pid, now = new Date(), tz = DEFAULT_TZ) {
  const day = localDateKey(now, tz);
  const out = { drafts: 0, attempts: 0, consecutiveFailures: 0, riskSignal: '', lastStatus: '' };
  const today = st.history.filter(h => h.platform === pid && h.at && localDateKey(new Date(h.at), tz) === day);
  for (const h of today) {
    if (h.result === 'draft' || h.result === 'resolved-none') out.drafts += h.result === 'draft' ? 1 : 0;
    if (h.result !== 'skipped' && h.result !== 'resolved-none') out.attempts += 1;
    // 结果不确定只锁定那一条记录（由 resolve 解除）；当天熔断只看真正的风控 / 登录信号
    if (RISK_SIGNALS.has(h.adapterStatus)) out.riskSignal = out.riskSignal || h.adapterStatus;
    out.lastStatus = h.adapterStatus || h.result;
  }
  for (let i = today.length - 1; i >= 0; i -= 1) {
    const r = today[i].result;
    if (r === 'failed') out.consecutiveFailures += 1;
    else if (r === 'draft' || r === 'resolved-none') break;
  }
  return out;
}

/**
 * 判定某平台本次是否执行。
 * @returns {{ action: 'run'|'skip'|'blocked', code: string, reason: string }}
 */
function decide(st, key, pid, limits = {}, now = new Date(), tz = DEFAULT_TZ) {
  const rec = platformRecord(st, key, pid);
  if (rec && rec.status === 'uncertain') {
    return { action: 'blocked', code: 'UNCERTAIN_LOCKED', reason: `上次结果不确定（${rec.at}）：先到平台后台核实，再用 resolve --confirmed 改写状态` };
  }
  if (rec && rec.status === 'draft') {
    return { action: 'skip', code: 'ALREADY_DRAFT', reason: `已于 ${rec.at} 存入草稿箱${rec.itemId ? `（${rec.itemId}）` : ''}` };
  }
  const d = dayStats(st, pid, now, tz);
  if (d.riskSignal) {
    return { action: 'skip', code: 'SKIPPED_FUSE_RISK', reason: `今天该平台出现风控或登录信号（${d.riskSignal}），当天不再尝试` };
  }
  const maxFail = Number(limits.maxConsecutiveFailures || 2);
  if (d.consecutiveFailures >= maxFail) {
    return { action: 'skip', code: 'SKIPPED_FUSE_FAILURES', reason: `今天该平台已连续失败 ${d.consecutiveFailures} 次（上限 ${maxFail}），当天停用` };
  }
  const dailyLimit = Number(limits.dailyLimit || 3);
  if (d.drafts >= dailyLimit) {
    return { action: 'skip', code: 'SKIPPED_DAILY_LIMIT', reason: `今天该平台已入草稿 ${d.drafts} 篇（上限 ${dailyLimit}）` };
  }
  return { action: 'run', code: rec ? 'RETRY' : 'NO_RECORD', reason: rec ? `上次结果为 ${rec.status}，重试` : '' };
}

module.exports = { PLATFORM_IDS, RISK_SIGNALS, DEFAULT_TZ, localDateKey, createEmptyState, loadState, saveState, getArticle, ensureArticle, platformRecord, record, resolve, dayStats, decide };
