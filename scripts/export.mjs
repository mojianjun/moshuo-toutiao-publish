// export.mjs —— 把带 frontmatter 的稿件导出成可粘贴到平台编辑器的纯文本。
//
// 用法：node export.mjs <稿.md> [-o <输出.txt>]
// 默认输出到稿子同目录的同名 .txt（已存在则覆盖），并打印输出路径、标题字数、正文字数。
// 退出码：0 正常；2 用法或文件错误（如缺 title）。

import path from 'node:path';
import { isMain, normalizeText, parseCliArgs, readTextFile, splitTableRow, isSeparatorRow, writeTextFile } from './track.mjs';

const USAGE = [
  '用法：node export.mjs <稿.md> [-o <输出.txt>]',
  '  默认输出到稿子同目录的同名 .txt（已存在则覆盖）。',
  '退出码：0 正常；2 用法或文件错误。',
].join('\n');

// ---------- 纯函数 ----------

/** 去掉值两侧成对的引号（"…"、'…'、“…”、「…」）。 */
function unquote(value) {
  const pairs = [['"', '"'], ["'", "'"], ['“', '”'], ['「', '」']];
  for (const [l, r] of pairs) {
    if (value.length >= 2 && value.startsWith(l) && value.endsWith(r)) return value.slice(1, -1).trim();
  }
  return value;
}

/**
 * 拆出 frontmatter 里的简单 `key: value` 与正文。
 * @returns {{ meta: Record<string, string>, body: string, hasFrontmatter: boolean }}
 */
export function parseFrontmatter(text) {
  const normalized = normalizeText(text);
  const m = /^---[ \t]*\n([\s\S]*?)\n(?:---|\.\.\.)[ \t]*(?:\n|$)/.exec(normalized);
  if (!m) return { meta: {}, body: normalized, hasFrontmatter: false };
  /** @type {Record<string, string>} */
  const meta = {};
  for (const line of m[1].split('\n')) {
    const km = /^([A-Za-z_][\w-]*)\s*:\s*(.*)$/.exec(line.trim());
    if (km) meta[km[1]] = unquote(km[2].trim());
  }
  return { meta, body: normalized.slice(m[0].length), hasFrontmatter: true };
}

/** 行内转换：去图片、链接只留文字、去加粗标记、去行内代码反引号。 */
export function inlineToPlain(s) {
  return String(s)
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '') // 图片语法去掉
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1') // 链接只留文字
    .replace(/<(https?:\/\/[^>\s]+)>/g, '$1') // 自动链接保留网址
    .replace(/\*\*(?=\S)([\s\S]*?\S)\*\*/g, '$1') // 加粗：去掉标记保留文字
    .replace(/__(?=\S)([\s\S]*?\S)__/g, '$1')
    .replace(/`([^`]*)`/g, '$1'); // 行内代码去掉反引号
}

/**
 * 正文 Markdown 转纯文本（块级规则见文件头；代码围栏去掉、内容原样）。
 * @returns {string} 以换行分隔的纯文本，段间最多一个空行
 */
export function markdownToPlain(body) {
  const lines = normalizeText(body).split('\n');
  /** @type {string[]} */
  const out = [];
  /** @type {{ ch: string, len: number } | null} */
  let fence = null;

  for (const raw of lines) {
    const t = raw.trim();
    const fm = /^(`{3,}|~{3,})/.exec(t);

    if (fence) {
      // 代码块内：结束围栏去掉，内容原样
      if (fm && fm[1][0] === fence.ch && fm[1].length >= fence.len && t.slice(fm[1].length).trim() === '') {
        fence = null;
        continue;
      }
      out.push(raw);
      continue;
    }
    if (fm) {
      fence = { ch: fm[1][0], len: fm[1].length };
      continue;
    }
    if (!t) {
      out.push('');
      continue;
    }
    // 水平分割线：去掉
    if (/^([-*_])([ \t]*\1){2,}$/.test(t)) {
      out.push('');
      continue;
    }
    // 表格：每行用「 ｜ 」连接单元格，跳过表头下的分隔行
    if (t.startsWith('|')) {
      const cells = splitTableRow(raw);
      if (isSeparatorRow(cells)) continue;
      out.push(cells.map(inlineToPlain).join(' ｜ '));
      continue;
    }
    // 无序列表项：`- x` → `· x`
    let m = /^(\s*)[-*+]\s+(.*)$/.exec(raw);
    if (m) {
      out.push(`${m[1]}· ${inlineToPlain(m[2])}`);
      continue;
    }
    // 有序列表项：保留「1. 」
    m = /^(\s*)(\d{1,9})[.)]\s+(.*)$/.exec(raw);
    if (m) {
      out.push(`${m[1]}${m[2]}. ${inlineToPlain(m[3])}`);
      continue;
    }
    // ATX 标题与引用：去掉标记，文字单独成行
    m = /^#{1,6}\s+(.*?)\s*#*\s*$/.exec(raw);
    if (m) {
      out.push(inlineToPlain(m[1]));
      continue;
    }
    m = /^\s*>\s?(.*)$/.exec(raw);
    if (m) {
      out.push(inlineToPlain(m[1]));
      continue;
    }
    out.push(inlineToPlain(raw).trimEnd());
  }

  return (
    out
      .join('\n')
      .replace(/\n{3,}/g, '\n\n') // 多个空行合并成一个
      .replace(/^\n+/, '')
      .replace(/\n+$/, '') + '\n'
  );
}

