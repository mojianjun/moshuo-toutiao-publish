'use strict';

/**
 * 今日头条（头条号）图文 → 草稿箱（接口路线，与 Wechatsync 头条适配器同款请求）。
 * 口径来源：moshuo-distribute 的 lib/platforms/toutiao.js，2026-12-21 复制；
 * 请求字段、顺序与取值逐项对照原实现（不增不减），只裁掉了图片上传与封面相关的代码。
 *
 * 在头条号编辑器页面的页面上下文里，用页面自己的登录态发出与网页端相同的请求：
 *   1. GET  mp/agw/media/get_media_info                         登录检查
 *   2. POST mp/agw/article/publish?source=mp&type=article&aid=1231   save=0，存入草稿箱
 *   3. GET  mp/agw/article/list/?page=0&limit=20               保存后只读核对一次作品列表
 *
 * 红线（写死在代码里，模块不提供任何改写入口）：
 * - 只存草稿：保存请求里的 save、timer_status、pgc_id 写死为 0（新建、不发布、不定时）；
 *   不点击页面上的发布或定时发布按钮，不调用发布接口。发布只由人工在头条号后台完成；
 * - 保存成功后只读核对一次作品列表：新稿若出现在作品列表里，判为「结果不确定」（uncertain），提示立即到后台核对，
 *   防止接口语义变化导致直接发出；
 * - 本轨道稿件不配图、不设封面：正文里出现 <img> 一律拒存（本轨道机检本来就禁止配图），不发出任何请求；
 * - 不读取、不导出、不打印 Cookie：请求在头条号页面上下文里发出，同源带登录态。
 */

const { safeScreenshot, sleep } = require('./browser.cjs');
const { htmlForToutiao } = require('./render.cjs');

const EDITOR_URL = 'https://mp.toutiao.com/profile_v4/graphic/publish';
const SAVE_URL = 'https://mp.toutiao.com/mp/agw/article/publish?source=mp&type=article&aid=1231';
const LIST_URL = 'https://mp.toutiao.com/mp/agw/article/list/?page=0&limit=20';

const isLoginUrl = url => /mp\.toutiao\.com\/auth\/|\/auth\/page\/login/.test(url);

/** 与 Wechatsync 头条适配器相同的正文预处理（图片替换之前）。 */
function preprocessHtml(html) {
  return String(html || '')
    .replace(/<figure[^>]*>\s*<\/figure>/gi, '')
    .replace(/\n{3,}/g, '\n\n');
}

/** 字数口径与 Wechatsync 一致（去标签、去空白后的字符数）。 */
function wordCount(html) {
  return String(html || '').replace(/<[^>]+>/g, '').replace(/&nbsp;/gi, ' ').replace(/&[a-z]+;/gi, '').replace(/\s+/g, '').length;
}

/** 图片包裹成头条编辑器的结构。 */
function wrapImages(html) {
  return String(html || '').replace(/<img\s+([^>]+)>/gi, '<div class="pgc-img"><img $1><p class="pgc-img-caption"></p></div>');
}

/** 正文（已渲染的 HTML）里是否出现 <img>：本轨道不配图，出现即拒存。 */
const hasImage = html => /<img\b/i.test(String(html || ''));

/**
 * 构造保存请求体：字段与顺序逐项对照 Wechatsync 头条适配器（moshuo-distribute 的 toutiao.js 原样）。
 * save / timer_status / pgc_id 在函数内写死为 0，入参里没有它们，传了也改不动。
 * 封面：本轨道不设封面，draft_form_data 固定 coverType=3、pgc_feed_covers 固定 "[]"（与原实现无封面时的取值一致）。
 */
