// init.mjs —— 初始化轨道目录：从技能自己的 templates 与 references 复制人设样例、选题库、台账、规范副本与参数。
// 目标已存在的文件不覆盖；目录不存在则创建。这是本组脚本里唯一读轨道目录以外路径（技能模板）的脚本。
//
// 用法：node init.mjs <轨道目录>
// 退出码：0 正常；2 用法或文件错误。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMain, parseCliArgs } from './track.mjs';

const USAGE = [
  '用法：node init.mjs <轨道目录>',
  '  生成 persona.md、topics.md、ledger.md、RULES.md、config.json；已存在的不覆盖。',
  '退出码：0 正常；2 用法或文件错误。',
].join('\n');

/** 复制计划：[技能目录内的相对路径, 轨道目录里的文件名]。 */
export const COPY_PLAN = Object.freeze([
  ['templates/persona.example.md', 'persona.md'],
  ['references/topics.seed.md', 'topics.md'],
  ['templates/ledger.md', 'ledger.md'],
  ['references/rules.md', 'RULES.md'],
  ['templates/config.example.json', 'config.json'],
]);

/** 技能目录：本文件的上一级（scripts/..）。 */
export function defaultSkillDir() {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
}

/**
 * 初始化轨道目录。
 * @returns {{ dir: string, created: string[], skipped: string[], missing: string[] }}
 *   created 新复制的文件名；skipped 已存在未覆盖的；missing 技能目录里找不到的模板。
 */
export function initTrack(trackDir, skillDir = defaultSkillDir()) {
  const dir = path.resolve(String(trackDir));
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (e) {
    throw new Error(`创建轨道目录失败：${dir}（${e.message}）`);
  }

  /** @type {string[]} */
  const created = [];
  /** @type {string[]} */
  const skipped = [];
  /** @type {string[]} */
  const missing = [];

  for (const [src, name] of COPY_PLAN) {
    const from = path.join(skillDir, src);
    const to = path.join(dir, name);
    if (fs.existsSync(to)) {
      skipped.push(name);
      continue;
    }
    if (!fs.existsSync(from)) {
      missing.push(src);
      continue;
    }
    try {
      // COPYFILE_EXCL：目标存在就报错，不会覆盖
      fs.copyFileSync(from, to, fs.constants.COPYFILE_EXCL);
      created.push(name);
    } catch (e) {
      if (e && e.code === 'EEXIST') skipped.push(name);
      else throw new Error(`复制失败：${from} → ${to}（${e.message}）`);
    }
  }
  return { dir, created, skipped, missing };
}

/** 下一步提示。pickScript 是 pick.mjs 的路径。 */
export function nextSteps(dir, pickScript) {
  return [
    '下一步：',
    '1. 整体替换 persona.md（人设事实卡与数字白名单），示例内容不能直接用。',
    '2. 按需修改 topics.md（选题库）与 config.json（篇幅、篇数、查重天数）。',
    `3. 跑一次取题：node "${pickScript}" --root "${dir}" --date YYYY-MM-DD`,
  ];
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
    err(args._.length === 0 ? '缺少轨道目录' : `只接受一个轨道目录，现在是 ${args._.length} 个`);
    err(USAGE);
    return 2;
  }

  try {
    const result = initTrack(args._[0]);
    out(`轨道目录：${result.dir}`);
    if (result.created.length) out(`已创建：${result.created.join('、')}`);
    if (result.skipped.length) out(`已存在、未覆盖：${result.skipped.join('、')}`);
    if (result.missing.length) out(`技能目录里找不到、未复制：${result.missing.join('、')}`);
    for (const line of nextSteps(result.dir, path.join(defaultSkillDir(), 'scripts', 'pick.mjs'))) out(line);
    return 0;
  } catch (e) {
    err(e.message);
    return 2;
  }
}

if (isMain(import.meta.url)) {
  process.exitCode = run(process.argv.slice(2));
}
