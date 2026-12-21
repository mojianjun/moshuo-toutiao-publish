// export.test.mjs —— 导出纯文本脚本的单元测试：frontmatter、各条块级与行内转换规则、字数统计、命令行与输出文件。
// 夹具放系统临时目录，跑完即删；不联网。

import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  countChars,
  defaultOutputPath,
  exportArticle,
  inlineToPlain,
  markdownToPlain,
  parseFrontmatter,
  run,
} from './export.mjs';

const SCRIPT = fileURLToPath(new URL('./export.mjs', import.meta.url));

/** 一篇带 frontmatter、加粗小标题、链接、图片、两种列表、表格、代码块的夹具稿。 */
const ARTICLE = `---
title: "为什么缓存会读到旧数据"
line: A
topic: A13
skeleton: J2
opening: K2
hook: G3
digest: 摘要
ai_note: true
calc: []
---

**加了缓存为啥快**

缓存就是把常用的东西放在手边。看[这里](https://example.com/a)的 \`cacheAside\` 写法，![示意图](fig.png)

- 过期前改了源数据
- 缓存集体失效
1. 先查缓存
2. 查不到再查库

| 做法 | 代价 |
|---|---|
| **A** | \`x\` |

\`\`\`java
int a = 1; // **不是加粗**
\`\`\`
`;

const ARTICLE_PLAIN = `为什么缓存会读到旧数据

加了缓存为啥快

缓存就是把常用的东西放在手边。看这里的 cacheAside 写法，

· 过期前改了源数据
· 缓存集体失效
1. 先查缓存
2. 查不到再查库

做法 ｜ 代价
A ｜ x

int a = 1; // **不是加粗**
`;
/** 正文部分（不含首行标题与其后的空行）。 */
const BODY_PLAIN = ARTICLE_PLAIN.slice('为什么缓存会读到旧数据\n\n'.length);

/** 测试里建过的临时目录，全部测试结束后统一删除（顶层 after 钩子 Node 18.0 起可用，t.after 要 18.8）。 */
const TEMP_DIRS = [];
after(() => {
  for (const dir of TEMP_DIRS) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // 临时目录清理失败不影响测试结论
    }
  }
});

/** 在系统临时目录建一个目录，测试结束后统一删除。 */
function makeDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'evergreen-export-'));
  TEMP_DIRS.push(dir);
  return dir;
}

function capture() {
  const stdout = [];
  const stderr = [];
  return { io: { stdout: (s) => stdout.push(s), stderr: (s) => stderr.push(s) }, stdout, stderr };
}

// ---------- 行内与块级转换 ----------

