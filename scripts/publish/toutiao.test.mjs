// 头条适配器（toutiao.cjs）的单元测试。用例搬自 moshuo-distribute 的 test/adapters.test.js 的头条部分（2026-12-21），
// 去掉图片与封面相关断言；全部用假页面，不启动浏览器、不触网。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const toutiao = require('./toutiao.cjs');

const FIELD_ORDER = [
  'pgc_id', 'source', 'extra', 'content', 'title', 'search_creation_info', 'title_id', 'mp_editor_stat', 'is_refute_rumor',
  'save', 'timer_status', 'timer_time', 'educluecard', 'draft_form_data', 'pgc_feed_covers', 'article_ad_type', 'is_fans_article',
  'govern_forward', 'praise', 'disable_praise', 'tree_plan_article', 'activity_tag', 'trends_writing_tag', 'claim_exclusive',
];

test('保存请求体：字段与顺序同 Wechatsync 头条适配器；save、timer_status、pgc_id 写死为 0，入参改不动', () => {
  const form = toutiao.buildForm({ title: '标题', html: '<p>你好 <b>世界</b></p>', save: '1', timer_status: '1', pgc_id: '999', covers: '[{}]' });
  const pairs = [...form.entries()];
  assert.deepEqual(pairs.map(p => p[0]), FIELD_ORDER);
  const get = k => form.get(k);
  assert.equal(get('save'), '0');
  assert.equal(get('timer_status'), '0');
  assert.equal(get('pgc_id'), '0');
  assert.equal(get('timer_time'), '');
  assert.equal(get('source'), '29');
  assert.equal(get('title'), '标题');
  assert.equal(get('content'), '<p>你好 <b>世界</b></p>');
  assert.equal(get('draft_form_data'), '{"coverType":3}', '本轨道不设封面');
  assert.equal(get('pgc_feed_covers'), '[]');
  assert.equal(get('claim_exclusive'), '0', '不声明独家 / 首发');
  assert.equal(get('is_fans_article'), '0', '不是粉丝可见文章');
  const extra = JSON.parse(get('extra'));
  assert.deepEqual(Object.keys(extra), ['content_source', 'content_word_cnt', 'is_multi_title', 'sub_titles', 'gd_ext']);
  assert.equal(extra.content_source, 100000000402);
  assert.equal(extra.content_word_cnt, 4, '字数口径：去标签、去空白');
  assert.deepEqual(extra.gd_ext, { entrance: '', from_page: 'publisher_mp', enter_from: 'PC', device_platform: 'mp', is_message: 0 });
  assert.match(get('title_id'), /^\d+_\d{6,}$/);
  assert.deepEqual(JSON.parse(get('search_creation_info')), { searchTopOne: 0, abstract: '', clue_id: '' });
  assert.equal(get('mp_editor_stat'), '{}');
  for (const k of ['is_refute_rumor', 'article_ad_type', 'govern_forward', 'praise', 'disable_praise', 'tree_plan_article', 'activity_tag', 'trends_writing_tag']) assert.equal(get(k), '0', k);
  assert.equal(get('educluecard'), '');
  assert.match(form.toString(), /^pgc_id=0&source=29&extra=/);
});

test('正文预处理：去空 figure、压缩多余空行、字数口径、图片包裹、<img> 识别', () => {
  assert.equal(toutiao.preprocessHtml('<figure></figure>\n\n\n\n<p>a</p>'), '\n\n<p>a</p>');
  assert.equal(toutiao.wordCount('<p>你 好</p>&nbsp;<p>世界</p>'), 4);
  const wrapped = toutiao.wrapImages('<p>x</p><img src="https://p3.toutiaoimg.cn/a.png" alt="a">');
  assert.ok(wrapped.includes('<div class="pgc-img"><img src="https://p3.toutiaoimg.cn/a.png" alt="a"><p class="pgc-img-caption"></p></div>'));
  assert.equal(toutiao.hasImage('<p>没有图</p>'), false);
  assert.equal(toutiao.hasImage('<p><IMG src="a.png"></p>'), true, '不区分大小写');
  assert.equal(toutiao.hasImage('<p><image>x</image></p>'), false, '只认 img 标签');
});

test('登录页识别', () => {
  assert.equal(toutiao.isLoginUrl('https://mp.toutiao.com/auth/page/login/?redirect=/x'), true);
  assert.equal(toutiao.isLoginUrl('https://mp.toutiao.com/profile_v4/graphic/publish'), false);
});

