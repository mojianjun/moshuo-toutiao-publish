/**
 * 文本口径库：叙述性正文字符数、正文 8-gram 重合率、最长公共连续片段。
 * 口径来源：moshuo-distribute 的 similarity.js（frontmatter 解析来自同技能的 util.js），2026-12-21 复制。
 * 逐行对照原实现，只保留机检用到的函数；要改口径先改原实现，再同步到这里。
 */

/** 去掉开头的 frontmatter（与原实现 stripFrontmatter 同定义）。 */
export function stripFrontmatter(text) {
  return text.replace(/^---\n[\s\S]*?\n---\n*/, '');
}

/**
 * 解析简易 frontmatter（每行 `key: value`）。只取 title / digest / tags / ai_note / cover。
 * @returns {{ meta: { title: string, digest: string, tags: string[], ai_note: boolean, cover: string }, body: string, hasFront: boolean }}
 */
export function parseFrontmatter(text) {
  const meta = { title: '', digest: '', tags: [], ai_note: true, cover: '' };
  const m = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(text);
  if (!m) return { meta, body: text, hasFront: false };
  for (const line of m[1].split('\n')) {
    const kv = /^([A-Za-z_]+)\s*:\s*(.*)$/.exec(line.trim());
    if (!kv) continue;
    const [, key, raw] = kv;
    let val = raw.trim();
    if (/^\[.*\]$/.test(val)) {
      try { val = JSON.parse(val.replace(/'/g, '"')).join(','); } catch { val = val.slice(1, -1); }
    }
    if (key === 'title') meta.title = val;
    else if (key === 'digest') meta.digest = val;
    else if (key === 'tags') meta.tags = val ? val.split(/[,，]/).map(s => s.trim()).filter(Boolean) : [];
    else if (key === 'ai_note') meta.ai_note = !/^(false|no|off|0)$/i.test(val);
    else if (key === 'cover') meta.cover = val;
  }
  return { meta, body: m[2], hasFront: true };
}

/** 按码位计的字符数（与 Python len() 一致）。 */
export const charLength = s => Array.from(String(s || '')).length;

/** 变体参与比较的文本：frontmatter 里的标题并入正文。 */
export function comparableText(md) {
  const { meta, body } = parseFrontmatter(md);
  return (meta.title ? `${meta.title}\n\n` : '') + body;
}

/**
 * 叙述性正文：只保留字母与数字。
 * 剔除代码块、表格、行内代码与命令行、链接、图片、标题、脚注、HTML 标签与网址，只留字母与数字。
 */
export function narrative(md) {
  let t = stripFrontmatter(md);
  t = t.replace(/^```[^\n]*\n[\s\S]*?^```\s*$/gm, '');
  t = t.replace(/^~~~[^\n]*\n[\s\S]*?^~~~\s*$/gm, '');
  t = t.replace(/`[^`\n]*`/g, '');
  t = t.replace(/!\[[^\]]*\]\([^)]*\)/g, '');
  t = t.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1');
  t = t
    .split('\n')
    .filter(line => {
      const s = line.trim();
      if (/^#{1,6}\s+\S/.test(s)) return false; // 标题
      if (/^\|/.test(s)) return false; // 表格行与分隔行
      if (/^\$\s/.test(s)) return false; // shell 命令行
      if (/^:::/.test(s)) return false; // 富排版块标记
      if (/^\[\^\d+\]:/.test(s)) return false; // 脚注定义
      if (/^https?:\/\/\S+$/.test(s)) return false; // 裸链接行
      return true;
    })
    .join('\n');
  t = t.replace(/\[\^\d+\]/g, '').replace(/<[^>]+>/g, '').replace(/https?:\/\/\S+/g, '');
  return t.replace(/[^\p{L}\p{N}]/gu, '');
}

/** 原稿 8-gram 出现在变体中的比例；原稿不足 8 字返回 null。 */
export function body8Overlap(a, b) {
  if (a.length < 8) return null;
  const grams = [];
  for (let i = 0; i + 8 <= a.length; i += 1) grams.push(a.slice(i, i + 8));
  let hit = 0;
  for (const g of grams) if (b.includes(g)) hit += 1;
  return hit / grams.length;
}

/** 最长公共连续片段长度（二分；上限 cap，超过按 cap 计）。 */
export function longestCommon(a, b, cap = 1000) {
  const has = L => {
    const set = new Set();
    for (let i = 0; i + L <= a.length; i += 1) set.add(a.slice(i, i + L));
    for (let j = 0; j + L <= b.length; j += 1) if (set.has(b.slice(j, j + L))) return true;
    return false;
  };
  let lo = 0;
  let hi = Math.min(cap, a.length, b.length);
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (has(mid)) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/** 与原实现 evaluate() 返回值里 body8_overlap / lcs_len 两项同定义（本轨道的查重只看这两项）。 */
export function overlapMetrics(srcMd, variantMd) {
  const variantText = comparableText(variantMd);
  const a = narrative(srcMd);
  const b = narrative(variantText);
  return {
    body8_overlap: body8Overlap(a, b),
    lcs_len: a && b ? longestCommon(a, b) : 0,
    narrative_chars: { source: a.length, variant: b.length },
  };
}
