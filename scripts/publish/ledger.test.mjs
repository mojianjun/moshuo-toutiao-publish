// 账本（ledger.cjs）的单元测试。用例搬自 moshuo-distribute 的 test/state.test.js（2026-12-21），平台只有 toutiao。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const S = require('./ledger.cjs');

const TZ = 'Asia/Shanghai';
const at = (h, m = 0) => new Date(`2026-12-18T${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00+08:00`);
const limits = { dailyLimit: 3, maxConsecutiveFailures: 2 };

test('平台只有 toutiao', () => {
  assert.deepEqual(S.PLATFORM_IDS, ['toutiao']);
  assert.ok(S.RISK_SIGNALS.has('NEED_LOGIN') && S.RISK_SIGNALS.has('IP_RISK_7050'));
});

test('同稿已入草稿：重跑跳过，不会重复入草稿；另一篇照常可跑', () => {
  const st = S.createEmptyState();
  S.record(st, 'k1', { title: '甲' }, 'toutiao', { status: 'draft', itemId: 'a1', at: at(9).toISOString() });
  const d = S.decide(st, 'k1', 'toutiao', limits, at(10), TZ);
  assert.equal(d.action, 'skip');
  assert.equal(d.code, 'ALREADY_DRAFT');
  assert.equal(S.decide(st, 'k2', 'toutiao', limits, at(10), TZ).action, 'run');
  assert.equal(S.getArticle(st, 'k1').title, '甲');
});

test('结果不确定即锁定；人工核实前不得执行，resolve 后按核实结果处理', () => {
  const st = S.createEmptyState();
  S.record(st, 'k1', {}, 'toutiao', { status: 'uncertain', note: '保存请求超时' });
  assert.equal(S.decide(st, 'k1', 'toutiao', limits, at(10), TZ).code, 'UNCERTAIN_LOCKED');
  assert.throws(() => S.resolve(st, 'k1', 'toutiao', 'none', false), /--confirmed/);
  assert.throws(() => S.resolve(st, 'k1', 'toutiao', 'published', true), /draft.*none/);
  assert.equal(S.decide(st, 'k1', 'toutiao', limits, at(10), TZ).code, 'UNCERTAIN_LOCKED', '没带 --confirmed 时状态不变');
  S.resolve(st, 'k1', 'toutiao', 'none', true);
  assert.equal(S.decide(st, 'k1', 'toutiao', limits, at(10), TZ).action, 'run');
  S.record(st, 'k2', {}, 'toutiao', { status: 'uncertain' });
  S.resolve(st, 'k2', 'toutiao', 'draft', true);
  assert.equal(S.decide(st, 'k2', 'toutiao', limits, at(10), TZ).code, 'ALREADY_DRAFT');
  assert.equal(S.platformRecord(st, 'k2', 'toutiao').adapterStatus, 'MANUAL_CONFIRMED');
});

test('连续失败 2 次当天停用；中间成功一次则连续计数清零', () => {
  const st = S.createEmptyState();
  S.record(st, 'a', {}, 'toutiao', { status: 'failed', at: at(9).toISOString() });
  assert.equal(S.decide(st, 'b', 'toutiao', limits, at(9, 5), TZ).action, 'run');
  S.record(st, 'b', {}, 'toutiao', { status: 'failed', at: at(9, 5).toISOString() });
  const d = S.decide(st, 'c', 'toutiao', limits, at(9, 10), TZ);
  assert.equal(d.code, 'SKIPPED_FUSE_FAILURES');
  S.record(st, 'd', {}, 'toutiao', { status: 'draft', at: at(10).toISOString() });
  assert.equal(S.decide(st, 'e', 'toutiao', limits, at(10, 5), TZ).action, 'run');
});

test('风控或登录信号出现后，当天不再尝试；次日恢复', () => {
  const st = S.createEmptyState();
  S.record(st, 'a', {}, 'toutiao', { status: 'failed', adapterStatus: 'NEED_LOGIN', at: at(10).toISOString() });
  assert.equal(S.decide(st, 'b', 'toutiao', limits, at(11), TZ).code, 'SKIPPED_FUSE_RISK');
  assert.equal(S.decide(st, 'b', 'toutiao', limits, new Date(at(11).getTime() + 24 * 3600000), TZ).action, 'run', '风控信号只在当天有效');
});