// ---------- 假页面：记录调用，按 op 返回预设响应 ----------
function fakePage({ url = toutiao.EDITOR_URL, media, save, list, saveThrows = false } = {}) {
  const calls = [];
  return {
    calls,
    goto: async u => { calls.push(['goto', u]); },
    url: () => url,
    screenshot: async () => {},
    evaluate: async (fn, arg) => {
      calls.push(['api', arg.op]);
      if (arg.op === 'media') return media === undefined ? { data: { user: { id: 'u1', screen_name: '测试号' } } } : media;
      if (arg.op === 'save') {
        if (saveThrows) throw new Error('net::ERR_CONNECTION_RESET');
        return save;
      }
      if (arg.op === 'list') return list;
      throw new Error(`未知操作：${arg.op}`);
    },
  };
}
const noWait = async () => {};
const mediaOk = { data: { user: { id: 'u1', screen_name: '测试号' } } };
const saveOk = { err_no: 0, message: 'success', data: { pgc_id: 7450001 } };
const artifactsDir = path.join(os.tmpdir(), 'toutiao-adapter-test-artifacts');
const BODY = '第一段正文。\n\n## 小节\n\n第二段正文。';

test('checkLogin：已登录返回 ok 与账号名；被跳到登录页或接口无用户时判未登录', async () => {
  const ok = await toutiao.checkLogin(fakePage(), noWait);
  assert.equal(ok.ok, true);
  assert.match(ok.note, /测试号/);
  const redirected = fakePage({ url: 'https://mp.toutiao.com/auth/page/login/?redirect=/x' });
  const r = await toutiao.checkLogin(redirected, noWait);
  assert.equal(r.ok, false);
  assert.equal(r.adapterStatus, 'NEED_LOGIN');
  assert.ok(!redirected.calls.some(c => c[0] === 'api'), '跳到登录页后不再调接口');
  const expired = await toutiao.checkLogin(fakePage({ media: { code: 401, message: '未登录' } }), noWait);
  assert.equal(expired.ok, false);
  assert.match(expired.note, /未登录/);
});

test('saveDraft：正文含 <img> 一律拒存，不打开编辑器、不发任何请求', async () => {
  const page = fakePage();
  const r = await toutiao.saveDraft({ page, meta: { title: 'T' }, bodyMd: '看图：\n\n![示意图](a.png)', artifactsDir, wait: noWait });
  assert.equal(r.status, 'failed');
  assert.equal(r.adapterStatus, 'IMAGE_IN_BODY');
  assert.match(r.note, /<img>/);
  assert.equal(page.calls.length, 0, '零请求');
  const raw = await toutiao.saveDraft({ page, meta: { title: 'T' }, bodyMd: '<p>正文</p><img src="x.png">', artifactsDir, wait: noWait });
  assert.equal(raw.adapterStatus, 'IMAGE_IN_BODY', 'Markdown 里的裸 HTML 图片同样拒存');
});

test('saveDraft：正常路径先查登录再存草稿，再做一次只读的作品列表核对，返回 draft 与草稿链接', async () => {
  const page = fakePage({ save: saveOk, list: { data: [{ pgc_id: 1 }, { pgc_id: 2 }] } });
  const logs = [];
  const r = await toutiao.saveDraft({ page, meta: { title: '标题' }, bodyMd: BODY, artifactsDir, log: m => logs.push(m), wait: noWait });
  assert.equal(r.status, 'draft');
  assert.equal(r.adapterStatus, 'SAVED_VIA_API');
  assert.equal(r.itemId, '7450001');
  assert.equal(r.url, 'https://mp.toutiao.com/profile_v4/graphic/publish?pgc_id=7450001');
  assert.match(r.note, /已存入头条草稿箱/);
  assert.deepEqual(page.calls.map(c => c[0] === 'api' ? `api:${c[1]}` : c[0]), ['goto', 'api:media', 'api:save', 'api:list', 'goto']);
  assert.equal(page.calls[1][1] !== 'save', true, '先 media 后 save');
  assert.equal(logs.length, 1);
  assert.match(logs[0], /标题「标题」/);
  const body = page.calls.find(c => c[0] === 'goto' && c[1].includes('pgc_id=7450001'));
  assert.ok(body, '存完后打开草稿页截图');
});

test('saveDraft：保存请求体由 buildForm 构造，save / timer_status / pgc_id 都是 0，content 里没有 <img>', async () => {
  let sent = '';
  const page = fakePage({ save: saveOk, list: { data: [] } });
  const origEvaluate = page.evaluate;
  page.evaluate = async (fn, arg) => {
    if (arg.op === 'save') sent = arg.payload.body;
    return origEvaluate(fn, arg);
  };
  await toutiao.saveDraft({ page, meta: { title: '标题' }, bodyMd: BODY, artifactsDir, wait: noWait });
  const form = new URLSearchParams(sent);
  assert.equal(form.get('save'), '0');
  assert.equal(form.get('timer_status'), '0');
  assert.equal(form.get('pgc_id'), '0');
  assert.equal(form.get('title'), '标题');
  assert.ok(form.get('content').includes('<h2>小节</h2>'));
  assert.ok(!/<img/i.test(form.get('content')));
  assert.equal(JSON.parse(form.get('extra')).content_word_cnt, toutiao.wordCount(form.get('content')));
});

