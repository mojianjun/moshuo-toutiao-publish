'use strict';

/**
 * 出口 IP 自检：本机平台写入前的第一道闸门。
 * 口径来源：moshuo-distribute 的 lib/gates.js，2026-12-21 复制，逐行对照原实现。
 *
 * 取 IP 用的是「与发文同一个浏览器、同样强制直连」的路径，所以测到的就是平台请求的真实出口；
 * 归属查询拿到的是境外或机房 / 代理出口，或者查询失败无法确认，一律不通过（零写入）。
 */

const judgeGeo = (geo, cfg) => {
  const want = (cfg.requireCountry || 'CN').toUpperCase();
  if (!geo || typeof geo !== 'object') return { ok: false, reason: '归属信息为空' };
  if (geo.status && geo.status !== 'success') return { ok: false, reason: `归属查询失败：${geo.message || geo.status}` };
  if (String(geo.countryCode || '').toUpperCase() !== want) return { ok: false, reason: `出口在 ${geo.country || geo.countryCode || '未知地区'}（${geo.regionName || ''} ${geo.city || ''}），不是 ${want}` };
  if (geo.hosting) return { ok: false, reason: `出口 ${geo.isp || ''} 属于机房 / 托管地址` };
  if (geo.proxy) return { ok: false, reason: `出口被识别为代理（${geo.isp || ''}）` };
  return { ok: true, reason: `${geo.country} ${geo.regionName || ''} ${geo.city || ''} ${geo.isp || ''}` };
};

function parseIp(text) {
  const m = /(?<![\d.])(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)(?![\d.])/.exec(String(text || ''));
  return m ? m[0] : '';
}

/** 在页面内依次访问回显站点，取第一个能解析出的 IPv4。 */
async function egressIpInPage(page, cfg, timeoutMs = 12000) {
  for (const url of cfg.probeUrls) {
    try {
      await page.goto(url, { timeout: timeoutMs, waitUntil: 'domcontentloaded' });
      const text = await page.evaluate(() => document.body ? document.body.innerText : '');
      const ip = parseIp(text);
      if (ip) return { ip, source: url };
    } catch {
      // 换下一个回显站点
    }
  }
  return { ip: '', source: '' };
}

/** 归属查询（直连，不经任何代理）。fetchImpl 可注入以便测试。 */
async function lookupGeo(ip, cfg, { timeoutMs = 8000, fetchImpl } = {}) {
  const f = fetchImpl || fetch;
  const url = cfg.geoUrl.replace('{ip}', encodeURIComponent(ip));
  const res = await f(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

async function checkEgress(page, cfg, { fetchImpl, log } = {}) {
  const { ip, source } = await egressIpInPage(page, cfg);
  if (!ip) return { ok: false, ip: '', geo: null, reason: `未能取得出口 IP（回显站点均不可达：${cfg.probeUrls.join('、')}）` };
  let geo = null;
  let error = '';
  try {
    geo = await lookupGeo(ip, cfg, { fetchImpl });
  } catch (err) {
    error = err.message;
  }
  const judged = judgeGeo(geo, cfg);
  const out = { ok: judged.ok, ip, geo, source, reason: judged.ok ? `出口 ${ip}：${judged.reason}` : judged.reason, checkedAt: new Date().toISOString() };
  if (error) {
    out.ok = false;
    out.reason = `出口 ${ip} 归属查询失败（${error}），无法确认出口性质`;
  }
  if (log) log(out.ok ? `出口自检通过：${out.reason}` : `出口自检不通过：${out.reason}`);
  return out;
}

module.exports = { judgeGeo, parseIp, egressIpInPage, lookupGeo, checkEgress };
