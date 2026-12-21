// pick.mjs —— 常青稿取题（确定性）与热点稿类别轮换。
// 规则全部由 config.json 决定，见 pickTopics 与 pickHot 的注释；同一份输入永远得到同一份输出。
//
// 用法：node pick.mjs --root <轨道目录> --date YYYY-MM-DD [--lane evergreen|hot|all] [--json]
//   evergreen：只取常青稿（A、B 线，现有逻辑）；hot：只取热点稿类别（H 线）；all（默认）：两者都取。
// 退出码：0 正常；2 用法或文件错误；3 常青稿某条线题不足或热点稿类别不够（仍如实输出能取的）。

import path from 'node:path';
import {
  ABANDONED,
  DEFAULT_CONFIG,
  HOOKS,
  HOOK_NAMES,
  HOT_LINE,
  HOT_ROW_NOTE,
  HOT_TOPIC_PREFIX,
  OPENINGS,
  OPENING_NAMES,
  PENDING,
  SKELETONS,
  SKELETON_NAMES,
  compareTopicIds,
  dayIndex,
  findRoot,
  isMain,
  loadConfig,
  parseCliArgs,
  parseDate,
  parseLedger,
  parseTopics,
  readTextIfExists,
  renderLedgerRow,
} from './track.mjs';

const USAGE = [
  '用法：node pick.mjs --root <轨道目录> --date YYYY-MM-DD [--lane evergreen|hot|all] [--json]',
  '  --root  轨道目录（含 persona.md、topics.md、ledger.md、config.json）；缺省时从当前目录向上找含 persona.md 的目录',
  '  --date  取题日期，格式 YYYY-MM-DD',
  '  --lane  evergreen 只取常青稿（A、B 线）；hot 只取热点稿类别（H 线）；all 两者都取（默认）',
  '  --json  改为输出 JSON：{ date, picks: [...], warnings: [...] }',
  '退出码：0 正常；2 用法或文件错误；3 常青稿某条线题不足或热点稿类别不够（仍输出能取的）',
].join('\n');

/** --lane 的合法取值。 */
export const LANES = Object.freeze(['evergreen', 'hot', 'all']);

/** 选题库剩余不足这个数时提醒人工补充（rules.md 第 2 节）。 */
export const LOW_TOPIC_THRESHOLD = 10;

// ---------- 占用判断（纯函数） ----------

/** 状态不是「放弃」的行。 */
export function activeRows(rows) {
  return (rows || []).filter((r) => r['状态'] !== ABANDONED);
}

/** 连续上限只看常青稿的行：热点稿（H 线）的骨架是「待定」，不参与骨架 / 钩子的连续判断。 */
export function evergreenRows(rows) {
  return activeRows(rows).filter((r) => r['线'] !== HOT_LINE);
}

/** 日期 d 是否落在 [date - days + 1, date] 窗口内（含两端）。 */
export function inWindow(d, date, days) {
  const target = dayIndex(date);
  const di = dayIndex(d);
  if (Number.isNaN(target) || Number.isNaN(di)) return false;
  return di >= target - days + 1 && di <= target;
}

/** 「已被占用」：台账里有同一选题编号、日期落在 topicDays 窗口内、状态不是「放弃」的行。 */
export function isTopicOccupied(rows, topicId, date, topicDays) {
  return activeRows(rows).some((r) => r['选题'] === topicId && inWindow(r['日期'], date, topicDays));
}

/** 「小组近期已用」：台账里有同一线、同一小主题组、日期落在 groupDays 窗口内、状态不是「放弃」的行。 */
export function isGroupUsed(rows, line, group, date, groupDays) {
  if (!group) return false;
  return activeRows(rows).some(
    (r) => r['线'] === line && r['小主题组'] === group && inWindow(r['日期'], date, groupDays),
  );
}

/**
 * date 之前（不含当天）最近的 streakDays 个「有常青稿非放弃记录」的日期（天数下标）。
 * 不足 streakDays 个时返回 null，表示连续上限不生效。
 */
export function recentDates(rows, date, streakDays) {
  const target = dayIndex(date);
  const distinct = [
    ...new Set(
      evergreenRows(rows)
        .map((r) => dayIndex(r['日期']))
        .filter((d) => !Number.isNaN(d) && d < target),
    ),
  ].sort((a, b) => a - b);
  if (!(streakDays > 0) || distinct.length < streakDays) return null;
  return new Set(distinct.slice(-streakDays));
}