test('saveDraft：未登录（跳到登录页或接口无用户）判 failed NEED_LOGIN，不发保存请求', async () => {
  const a = await toutiao.saveDraft({ page: fakePage({ url: 'https://mp.toutiao.com/auth/page/login/' }), meta: { title: 'T' }, bodyMd: BODY, artifactsDir, wait: noWait });
  assert.equal(a.status, 'failed');
  assert.equal(a.adapterStatus, 'NEED_LOGIN');
  assert.match(a.note, /push\.mjs login/);
  const page = fakePage({ media: { message: '登录已过期' } });
  const b = await toutiao.saveDraft({ page, meta: { title: 'T' }, bodyMd: BODY, artifactsDir, wait: noWait });
  assert.equal(b.adapterStatus, 'NEED_LOGIN');
  assert.ok(!page.calls.some(c => c[0] === 'api' && c[1] === 'save'));
});

test('saveDraft：接口报错判 failed，7050 单独标成风控信号；请求没拿到响应判 uncertain', async () => {
  const r7050 = await toutiao.saveDraft({ page: fakePage({ save: { err_no: 7050, message: '风险拦截' } }), meta: { title: 'T' }, bodyMd: BODY, artifactsDir, wait: noWait });
  assert.equal(r7050.status, 'failed');
  assert.equal(r7050.adapterStatus, 'IP_RISK_7050');
  assert.match(r7050.note, /7050/);
  const other = await toutiao.saveDraft({ page: fakePage({ save: { err_no: 1, message: '参数错误' } }), meta: { title: 'T' }, bodyMd: BODY, artifactsDir, wait: noWait });
  assert.equal(other.adapterStatus, 'SAVE_ERR_1');
  const noResp = await toutiao.saveDraft({ page: fakePage({ save: saveOk, saveThrows: true }), meta: { title: 'T' }, bodyMd: BODY, artifactsDir, wait: noWait });
  assert.equal(noResp.status, 'uncertain');
  assert.equal(noResp.adapterStatus, 'SAVE_UNCONFIRMED');
  assert.match(noResp.note, /resolve/);
});

test('saveDraft：保存成功但新稿出现在作品列表里，判 uncertain 并提示立即核对，不当成 draft', async () => {
  const page = fakePage({ save: saveOk, list: { data: [{ pgc_id: 7450001, title: '标题' }] } });
  const r = await toutiao.saveDraft({ page, meta: { title: '标题' }, bodyMd: BODY, artifactsDir, wait: noWait });
  assert.equal(r.status, 'uncertain');
  assert.equal(r.adapterStatus, 'FOUND_IN_ARTICLE_LIST');
  assert.equal(r.itemId, '7450001');
  assert.match(r.note, /请立即到头条号后台核对/);
  assert.equal(r.details.listHit, true);
  assert.ok(!page.calls.some(c => c[0] === 'goto' && c[1].includes('pgc_id=')), '结果不确定时不再打开草稿页');
});

test('红线守卫：适配器可执行代码里没有发布接口调用、没有点击发布类按钮，唯一的保存请求固定 save=0，不发 PUT / DELETE', () => {
  const src = fs.readFileSync(path.join(import.meta.dirname, 'toutiao.cjs'), 'utf8');
  const code = src.split('\n').filter(l => !/^\s*(\*|\/\/|\/\*)/.test(l)).join('\n');
  assert.ok(!/预览并发布|确认发布|定时发布/.test(code), '不得出现发布类按钮文案');
  assert.equal((code.match(/article\/publish\?/g) || []).length, 1, '只出现一个保存接口地址');
  assert.ok(!/article\/(delete|update)|\/publish_article|timer_publish/i.test(code), '不出现删除 / 更新 / 定时发布接口');
  assert.ok(/form\.set\('save', '0'\)/.test(code) && !/form\.set\('save',\s*'[^0']/.test(code), 'save 只能是 0');
  assert.ok(/form\.set\('timer_status', '0'\)/.test(code) && !/form\.set\('timer_status',\s*'[^0']/.test(code), 'timer_status 只能是 0');
  assert.ok(/form\.set\('pgc_id', '0'\)/.test(code) && !/form\.set\('pgc_id',\s*'[^0']/.test(code), 'pgc_id 只能是 0（新建，不覆盖已有稿）');
  assert.ok(!/method:\s*['"]PUT['"]|method:\s*['"]DELETE['"]|method:\s*['"]PATCH['"]/.test(code), '不发 PUT / DELETE / PATCH');
  assert.ok(!/document\.cookie|cookies\(\)|storageState/i.test(code), '不读 Cookie');
  for (const f of ['browser.cjs', 'render.cjs', 'egress.cjs', 'ledger.cjs', 'lock.cjs']) {
    const s = fs.readFileSync(path.join(import.meta.dirname, f), 'utf8').split('\n').filter(l => !/^\s*(\*|\/\/|\/\*)/.test(l)).join('\n');
    assert.ok(!/document\.cookie|cookies\(\)|storageState|exportCookies|\.cookie\b/i.test(s), `${f} 不读不导出 Cookie`);
  }
});
