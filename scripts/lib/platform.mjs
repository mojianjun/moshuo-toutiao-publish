/**
 * 头条平台硬约束：标题字数、正文下限、导流禁词与公众号特有元素、本地配图是否齐全。
 * 口径来源：moshuo-distribute 的 constraints.js，2026-12-21 复制。逐行对照原实现；
 * 本轨道只用 toutiao 一条规则，标题区间与正文下限可由轨道目录 config.json 覆盖（opts.rules）。
 * 时政等需要理解内容的红线不在这里判，交给独立子代理盲测。
 */
import fs from 'node:fs';
import path from 'node:path';
import { parseFrontmatter, charLength, narrative } from './text.mjs';

export const PLATFORM_RULES = {
  toutiao: { name: '今日头条', titleMin: 2, titleMax: 30, bodyMin: 300 },
};

/** 出现即不合格：导流硬词、公众号特有元素。 */
export const BANNED = [
  { re: /扫码|二维码|扫一扫/, why: '二维码或扫码引导' },
  { re: /关注\s*[「“"']?\s*(莫说科技|我|我们|公众号|作者|本号)/, why: '诱导关注' },
  { re: /(加|添加|扫)微信|微信号|私聊|私信回复/, why: '导流到微信或私信' },
  { re: /回复\s*[「“"'][^」”"']+[」”"']\s*(领取|获取|下载|查看)/, why: '关键词回复领取资料' },
  { re: /moshuo-qr/i, why: '公众号二维码素材标记' },
  { re: /^:::/m, why: '公众号富排版块标记' },
  { re: /\[\^\d+\]/, why: '公众号脚注标记' },
];

/** 平台指涉词：只提示，交红线盲测与人工复核。 */
export const PLATFORM_WORDS = [/公众号/, /留言/, /在看/, /转发/];

/** 正文里的图片：src 是去掉尖括号的地址，raw 是括号里的原文（含尖括号），替换时用 raw。 */
export function findImages(md) {
  const out = [];
  const re = /!\[([^\]]*)\]\(([^)]+)\)/g;
  let m;
  while ((m = re.exec(md)) !== null) out.push({ alt: m[1], raw: m[2].trim(), src: m[2].trim().replace(/^<|>$/g, '') });
  return out;
}

/**
 * @param {string} platform
 * @param {string} variantMd
 * @param {{ baseDir?: string, rules?: { titleMin?: number, titleMax?: number, bodyMin?: number } }} [opts]
 *   baseDir 用于解析相对路径配图；rules 覆盖平台默认的标题区间与正文下限
 */
export function checkVariant(platform, variantMd, opts = {}) {
  const base = PLATFORM_RULES[platform];
  if (!base) throw new Error(`未知平台：${platform}`);
  const rule = { ...base };
  for (const k of ['titleMin', 'titleMax', 'bodyMin']) if (Number.isInteger(opts.rules && opts.rules[k])) rule[k] = opts.rules[k];
  const { meta, body, hasFront } = parseFrontmatter(variantMd);
  const errors = [];
  const warnings = [];
  const title = meta.title.trim();
  const titleLen = charLength(title);
  const bodyChars = narrative(body).length;
  if (!hasFront) errors.push('缺少 frontmatter');
  if (!title) errors.push('frontmatter 缺少 title');
  else if (titleLen < rule.titleMin || titleLen > rule.titleMax) {
    errors.push(`标题 ${titleLen} 字，${rule.name}要求 ${rule.titleMin}~${rule.titleMax} 字`);
  }
  if (/[\r\n]/.test(meta.title)) errors.push('标题不能换行');
  if (bodyChars < rule.bodyMin) errors.push(`叙述性正文仅 ${bodyChars} 字，不足 ${rule.bodyMin} 字`);
  for (const { re, why } of BANNED) {
    const hit = re.exec(body);
    if (hit) errors.push(`出现${why}：「${hit[0]}」`);
  }
  for (const re of PLATFORM_WORDS) {
    const hit = re.exec(body);
    if (hit) warnings.push(`出现平台指涉词「${hit[0]}」，确认不是在引导读者去别的平台`);
  }
  const images = findImages(body).map(img => {
    if (/^https?:\/\//i.test(img.src) || img.src.startsWith('data:')) return { ...img, local: false, exists: true };
    const abs = path.resolve(opts.baseDir || process.cwd(), img.src);
    return { ...img, local: true, abs, exists: fs.existsSync(abs) };
  });
  for (const img of images.filter(i => i.local && !i.exists)) {
    errors.push(`本地配图不存在：${img.src}`);
  }
  return { ok: errors.length === 0, errors, warnings, meta: { title, titleLen, bodyChars, digest: meta.digest, tags: meta.tags }, images };
}