/** 连续上限：在「最近记录日」窗口里，某列的值是否每一天都出现过。recent 可传入预算好的窗口。 */
export function streakBlocked(rows, date, column, value, streakDays, recent = recentDates(rows, date, streakDays)) {
  if (!recent || !value) return false;
  const seen = new Set();
  for (const r of evergreenRows(rows)) {
    if (r[column] !== value) continue;
    const d = dayIndex(r['日期']);
    if (recent.has(d)) seen.add(d);
  }
  return seen.size === recent.size;
}

// ---------- 骨架 / 开头 / 钩子分配（纯函数） ----------

/** 从 startIndex 起循环取一遍 list。 */
export function rotatedOrder(list, startIndex) {
  const n = list.length;
  const s = ((startIndex % n) + n) % n;
  return list.map((_, i) => list[(s + i) % n]);
}

/**
 * 骨架：候选依次是该题的 skeletons、全部 J1 到 J6；排除本次已占用与连续上限；都不行就取该题第一个骨架（或 J1）并给 warning。
 * @param {{ rows: object[], date: string, streakDays: number, recent: Set<number> | null, used: { skeleton: Set<string> } }} ctx
 */
export function chooseSkeleton(topic, ctx) {
  const tried = new Set();
  for (const pool of [topic.skeletons || [], SKELETONS]) {
    for (const s of pool) {
      if (tried.has(s)) continue;
      tried.add(s);
      if (ctx.used.skeleton.has(s)) continue;
      if (streakBlocked(ctx.rows, ctx.date, '骨架', s, ctx.streakDays, ctx.recent)) continue;
      return { value: s, warning: null };
    }
  }
  const fallback = (topic.skeletons && topic.skeletons[0]) || 'J1';
  return {
    value: fallback,
    warning: `选题 ${topic.id} 的骨架候选本次都已占用或触顶连续上限，回退使用 ${fallback}`,
  };
}

/**
 * 开头 / 钩子：按轮换起点排序后取第一个可用的。开头不查连续上限；钩子（column 为「钩子」）再排除连续上限。
 */
export function chooseRotated(list, startIndex, ctx, column, usedSet) {
  for (const v of rotatedOrder(list, startIndex)) {
    if (usedSet.has(v)) continue;
    if (column === '钩子' && streakBlocked(ctx.rows, ctx.date, column, v, ctx.streakDays, ctx.recent)) continue;
    return { value: v, warning: null };
  }
  const fallback = rotatedOrder(list, startIndex)[0];
  return { value: fallback, warning: `${column}候选本次已全部占用，回退使用 ${fallback}` };
}

/** 给一条选题分配骨架、开头、钩子，并把它们记进本次已占用集合。 */
export function assignSlots(topic, ctx) {
  const day = dayIndex(ctx.date);
  const skeleton = chooseSkeleton(topic, ctx);
  // 开头：起点下标 = 距 1970-01-01 的天数对 6 取余
  const opening = chooseRotated(OPENINGS, day % 6, ctx, '开头', ctx.used.opening);
  // 钩子：起点下标 = (天数 + 3) 对 6 取余
  const hook = chooseRotated(HOOKS, (day + 3) % 6, ctx, '钩子', ctx.used.hook);
  ctx.used.skeleton.add(skeleton.value);
  ctx.used.opening.add(opening.value);
  ctx.used.hook.add(hook.value);
  return {
    skeleton: skeleton.value,
    opening: opening.value,
    hook: hook.value,
    warnings: [skeleton, opening, hook].map((r) => r.warning).filter(Boolean),
  };
}

/** 生成常青稿要追加进台账的行对象（14 列，状态「写作中」）。 */
export function buildLedgerRow(date, line, topic, slots) {
  return {
    '日期': date,
    '线': line,
    '选题': topic.id,
    '小主题组': topic.group,
    '骨架': slots.skeleton,
    '开头': slots.opening,
    '钩子': slots.hook,
    '标题': PENDING,
    '文件': PENDING,
    '机检': '未跑',
    '盲测': '未测',
    '草稿 pgc_id': '',
    '状态': '写作中',
    '备注': '',
  };
}