function buildForm({ title, html }) {
  const extra = JSON.stringify({
    content_source: 100000000402,
    content_word_cnt: wordCount(html),
    is_multi_title: 0,
    sub_titles: [],
    gd_ext: { entrance: '', from_page: 'publisher_mp', enter_from: 'PC', device_platform: 'mp', is_message: 0 },
  });
  const form = new URLSearchParams();
  form.set('pgc_id', '0');
  form.set('source', '29');
  form.set('extra', extra);
  form.set('content', html);
  form.set('title', title);
  form.set('search_creation_info', JSON.stringify({ searchTopOne: 0, abstract: '', clue_id: '' }));
  form.set('title_id', `${Date.now()}_${Math.random().toString().slice(2, 18)}`);
  form.set('mp_editor_stat', '{}');
  form.set('is_refute_rumor', '0');
  form.set('save', '0');
  form.set('timer_status', '0');
  form.set('timer_time', '');
  form.set('educluecard', '');
  form.set('draft_form_data', JSON.stringify({ coverType: 3 }));
  form.set('pgc_feed_covers', '[]');
  form.set('article_ad_type', '0');
  form.set('is_fans_article', '0');
  form.set('govern_forward', '0');
  form.set('praise', '0');
  form.set('disable_praise', '0');
  form.set('tree_plan_article', '0');
  form.set('activity_tag', '0');
  form.set('trends_writing_tag', '0');
  form.set('claim_exclusive', '0');
  return form;
}

/**
 * 在头条号页面上下文里执行一次请求（同源 Cookie、页面自身的来源头）。
 * 只有三个操作：media（登录信息，只读）、save（存草稿，唯一的写请求）、list（作品列表，只读）。
 * Cookie 由浏览器随同源请求自动带上，这里不读、不传、不返回。
 */
function pageApi(page, op, payload = {}) {
  return page.evaluate(async ({ op, payload, SAVE_URL, LIST_URL }) => {
    const readJson = async res => {
      const text = await res.text();
      try {
        return JSON.parse(text);
      } catch {
        return { code: -1, message: `响应不是 JSON（HTTP ${res.status}）：${text.slice(0, 160)}` };
      }
    };
    if (op === 'media') return readJson(await fetch('https://mp.toutiao.com/mp/agw/media/get_media_info', { credentials: 'include' }));
    if (op === 'save') {
      return readJson(await fetch(SAVE_URL, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: payload.body,
      }));
    }
    if (op === 'list') return readJson(await fetch(LIST_URL, { credentials: 'include' }));
    throw new Error(`未知操作：${op}`);
  }, { op, payload, SAVE_URL, LIST_URL });
}

async function openEditor(page, wait = sleep) {
  await page.goto(EDITOR_URL, { waitUntil: 'domcontentloaded', timeout: 45000 });
  await wait(2500);
}

/** 登录态检查（只读）：打开编辑器页，调用登录信息接口。wait 只在测试里注入。 */
async function checkLogin(page, wait = sleep) {
  await openEditor(page, wait);
  if (isLoginUrl(page.url())) return { ok: false, adapterStatus: 'NEED_LOGIN', note: `被跳到登录页：${page.url()}` };
  const info = await pageApi(page, 'media').catch(err => ({ code: -1, message: err.message }));
  const user = info && info.data && info.data.user;
  const ok = Boolean(user && user.id);
  return { ok, adapterStatus: ok ? '' : 'NEED_LOGIN', note: ok ? `已登录头条号：${user.screen_name || user.id}` : `未登录或登录态失效（${info && (info.message || info.code)}）` };
}

/**
 * 存入草稿箱。meta.title 为标题，bodyMd 为去掉 frontmatter 的正文 Markdown，artifactsDir 存截图。
 * 返回 { status: 'draft'|'failed'|'uncertain', adapterStatus, itemId（pgc_id）, url, note, screenshot, details }。
 * wait 只在测试里注入（默认 sleep）。
 */
