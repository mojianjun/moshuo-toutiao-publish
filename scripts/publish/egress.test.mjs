// 出口 IP 自检的单元测试（node:test + node:assert）。
// 用例搬自 moshuo-distribute 的 test/gates.test.js（2026-12-21），去掉发布时刻表部分；全部用假页面与假 fetch，不触网。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const G = require('./egress.cjs');

const cfg = { requireCountry: 'CN' };

test('出口判定：境内家宽通过；境外、机房、代理、归属未知均不通过', () => {
  assert.equal(G.judgeGeo({ status: 'success', countryCode: 'CN', country: '中国', regionName: '重庆', city: '重庆', isp: '电信', hosting: false, proxy: false }, cfg).ok, true);
  assert.match(G.judgeGeo({ countryCode: 'US', country: '美国', hosting: true }, cfg).reason, /美国/);
  assert.match(G.judgeGeo({ countryCode: 'CN', country: '中国', isp: '某云', hosting: true }, cfg).reason, /机房/);
  assert.match(G.judgeGeo({ countryCode: 'CN', country: '中国', proxy: true }, cfg).reason, /代理/);
  assert.equal(G.judgeGeo(null, cfg).ok, false);
  assert.equal(G.judgeGeo({ status: 'fail', message: 'private range' }, cfg).ok, false);
});

test('归属查询失败时判定为不通过（无法确认即零写入）', async () => {
  const page = { goto: async () => {}, evaluate: async () => '当前 IP：113.248.246.23 来自于：中国 重庆 重庆 电信' };
  const boom = async () => { throw new Error('timeout'); };
  const r = await G.checkEgress(page, { probeUrls: ['https://x'], geoUrl: 'http://g/{ip}', requireCountry: 'CN' }, { fetchImpl: boom });
  assert.equal(r.ok, false);
  assert.equal(r.ip, '113.248.246.23');
  assert.match(r.reason, /无法确认/);
  const okFetch = async () => ({ ok: true, json: async () => ({ status: 'success', countryCode: 'CN', country: '中国', regionName: '重庆', city: '重庆', isp: '电信', hosting: false, proxy: false }) });
  const p = await G.checkEgress(page, { probeUrls: ['https://x'], geoUrl: 'http://g/{ip}', requireCountry: 'CN' }, { fetchImpl: okFetch });
  assert.equal(p.ok, true);
  assert.match(p.reason, /113\.248\.246\.23/);
});

test('回显站点都解析不出 IP 时不通过', async () => {
  const page = { goto: async () => { throw new Error('net'); }, evaluate: async () => '' };
  const r = await G.checkEgress(page, { probeUrls: ['https://a', 'https://b'], geoUrl: 'http://g/{ip}', requireCountry: 'CN' }, { fetchImpl: async () => ({ ok: true }) });
  assert.equal(r.ok, false);
  assert.equal(r.ip, '');
});

test('IP 解析不把版本号或长数字串当成地址', () => {
  assert.equal(G.parseIp('当前 IP：1.2.3.4 来自于：中国'), '1.2.3.4');
  assert.equal(G.parseIp('v1.2.3.400 256.1.1.1'), '');
  assert.equal(G.parseIp('113.248.246.23'), '113.248.246.23');
});

test('归属查询把 IP 填进 geoUrl，并且不经代理（只用注入的 fetch）', async () => {
  const seen = [];
  const fetchImpl = async (url, init) => { seen.push({ url, hasSignal: Boolean(init && init.signal) }); return { ok: true, json: async () => ({ status: 'success' }) }; };
  const geo = await G.lookupGeo('1.2.3.4', { geoUrl: 'http://g/json/{ip}?fields=status' }, { fetchImpl });
  assert.deepEqual(geo, { status: 'success' });
  assert.equal(seen[0].url, 'http://g/json/1.2.3.4?fields=status');
  assert.equal(seen[0].hasSignal, true, '带超时信号');
  await assert.rejects(G.lookupGeo('1.2.3.4', { geoUrl: 'http://g/{ip}' }, { fetchImpl: async () => ({ ok: false, status: 503 }) }), /HTTP 503/);
});