// ---------- 常青稿取题主逻辑（纯函数） ----------

/**
 * 常青稿取题。对 perLine 里的每条线取 n 条，按选题编号顺次遍历：
 *   1. 跳过「已被占用」（同选题在 topicDays 内有非放弃行）与「小组近期已用」（同线同组在 groupDays 内有非放弃行）；
 *   2. 同一次运行不重复取同一题；
 *   3. 先处理线代码靠前的线、线内按编号，依次分配骨架、开头、钩子，三者本次互不相同，骨架与钩子另受连续上限约束。
 *
 * @param {{ topics: object, rows: object[], date: string, config?: object }} input
 * @returns {{ date: string, picks: object[], warnings: string[], lines: Array<{ line: string, wanted: number, got: number }>, short: boolean }}
 */
export function pickTopics({ topics, rows = [], date, config = DEFAULT_CONFIG }) {
  if (!parseDate(date)) throw new Error(`取题日期格式不对：${date}，应为 YYYY-MM-DD`);
  const perLine = config.perLine;
  const reuse = config.reuse;
  const warnings = [];
  const ctx = {
    rows,
    date,
    streakDays: reuse.streakDays,
    recent: recentDates(rows, date, reuse.streakDays),
    used: { skeleton: new Set(), opening: new Set(), hook: new Set() },
  };

  // perLine 里没有的线不取
  const codes = Object.keys(perLine)
    .sort()
    .filter((code) => Object.prototype.hasOwnProperty.call(perLine, code));

  const picks = [];
  const lineResults = [];

  for (const code of codes) {
    const wanted = perLine[code];
    const line = topics.lines[code];
    const all = line ? line.groups.flatMap((g) => g.topics).slice().sort((a, b) => compareTopicIds(a.id, b.id)) : [];
    const taken = picks.map((p) => p.topic);
    const chosen = [];

    for (const t of all) {
      if (chosen.length >= wanted) break;
      if (taken.includes(t.id) || chosen.some((c) => c.id === t.id)) continue; // 同次不重复
      if (isTopicOccupied(rows, t.id, date, reuse.topicDays)) continue;
      if (isGroupUsed(rows, code, t.group, date, reuse.groupDays)) continue;
      chosen.push(t);
    }

    if (wanted > 0 && chosen.length < wanted) {
      warnings.push(`${code} 线只剩 ${chosen.length} 条可选，perLine 要求 ${wanted} 条`);
    }
    const remaining = all.filter(
      (t) => !chosen.some((c) => c.id === t.id) && !isTopicOccupied(rows, t.id, date, reuse.topicDays),
    ).length;
    if (wanted > 0 && remaining < LOW_TOPIC_THRESHOLD) {
      warnings.push(
        `${code} 线选题库在 ${reuse.topicDays} 天内可选的题只剩 ${remaining} 条（不足 ${LOW_TOPIC_THRESHOLD} 条），请人工补充 topics.md`,
      );
    }

    for (const t of chosen) {
      const slots = assignSlots(t, ctx);
      warnings.push(...slots.warnings);
      picks.push({
        lane: 'evergreen',
        line: code,
        lineName: line ? line.name : '',
        topic: t.id,
        name: t.name,
        group: t.group,
        skeleton: slots.skeleton,
        opening: slots.opening,
        hook: slots.hook,
        referenceTitles: [...t.referenceTitles],
        ledgerRow: renderLedgerRow(buildLedgerRow(date, code, t, slots)),
        topicDetail: t,
      });
    }
    lineResults.push({ line: code, wanted, got: chosen.length });
  }

  return { date, picks, warnings, lines: lineResults, short: lineResults.some((l) => l.got < l.wanted) };
}

// ---------- 热点稿类别轮换（纯函数） ----------

/** 生成一条热点稿的取题结果：只知道类别，主角、骨架、开头、钩子都等写稿时再定。 */
export function buildHotPick(date, category) {
  const row = {
    '日期': date,
    '线': HOT_LINE,
    '选题': `${HOT_TOPIC_PREFIX}${category}`,
    '小主题组': category,
    '骨架': PENDING,
    '开头': PENDING,
    '钩子': PENDING,
    '标题': PENDING,
    '文件': PENDING,
    '机检': '未跑',
    '盲测': '未测',
    '草稿 pgc_id': '',
    '状态': '写作中',
    '备注': HOT_ROW_NOTE,
  };
  return { lane: 'hot', line: HOT_LINE, category, subject: null, ledgerRow: renderLedgerRow(row) };
}

