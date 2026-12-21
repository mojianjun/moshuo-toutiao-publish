'use strict';

/**
 * Markdown → 头条正文 HTML。口径来源：moshuo-distribute 的 lib/render.js，2026-12-21 复制。
 * 只保留头条用到的两个函数：markdownToHtml（marked 渲染）与 htmlForToutiao（去 H1、链接只留文字）。
 * 图片占位逻辑与 CSDN 渲染没有搬：本轨道稿件不配图，正文里出现 <img> 由适配器（toutiao.cjs）拒存。
 */

const { Marked } = require('marked');

const renderer = new Marked({ gfm: true });

function markdownToHtml(md) {
  const out = renderer.parse(String(md || ''));
  return typeof out === 'string' ? out : '';
}

/**
 * 头条正文 HTML：正文不带 H1（标题单独填进表单）；链接只留文字（wechatsync 头条适配器同款预处理）。
 * 不做图片替换：<img> 原样留给适配器，由适配器按红线拒存。
 */
function htmlForToutiao(bodyMd) {
  let html = markdownToHtml(bodyMd);
  html = html.replace(/<h1[^>]*>[\s\S]*?<\/h1>\s*/g, '');
  html = html.replace(/<a\s[^>]*>([\s\S]*?)<\/a>/g, '$1');
  return html.trim();
}

module.exports = { markdownToHtml, htmlForToutiao };