describe('markdownToPlain 与 inlineToPlain', () => {
  test('去掉加粗标记保留文字；单独成行的加粗小标题仍单独成行', () => {
    assert.equal(
      markdownToPlain('**先说结论**\n\n这件事**很重要**，但__不算紧急__。\n\n**第二步：动手**\n后面紧跟一段。\n'),
      '先说结论\n\n这件事很重要，但不算紧急。\n\n第二步：动手\n后面紧跟一段。\n',
    );
    assert.equal(inlineToPlain('**粗** __也粗__'), '粗 也粗');
  });

  test('无序列表项输出「· x」（- * + 三种写法），有序列表项保留「1. 」', () => {
    assert.equal(
      markdownToPlain('- 第一项\n* 第二项\n+ 第三项\n  - 缩进子项\n1. 步骤一\n2) 步骤二\n'),
      '· 第一项\n· 第二项\n· 第三项\n  · 缩进子项\n1. 步骤一\n2. 步骤二\n',
    );
    // 列表项里的行内标记同样转换
    assert.equal(markdownToPlain('- 看[这里](http://x.y)的 `code`'), '· 看这里的 code\n');
  });

  test('表格每行用「 ｜ 」连接单元格，跳过表头下的分隔行', () => {
    assert.equal(
      markdownToPlain('| 做法 | 代价 |\n|---|---|\n| **A** | `x` |\n| B | [链接](http://example.com) |\n'),
      '做法 ｜ 代价\nA ｜ x\nB ｜ 链接\n',
    );
    assert.equal(markdownToPlain('| 只有一列 |\n|:---:|\n| 值 |\n'), '只有一列\n值\n');
  });

  test('代码围栏去掉、内容原样（代码里的反引号、星号、列表符都不动）', () => {
    assert.equal(
      markdownToPlain('```js\nconst s = `**x**`; // 代码\n```\n\n~~~\n- 不是列表\n| 不是 | 表格 |\n~~~\n'),
      'const s = `**x**`; // 代码\n\n- 不是列表\n| 不是 | 表格 |\n',
    );
    // 围栏外的行内代码去掉反引号
    assert.equal(inlineToPlain('用 `cacheAside` 就行'), '用 cacheAside 就行');
  });

  test('图片语法去掉；链接只留文字；自动链接保留网址', () => {
    assert.equal(inlineToPlain('![图](a.png)看[这里](http://x.y)的 `code`'), '看这里的 code');
    assert.equal(inlineToPlain('见 <https://example.com/a> 。'), '见 https://example.com/a 。');
    // 图片独占一行：整行变空，随后的多个空行合并
    assert.equal(markdownToPlain('![封面](x.png)\n\n\n正文\n'), '正文\n');
  });

  test('多个空行合并成一个；去掉水平分割线、标题井号、引用符号；首尾空行去掉', () => {
    assert.equal(
      markdownToPlain('\n\n# 一级标题\n\n\n\n正文\n\n---\n\n> 引用一句\n\n___\n\n'),
      '一级标题\n\n正文\n\n引用一句\n',
    );
    assert.equal(markdownToPlain('### 三级标题 ###\n正文'), '三级标题\n正文\n');
  });
});

// ---------- frontmatter 与字数 ----------

describe('parseFrontmatter、exportArticle 与字数', () => {
  test('读 frontmatter 的 title（去掉两侧引号），输出首行标题、空一行、正文', () => {
    const { meta, body, hasFrontmatter } = parseFrontmatter(ARTICLE);
    assert.equal(hasFrontmatter, true);
    assert.equal(meta.title, '为什么缓存会读到旧数据');
    assert.equal(meta.topic, 'A13');
    assert.equal(meta.calc, '[]');
    assert.ok(body.startsWith('\n**加了缓存为啥快**'));
    const result = exportArticle(ARTICLE);
    assert.equal(result.title, '为什么缓存会读到旧数据');
    assert.equal(result.plain, ARTICLE_PLAIN);
    assert.equal(result.titleLength, 11);
    assert.equal(result.bodyLength, countChars(BODY_PLAIN));
    assert.equal(parseFrontmatter("---\ntitle: 「测试」\n---\n正文").meta.title, '测试');
    assert.equal(parseFrontmatter("---\ntitle: '单引号'\n---\n正文").meta.title, '单引号');
  });

  test('没有 frontmatter 或缺 title 时抛中文错误', () => {
    assert.throws(() => exportArticle('# 没有 frontmatter\n'), /没有 frontmatter/);
    assert.throws(() => exportArticle('---\nline: A\n---\n正文'), /没有 title/);
    assert.throws(() => exportArticle('---\ntitle: ""\n---\n正文'), /没有 title/);
    assert.equal(parseFrontmatter('正文而已').hasFrontmatter, false);
  });

  test('兼容 CRLF 与 BOM', () => {
    const crlf = `\uFEFF${ARTICLE.replace(/\n/g, '\r\n')}`;
    const result = exportArticle(crlf);
    assert.equal(result.plain, ARTICLE_PLAIN);
  });

  test('字数按码点统计、不含空白；默认输出路径是同目录同名 .txt', () => {
    assert.equal(countChars('a b\n c'), 3);
    assert.equal(countChars('😀中'), 2);
    assert.equal(countChars(''), 0);
    assert.equal(defaultOutputPath(path.join('E:', 'x', '2026-12-22', 'A-A01-y.md')), path.join('E:', 'x', '2026-12-22', 'A-A01-y.txt'));
    assert.equal(defaultOutputPath('E:\\x\\稿.MD'), 'E:\\x\\稿.txt');
  });
});