/** 按字符数（码点）统计长度，忽略所有空白。 */
export function countChars(s) {
  return [...String(s).replace(/\s/g, '')].length;
}

/**
 * 导出：第一行标题，空一行，正文纯文本。
 * @returns {{ title: string, plain: string, titleLength: number, bodyLength: number }}
 */
export function exportArticle(text) {
  const { meta, body, hasFrontmatter } = parseFrontmatter(text);
  const title = String(meta.title ?? '').trim();
  if (!hasFrontmatter) throw new Error('稿件没有 frontmatter（开头缺少 --- 包裹的元信息），无法导出');
  if (!title) throw new Error('稿件 frontmatter 里没有 title，无法导出');
  const plainBody = markdownToPlain(body);
  return {
    title,
    plain: `${title}\n\n${plainBody}`,
    titleLength: [...title].length,
    bodyLength: countChars(plainBody),
  };
}

/** 默认输出路径：稿子同目录的同名 .txt。 */
export function defaultOutputPath(input) {
  const abs = path.resolve(input);
  return path.join(path.dirname(abs), `${path.basename(abs, path.extname(abs))}.txt`);
}

// ---------- 命令行 ----------

/** 跑一次命令行；io 用来接管输出（测试用），返回退出码。 */
export function run(argv, io = {}) {
  const out = io.stdout || ((s) => process.stdout.write(`${s}\n`));
  const err = io.stderr || ((s) => process.stderr.write(`${s}\n`));
  const args = parseCliArgs(argv, { booleanKeys: ['help'] });

  if (args.help) {
    out(USAGE);
    return 0;
  }
  if (args._.length !== 1) {
    err(args._.length === 0 ? '缺少稿件路径' : `只接受一个稿件路径，现在是 ${args._.length} 个`);
    err(USAGE);
    return 2;
  }
  const input = path.resolve(args._[0]);
  const output = args.o === undefined ? defaultOutputPath(input) : path.resolve(String(args.o));

  try {
    const { text } = readTextFile(input);
    const result = exportArticle(text);
    writeTextFile(output, result.plain);
    out(`已导出：${output}`);
    out(`标题（${result.titleLength} 字）：${result.title}`);
    out(`正文字数：${result.bodyLength}（不含空白）`);
    return 0;
  } catch (e) {
    err(e.message);
    return 2;
  }
}

if (isMain(import.meta.url)) {
  process.exitCode = run(process.argv.slice(2));
}