/**
 * 热点稿取类别：起点下标 = 该日期距 1970-01-01 的天数对类别数取余，从起点起顺次取类别，取满 hot.perDay 个；
 * 跳过「近期已写」的类别（台账里线为 H、小主题组等于该类别、日期落在 categoryRepeatDays 窗口内、状态不是「放弃」）。
 *
 * @returns {{ date: string, picks: object[], warnings: string[], wanted: number, got: number, start: number, skipped: string[], short: boolean }}
 */
export function pickHot({ rows = [], date, config = DEFAULT_CONFIG }) {
  if (!parseDate(date)) throw new Error(`取题日期格式不对：${date}，应为 YYYY-MM-DD`);
  const hot = config.hot;
  const categories = hot.categories;
  const start = categories.length ? ((dayIndex(date) % categories.length) + categories.length) % categories.length : 0;
  const picks = [];
  const skipped = [];
  for (const category of rotatedOrder(categories, start)) {
    if (picks.length >= hot.perDay) break;
    if (isGroupUsed(rows, HOT_LINE, category, date, hot.categoryRepeatDays)) {
      skipped.push(category);
      continue;
    }
    picks.push(buildHotPick(date, category));
  }
  const warnings = [];
  if (hot.perDay > 0 && picks.length < hot.perDay) {
    warnings.push(`热点稿只剩 ${picks.length} 个类别可选，hot.perDay 要求 ${hot.perDay} 个`);
  }
  return { date, picks, warnings, wanted: hot.perDay, got: picks.length, start, skipped, short: picks.length < hot.perDay };
}

// ---------- 人读报告 ----------

/** 热点稿每条后面的一句提醒。 */
export function hotReminder(topicDays) {
  return `先联网取证、写事实卡，再定主角；主角避开本轨道台账 ${topicDays} 天内已写的，也避开公众号近 7 天已写的。`;
}

/**
 * 把取题结果渲染成人读文本：常青稿逐篇一行说明（保持现状），热点稿单列一节，随后是「追加到台账的行」代码块。
 * evergreen / hot 传 null 表示本次不取这一车道。
 */
export function formatReport({ date, evergreen = null, hot = null, picks, warnings = [], root = '', config }) {
  const out = [];
  out.push(`取题日期：${date}${root ? `（轨道目录：${root}）` : ''}`);

  if (evergreen) {
    const reuse = config && config.reuse;
    if (reuse) {
      out.push(
        `查重口径：同选题 ${reuse.topicDays} 天、同小主题组 ${reuse.groupDays} 天、同骨架同钩子连续不超过 ${reuse.streakDays} 天`,
      );
    }
    for (const lr of evergreen.lines) {
      const ps = evergreen.picks.filter((p) => p.line === lr.line);
      out.push('');
      if (!ps.length) {
        out.push(`${lr.line} 线：本次没有可取的题（perLine 要求 ${lr.wanted} 条）`);
        continue;
      }
      out.push(`${lr.line} 线 · ${ps[0].lineName}`);
      ps.forEach((p, i) => {
        out.push(`  ${i + 1}. ${p.topic} ${p.name}`);
        out.push(`     小主题组：${p.group || '（无）'}`);
        out.push(
          `     骨架 ${p.skeleton}（${SKELETON_NAMES[p.skeleton] || ''}） ｜ 开头 ${p.opening}（${OPENING_NAMES[p.opening] || ''}） ｜ 钩子 ${p.hook}（${HOOK_NAMES[p.hook] || ''}）`,
        );
        if (p.referenceTitles.length) {
          out.push(`     参考标题：${p.referenceTitles.map((t) => `「${t}」`).join('；')}`);
        }
        out.push(`     稿件路径：${date}/${p.line}-${p.topic}-<短名>.md（短名由写手定）`);
      });
    }
  }

  if (hot) {
    const cfgHot = (config && config.hot) || DEFAULT_CONFIG.hot;
    const reuse = (config && config.reuse) || DEFAULT_CONFIG.reuse;
    out.push('');
    if (!hot.picks.length) {
      out.push(`热点稿（H 线）：本次没有可取的类别（hot.perDay 要求 ${hot.wanted} 个）`);
    } else {
      out.push(
        `热点稿（H 线）：今天从「${cfgHot.categories[hot.start]}」起轮换，同一类别 ${cfgHot.categoryRepeatDays} 天内不重复`,
      );
      hot.picks.forEach((p, i) => {
        out.push(`  ${i + 1}. 类别：${p.category}`);
        out.push(`     ${hotReminder(reuse.topicDays)}`);
      });
    }
  }

  out.push('');
  out.push('追加到台账的行（每行执行一次：node scripts/ledger.mjs append --root "<轨道目录>" --row "<行>"）：');
  if (picks.length) {
    out.push('```');
    picks.forEach((p) => out.push(p.ledgerRow));
    out.push('```');
  } else {
    out.push('（无）');
  }

  if (warnings.length) {
    out.push('');
    out.push('提醒：');
    warnings.forEach((w) => out.push(`- ${w}`));
  }
  return out.join('\n');
}