async function saveDraft({ page, meta, bodyMd, artifactsDir, log = () => {}, wait = sleep }) {
  const shot = `${artifactsDir}/toutiao-${new Date().toISOString().replace(/[:.]/g, '-')}.png`;
  const base = { itemId: '', url: '', screenshot: '', details: {} };

  // 正文：本轨道不配图，渲染后出现 <img> 一律拒存——在任何请求发出之前
  const html = preprocessHtml(htmlForToutiao(bodyMd));
  if (hasImage(html)) {
    return { ...base, status: 'failed', adapterStatus: 'IMAGE_IN_BODY', note: '正文含 <img> 标签，本轨道不配图，已拒存（未发出任何请求）：先用 node scripts/lint.mjs 机检并去掉配图' };
  }

  await openEditor(page, wait);
  if (isLoginUrl(page.url())) return { ...base, status: 'failed', adapterStatus: 'NEED_LOGIN', note: `头条号未登录（${page.url()}），先执行 node scripts/push.mjs login` };
  const media = await pageApi(page, 'media').catch(err => ({ message: err.message }));
  if (!(media && media.data && media.data.user && media.data.user.id)) {
    return { ...base, status: 'failed', adapterStatus: 'NEED_LOGIN', note: `头条号登录态失效（${media && (media.message || media.code) || '无返回'}），先执行 node scripts/push.mjs login` };
  }

  const content = wrapImages(html);
  const title = meta.title;
  log(`保存草稿：标题「${title}」 ${wordCount(content)} 字，无封面（封面在头条后台选）`);
  let res;
  try {
    res = await pageApi(page, 'save', { body: buildForm({ title, html: content }).toString() });
  } catch (err) {
    // 请求已发出但没拿到响应：草稿可能已生成，结果不确定
    return { ...base, status: 'uncertain', adapterStatus: 'SAVE_UNCONFIRMED', note: `保存草稿请求没有得到响应（${err.message}），请到头条号后台草稿箱人工核对后 resolve`, screenshot: await safeScreenshot(page, shot), details: {} };
  }
  if (!(res && res.err_no === 0 && res.data && res.data.pgc_id)) {
    const errNo = res && res.err_no;
    const status = String(errNo) === '7050' ? 'IP_RISK_7050' : `SAVE_ERR_${errNo === undefined ? 'null' : errNo}`;
    return { ...base, status: 'failed', adapterStatus: status, note: `头条保存草稿返回错误 ${errNo}：${(res && res.message) || '无错误信息'}${String(errNo) === '7050' ? '（7050：头条按出口 IP 拦截写操作）' : ''}`, screenshot: await safeScreenshot(page, shot), details: { response: res } };
  }

  const pgcId = String(res.data.pgc_id);
  const details = { pgcId, userId: String(media.data.user.id) };
  // 只读核对：新稿若出现在作品列表里，说明可能已被直接发出
  const list = await pageApi(page, 'list').catch(() => null);
  if (list && JSON.stringify(list).includes(pgcId)) {
    return { ...base, status: 'uncertain', adapterStatus: 'FOUND_IN_ARTICLE_LIST', itemId: pgcId, url: `https://mp.toutiao.com/profile_v4/graphic/publish?pgc_id=${pgcId}`, note: `保存接口返回成功（pgc_id=${pgcId}），但新稿出现在头条作品列表里，可能已被直接发出；请立即到头条号后台核对，确认后 resolve`, screenshot: await safeScreenshot(page, shot), details: { ...details, listHit: true } };
  }
  const draftUrl = `https://mp.toutiao.com/profile_v4/graphic/publish?pgc_id=${pgcId}`;
  await page.goto(draftUrl, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
  await wait(2500);
  return {
    ...base,
    status: 'draft',
    adapterStatus: 'SAVED_VIA_API',
    itemId: pgcId,
    url: draftUrl,
    note: `已存入头条草稿箱（pgc_id=${pgcId}），作品列表中未出现该稿；草稿无封面，发布前在后台选一张`,
    screenshot: await safeScreenshot(page, shot),
    details,
  };
}

module.exports = {
  id: 'toutiao',
  name: '今日头条',
  EDITOR_URL,
  SAVE_URL,
  LIST_URL,
  preprocessHtml,
  wordCount,
  wrapImages,
  hasImage,
  buildForm,
  isLoginUrl,
  checkLogin,
  saveDraft,
};
