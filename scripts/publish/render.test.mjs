// 头条正文渲染（render.cjs）的单元测试。用例搬自 moshuo-distribute 的 test/adapters.test.js 的头条部分（2026-12-21），
// 图片断言反过来：本轨道不配图，<img> 原样保留，交给适配器拒存。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { markdownToHtml, htmlForToutiao } = require('./render.cjs');

test('头条正文 HTML：去 H1、其余标题与代码块保留、链接只留文字', () => {
  const html = htmlForToutiao('# 大标题\n\n## 小节\n\n看[官网](https://x.y/z)的说明。\n\n```bash\npip install a\n```\n');
  assert.ok(!html.includes('<h1') && html.includes('<h2>小节</h2>'));
  assert.ok(html.includes('看官网的说明。') && !html.includes('href='));
  assert.ok(html.includes('<pre') && html.includes('pip install a'));
  assert.equal(html, html.trim());
});

test('头条正文 HTML：<img> 不换成占位段落，原样保留（由适配器拒存）', () => {
  const html = htmlForToutiao('![截图](E:/shots/shot.png)\n');
  assert.ok(html.includes('<img src="E:/shots/shot.png"'), html);
  assert.ok(!html.includes('此处插入配图'));
});

test('markdownToHtml：空输入给空串；段落、列表、表格照常渲染', () => {
  assert.equal(markdownToHtml(''), '');
  assert.equal(markdownToHtml(null), '');
  const html = markdownToHtml('第一段。\n\n- 甲\n- 乙\n\n| a | b |\n|---|---|\n| 1 | 2 |\n');
  assert.ok(html.includes('<p>第一段。</p>') && html.includes('<li>甲</li>') && html.includes('<table>'));
});