// ---------- 命令行 ----------

/** 跑一次命令行；io 用来接管输出（测试用），返回退出码。 */
export function run(argv, io = {}) {
  const out = io.stdout || ((s) => process.stdout.write(`${s}\n`));
  const err = io.stderr || ((s) => process.stderr.write(`${s}\n`));
  const args = parseCliArgs(argv, { booleanKeys: ['json', 'help'] });
  const usage = (msg) => {
    err(msg);
    err(USAGE);
    return 2;
  };

  if (args.help) {
    out(USAGE);
    return 0;
  }
  const date = typeof args.date === 'string' ? args.date.trim() : '';
  if (!date) return usage('缺少 --date');
  if (!parseDate(date)) return usage(`--date 格式不对：${date}，应为 YYYY-MM-DD`);
  const lane = args.lane === undefined ? 'all' : String(args.lane).trim();
  if (!LANES.includes(lane)) return usage(`--lane 只能是 evergreen、hot 或 all，现在是「${lane}」`);

  let root = typeof args.root === 'string' ? args.root.trim() : '';
  if (!root) {
    root = findRoot(process.cwd());
    if (!root) return usage('找不到轨道目录（从当前目录向上没有 persona.md），请用 --root 指定');
  }

  let config;
  let topicsText = null;
  let ledgerText;
  try {
    config = loadConfig(root);
  } catch (e) {
    return usage(e.message);
  }
  const topicsPath = path.join(root, 'topics.md');
  const ledgerPath = path.join(root, 'ledger.md');
  try {
    if (lane !== 'hot') topicsText = readTextIfExists(topicsPath); // 热点稿不读选题库
    ledgerText = readTextIfExists(ledgerPath);
  } catch (e) {
    return usage(e.message);
  }
  if (lane !== 'hot' && topicsText === null) {
    return usage(`选题库不存在：${topicsPath}（请先运行 init.mjs 初始化轨道目录）`);
  }
  if (ledgerText === null) return usage(`台账不存在：${ledgerPath}（请先运行 init.mjs 初始化轨道目录）`);

  const { rows, warnings: ledgerWarnings } = parseLedger(ledgerText);
  let evergreen = null;
  let hot = null;
  try {
    if (lane !== 'hot') {
      evergreen = pickTopics({ topics: parseTopics(topicsText), rows, date, config });
    }
    if (lane !== 'evergreen') {
      hot = pickHot({ rows, date, config });
    }
  } catch (e) {
    return usage(e.message);
  }
  const picks = [...(evergreen ? evergreen.picks : []), ...(hot ? hot.picks : [])];
  const warnings = [...ledgerWarnings, ...(evergreen ? evergreen.warnings : []), ...(hot ? hot.warnings : [])];
  const short = Boolean((evergreen && evergreen.short) || (hot && hot.short));

  if (args.json) {
    out(JSON.stringify({ date, picks, warnings }, null, 2));
  } else {
    out(formatReport({ date, evergreen, hot, picks, warnings, root, config }));
  }
  return short ? 3 : 0;
}

if (isMain(import.meta.url)) {
  process.exitCode = run(process.argv.slice(2));
}