// ---------- 命令行 ----------

describe('命令行 run', () => {
  test('默认输出到同目录同名 .txt（已存在则覆盖），并打印路径、标题字数、正文字数', () => {
    const dir = makeDir();
    const input = path.join(dir, '2026-12-22', 'A-A13-cache.md');
    fs.mkdirSync(path.dirname(input));
    fs.writeFileSync(input, ARTICLE, 'utf8');
    const output = path.join(path.dirname(input), 'A-A13-cache.txt');
    fs.writeFileSync(output, '旧内容', 'utf8');
    const c = capture();
    const code = run([input], c.io);
    assert.equal(code, 0, c.stderr.join('\n'));
    assert.equal(fs.readFileSync(output, 'utf8'), ARTICLE_PLAIN);
    assert.deepEqual(c.stdout, [
      `已导出：${output}`,
      '标题（11 字）：为什么缓存会读到旧数据',
      `正文字数：${countChars(BODY_PLAIN)}（不含空白）`,
    ]);
  });

  test('-o 指定输出路径（两种写法）', () => {
    const dir = makeDir();
    const input = path.join(dir, 'a.md');
    fs.writeFileSync(input, ARTICLE, 'utf8');
    const out1 = path.join(dir, 'out', '甲.txt');
    fs.mkdirSync(path.dirname(out1)); // -o 不会自动建目录，目录要先存在
    const c = capture();
    assert.equal(run([input, '-o', out1], c.io), 0, c.stderr.join('\n'));
    assert.equal(fs.readFileSync(out1, 'utf8'), ARTICLE_PLAIN);
    const out2 = path.join(dir, '乙.txt');
    assert.equal(run([input, `--o=${out2}`], capture().io), 0);
    assert.equal(fs.readFileSync(out2, 'utf8'), ARTICLE_PLAIN);
    // 默认同名 .txt 此时没有被创建
    assert.equal(fs.existsSync(path.join(dir, 'a.txt')), false);
  });

  test('参数不对、稿件不存在、缺 title 时退出码 2，且报中文说明', () => {
    const dir = makeDir();
    const input = path.join(dir, 'a.md');
    fs.writeFileSync(input, ARTICLE, 'utf8');
    assert.equal(run([], capture().io), 2);
    assert.equal(run([input, input], capture().io), 2);
    const missing = capture();
    assert.equal(run([path.join(dir, '没有.md')], missing.io), 2);
    assert.match(missing.stderr.join('\n'), /读取文件失败/);
    const noTitle = capture();
    fs.writeFileSync(path.join(dir, 'b.md'), '---\nline: A\n---\n正文', 'utf8');
    assert.equal(run([path.join(dir, 'b.md')], noTitle.io), 2);
    assert.match(noTitle.stderr.join('\n'), /没有 title/);
    assert.equal(fs.existsSync(path.join(dir, 'b.txt')), false);
  });

  test('真实子进程：生成同名 .txt，退出码 0；缺参数退出码 2', () => {
    const dir = makeDir();
    const input = path.join(dir, 'a.md');
    fs.writeFileSync(input, ARTICLE, 'utf8');
    const ok = spawnSync(process.execPath, [SCRIPT, input], { encoding: 'utf8' });
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8'), ARTICLE_PLAIN);
    assert.match(ok.stdout, /已导出：/);
    const bad = spawnSync(process.execPath, [SCRIPT], { encoding: 'utf8' });
    assert.equal(bad.status, 2);
  });
});