test('每日入草稿上限；跨天清零', () => {
  const st = S.createEmptyState();
  for (const k of ['a', 'b', 'c']) S.record(st, k, {}, 'toutiao', { status: 'draft', at: at(8).toISOString() });
  assert.equal(S.decide(st, 'd', 'toutiao', limits, at(12), TZ).code, 'SKIPPED_DAILY_LIMIT');
  assert.equal(S.decide(st, 'd', 'toutiao', { ...limits, dailyLimit: 4 }, at(12), TZ).action, 'run');
  assert.equal(S.decide(st, 'd', 'toutiao', limits, new Date(at(12).getTime() + 24 * 3600000), TZ).action, 'run');
});

test('dayStats：已入草稿篇数、尝试次数、连续失败、风控信号、最近状态', () => {
  const st = S.createEmptyState();
  S.record(st, 'a', {}, 'toutiao', { status: 'draft', adapterStatus: 'SAVED_VIA_API', at: at(8).toISOString() });
  S.record(st, 'b', {}, 'toutiao', { status: 'failed', adapterStatus: 'SAVE_ERR_1', at: at(9).toISOString() });
  S.record(st, 'c', {}, 'toutiao', { status: 'failed', adapterStatus: 'IP_RISK_7050', at: at(10).toISOString() });
  const d = S.dayStats(st, 'toutiao', at(11), TZ);
  assert.equal(d.drafts, 1);
  assert.equal(d.attempts, 3);
  assert.equal(d.consecutiveFailures, 2);
  assert.equal(d.riskSignal, 'IP_RISK_7050');
  assert.equal(d.lastStatus, 'IP_RISK_7050');
  // 不确定只锁定那一条，不算风控信号；连续失败只被 draft / resolved-none 清零，uncertain 既不计入也不清零
  S.record(st, 'd', {}, 'toutiao', { status: 'uncertain', adapterStatus: 'FOUND_IN_ARTICLE_LIST', at: at(11).toISOString() });
  const d2 = S.dayStats(st, 'toutiao', at(12), TZ);
  assert.equal(d2.riskSignal, 'IP_RISK_7050');
  assert.equal(d2.consecutiveFailures, 2);
  assert.equal(d2.lastStatus, 'FOUND_IN_ARTICLE_LIST');
});

test('record：skipped 不覆盖此前最终状态；attempts 只在真正尝试时加一', () => {
  const st = S.createEmptyState();
  S.record(st, 'k', {}, 'toutiao', { status: 'failed', adapterStatus: 'SAVE_ERR_1', at: at(9).toISOString() });
  S.record(st, 'k', {}, 'toutiao', { status: 'skipped', note: '日限', at: at(9, 5).toISOString() });
  const rec = S.platformRecord(st, 'k', 'toutiao');
  assert.equal(rec.status, 'failed');
  assert.equal(rec.attempts, 1);
  assert.equal(rec.lastSkip.note, '日限');
  S.record(st, 'k', {}, 'toutiao', { status: 'failed', at: at(10).toISOString() });
  assert.equal(S.platformRecord(st, 'k', 'toutiao').attempts, 2);
  assert.equal(st.history.length, 3);
});

test('账本文件：不存在时给空账本；损坏时抛错，不静默覆盖；保存后原子写回', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'toutiao-ledger-'));
  try {
    const f = path.join(dir, 'state.json');
    const st = S.loadState(f);
    assert.deepEqual(Object.keys(st).sort(), ['articles', 'createdAt', 'history', 'schemaVersion', 'updatedAt'], '不存在时给空账本');
    assert.deepEqual(st.articles, {});
    assert.deepEqual(st.history, []);
    S.record(st, 'k1', { title: '甲' }, 'toutiao', { status: 'draft', itemId: 'p1' });
    S.saveState(f, st);
    const back = S.loadState(f);
    assert.equal(S.platformRecord(back, 'k1', 'toutiao').status, 'draft');
    assert.equal(back.history.length, 1);
    const bad = path.join(dir, 'bad.json');
    fs.writeFileSync(bad, 'not json', 'utf8');
    assert.throws(() => S.loadState(bad), /账本文件损坏或不是合法 JSON/);
    assert.equal(fs.readFileSync(bad, 'utf8'), 'not json');
    fs.writeFileSync(path.join(dir, 'arr.json'), '[]', 'utf8');
    assert.throws(() => S.loadState(path.join(dir, 'arr.json')), /非 JSON 对象/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('localDateKey：按 Asia/Shanghai 取日期键', () => {
  assert.equal(S.localDateKey(new Date('2026-12-18T00:30:00+08:00')), '2026-12-18');
  assert.equal(S.localDateKey(new Date('2026-12-17T17:30:00Z')), '2026-12-18', 'UTC 17:30 已是北京时间次日');
});
