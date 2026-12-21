#!/usr/bin/env node
/**
 * 常青稿与热点稿机检（确定性脚本，不含 AI 判断）。自包含：只用 Node 内置模块与同目录 lib/ 下的两个口径库。
 *
 * 用法：node lint.mjs <稿.md> [--root <轨道目录>] [--json]
 *   不带 --root 时，从稿件所在目录向上找，第一个含 persona.md 的目录即轨道目录；找不到退出码 2。
 *   轨道目录下的 config.json（可缺省）提供 titleMin / titleMax / bodyMin / bodyMax，机检以它为准；
 *   热点稿另读其中的 hot 段（freshDays / minFacts / categories）。
 * 退出码：0 无错误；1 有错误；2 用法或文件错误。只有错误影响 ok。
 *
 * 两种稿子（按 frontmatter 的 line 区分）：
 *   - 常青稿（A 或 B）：不联网、零外部事实，版本号 / 星数 / 百分比 / 价格 / 日期一律报错；
 *   - 热点稿（H）：取证与写作分离，主代理联网取证后写进同目录同名的事实卡 <稿名>.facts.json，
 *     写手不联网、只依据事实卡写；机检核对正文里的数字、版本、日期都能在事实卡里找到。
 *
 * 结构分三层：
 *   - 常量区：阈值、词表与正则集中放，每项配中文注释；
 *   - 纯函数区：frontmatter 解析、分段、数字识别与登记、calc 求值、事实卡校验与登记、各项文本检查，
 *     全部是「文本 → 问题列表」，不碰文件、不联网；
 *   - 文件层：findTrackRoot / loadConfig / loadContext / lintFile 与命令行。
 *
  * 检查范围有两种：
 *   - 「正文」：frontmatter 之后的原文（含表格、代码块）——标题、导流、外部事实、数字登记等；
 *   - 「叙述性正文」：正文里把代码块、表格、行内代码等长抹白后的文本（偏移量与正文一致）——去 AI 味各项。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { narrative, overlapMetrics } from './lib/text.mjs';
import { checkVariant } from './lib/platform.mjs';

// ===== 可由轨道目录 config.json 覆盖的篇幅参数（默认值与 templates/config.example.json 一致）=====
export const DEFAULT_CONFIG = { titleMin: 2, titleMax: 30, bodyMin: 1200, bodyMax: 2200 };
// ===== 热点稿参数（轨道目录 config.json 的 hot 段可覆盖；缺省值如下）=====
export const DEFAULT_HOT = { freshDays: 7, minFacts: 3, categories: ['AI 大模型热点', 'AI 编程工具', '开源仓库', '效率软件', '本地模型', 'AI 视频图片'] }; // freshDays：事实日期须落在稿件日期往前多少天内；minFacts：事实卡至少几条；categories：category 的允许取值（空数组表示不限制）

// ===== 阈值 =====
const DIGEST_MAX = 120; // 摘要最多字数
const PARA_WARN = 150; // 单段超过此字数给警告
const PARA_ERROR = 250; // 单段超过此字数给错误
const SELF_REPEAT_BODY8 = 0.3; // 与旧稿的正文 8-gram 重合率上限
const SELF_REPEAT_LCS = 40; // 与旧稿的最长公共连续片段上限
const DATE_DIR_RE = /^\d{4}-\d{2}-\d{2}$/; // 稿件（旧稿）所在目录名：YYYY-MM-DD，热点稿的稿件日期也取它
const REDLINE_REPORT_RE = /\.redline\.md$/i; // 盲测的人读报告（<稿名>.redline.md），会引用稿件原句，不算旧稿
const HOLLOW_ENDING_CHARS = 200; // 结尾多少字以内算「收束语」
const DASH_MAX = 3; // 破折号允许的最多次数，超过报错，1~3 次警告
const THREE_PART_MIN = 5; // 三项列举达到多少处给警告
const BOLD_MIN = 4; // 行内加粗达到多少处给警告
const ENDING_APHORISM_MAX = 60; // 最后一段不足多少字算「金句结尾」
const RHYTHM_LONG = 15; // 句子超过多少字算长句
const RHYTHM_SPREAD = 2; // 三句长度最大差值不超过多少算「节奏单一」

// ===== A. frontmatter 与结构 =====
const FRONT_REQUIRED = ['title', 'line', 'topic', 'skeleton', 'opening', 'hook', 'digest']; // 常青稿必填字段
const HOT_META = ['subject', 'category', 'heat']; // 热点稿必填字段（title 照旧必填；topic / skeleton / opening / hook / digest 不要求）
const HOT_META_HINT = { subject: '（主角：产品、模型、仓库或事件名）', category: '（类别，须在 config.hot.categories 里）', heat: '（热度证据一句话）' }; // 缺字段时报错里的提示
const seq = (prefix, n) => Array.from({ length: n }, (_, i) => `${prefix}${i + 1}`);
const FRONT_ENUMS = { line: ['A', 'B', 'H'], skeleton: seq('J', 6), opening: seq('K', 6), hook: seq('G', 6) }; // 枚举字段的合法取值

// ===== B. 标题 =====
const TITLE_CLICKBAIT_RE = /震惊|惊呆|炸了|炸锅|重磅|突发|刚刚|最新|史上|最强|第一|唯一|必看|速看|紧急|彻底|崩溃|完蛋|绝了|太狠了|不看后悔|99%|万人|亿人/g; // 标题党词，命中即错误
const TITLE_FACT_RES = [ // 标题里不允许出现的外部事实样式
  { kind: '年份', re: /(?<![\d.])20\d{2}(?![\d.])/g },
  { kind: '版本号', re: /\bv?\d+(?:\.\d+){1,3}\b/g },
  { kind: '百分比', re: /\d\s*[%％]/g },
  { kind: '价格', re: /[$￥¥]\s*\d|\d+\s*(元|美元|美金|块钱)/g },
  { kind: '倍数', re: /\d+\s*倍/g },
];

// ===== C. 平台违规与导向（以下均查正文）=====
const TIME_WORDS_RE = /最新|近日|日前|刚刚|今天|昨天|前天|本周|上周|本月|上个月|今年|去年|现阶段|目前|官宣|据媒体报道|据报道/g; // 时效词：常青稿不带时间指向
const DIVERSION_RE = /扫码|二维码|私信|加微信|回复.*领取|点个赞|点赞|转发|留言|公众号/g; // 导流硬词
const FOLLOW_GUIDE_RE = /关注我|点个关注|记得关注|关注作者|关注本号|关注.*(领取|获取|下载)|关注后/g; // 引导关注的句式（错误）
const FOLLOW_ANY_RE = /关注/g; // 其余「关注」只给警告
const COMMENT_GUIDE_RE = /评论区见|欢迎评论|留言评论/g; // 引导评论的句式（错误）；其余「评论」不报
const POLITICS_RE = /政策|政府|国家战略|中美|美国|出口管制|芯片禁令|台海|总统|领导人|两会|监管|商务部|工信部|发改委|外交|战争|制裁/g; // 时政敏感词
const FINANCE_JOBS_RE = /股价|股市|基金|理财|投资建议|融资|估值|市值|失业|裁员|就业形势|找工作难|淘汰潮|下岗/g; // 财经与就业敏感词
const MEDICAL_RE = /疾病诊断|诊断书|诊治|治疗|吃药|药效|疗效/g; // 医疗词（「问题诊断」「性能诊断」这类技术用法不报，所以不收单独的「诊断」）
const ABSOLUTE_RE = /100%|百分之百|永远|必定|必然|一定能|肯定能/g; // 绝对化表述
const NAMED_ENTITIES_RE = /OpenAI|ChatGPT|GPT|Claude|Anthropic|Gemini|谷歌|Google|微软|Microsoft|Meta|DeepSeek|通义|文心|豆包|Kimi|智谱|字节跳动|阿里|腾讯|华为|英伟达|NVIDIA/g; // 公司或产品名：只警告

// ===== D. 零外部事实（查正文）=====
const URL_RE = /https?:\/\/|www\.|\.com|\.cn/g; // 网址或域名
const VERSION_RE = /\bv?\d+(?:\.\d+){1,3}\b/g; // 版本号样式：小数点后必须紧跟数字
const PRICE_RE = /[$￥¥]\s*\d|\d+\s*(元|美元|美金|块钱)/g; // 价格
const STARS_RE = /\d+\s*(star|星|★)|star\s*\d/gi; // 星标数（不区分大小写）
const PERCENT_RE = /\d\s*[%％]/g; // 百分比
const DATE_YEAR_RE = /(?<![\d.])20\d{2}(?![\d.])\s*年/g; // 年份（persona 白名单里的年份除外）
const DATE_MD_RE = /(?<!\d)\d{1,2}\s*月\s*\d{1,2}\s*日(?!\d)/g; // 月日
const DATE_ISO_RE = /(?<!\d)\d{4}-\d{2}-\d{2}(?!\d)/g; // ISO 日期
const MULTIPLE_CLAIM_RE = /(快|慢|高|低|提升|降低|节省|省|多|少|翻|涨|降)了?\s*[\d一二三四五六七八九十两]+(?:\.\d+)?\s*(倍|成)/g; // 倍数或成数宣称
const IMAGE_RE = /!\[[^\]]*\]\([^)]*\)|<img\b/g; // 图片语法（本轨道不配图，封面在头条后台选）
// 热点稿事实卡：每条的必填字段、url 协议、text 里认的日期写法（都归一化成「M月D日」与「YYYY年M月D日」）
const FACTS_FIELDS = ['text', 'url', 'site', 'date', 'kind']; // 每条事实的必填字段
const HTTPS_RE = /^https:\/\//i; // url 必须 https
const FACT_YMD_RE = /(?<![\d.])(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日(?!\d)/g; // 事实 text 里的「YYYY 年 M 月 D 日」
const FACT_MD_RE = /(?<![\d.])(\d{1,2})\s*月\s*(\d{1,2})\s*日(?!\d)/g; // 事实 text 里的「M 月 D 日」
const FACT_YEAR_RE = /(?<![\d.-])(20\d{2})(?![\d.-])/g; // 事实 text 里单独出现的 20xx 年份（带不带「年」都认；ISO 日期里的年份另算）
const DAY_MS = 86400000; // 一天的毫秒数（算时效窗口用）

// ===== 数字登记 =====
export const BUILTIN_NUMBERS = [ // 内置通识常数（与 references/rules.md 第 3 节一致）：10 以内的计数 + 下面这些
  ...Array.from({ length: 11 }, (_, i) => i),
  12, 16, 24, 30, 31, 32, 60, 64, 100, 128, 256, 365, 512, 1000, 1024, 3600, 10000, 86400, 100000, 1000000, 100000000,
];
const MAG_UNITS = { 万: 1e4, 亿: 1e8, 万亿: 1e12, '': 1 }; // 阿拉伯数字后的量级后缀
const CN_MAG_UNITS = { 万: 1e4, 亿: 1e8, 成: 0.1, 倍: 1 }; // 中文量级写法的后缀
const CN_DIGITS = { 零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 }; // 中文数字
const CN_SMALL_UNITS = { 十: 10, 百: 100, 千: 1000 }; // 中文数字的位
const ARABIC_NUMBER_RE = /(\d+(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?)(\s*)(万亿|万|亿)?/g; // 阿拉伯数字：可选小数，可带 万/亿/万亿
const CN_NUMBER_RE = /([零一二三四五六七八九十百千两]+|上)(亿|万|成|倍)/g; // 中文数字只认量级写法：千亿、上亿、三成、五倍
const ARABIC_FULL_RE = /^(\d+(?:,\d{3})*(?:\.\d+)?)(万亿|万|亿)?$/; // 整段文本就是一个数（persona 行、calc 右边）
const CALC_ALLOWED_RE = /^[\d\s+\-*/×÷()]+$/; // calc 等号左边允许的字符

// ===== E. 自我重复与文风 =====
const AI_FLAVOR_ERROR_RE = /首先，|其次，|最后，|综上所述|总的来说|值得注意的是|在这个.{0,10}的时代|让我们一起|不难发现|毋庸置疑|可谓|前所未有/g; // AI 味词（错误）；赋能/抓手 归 BANNED_WORDS，革命性/颠覆式 归 HYPE
const SENTENCE_SPLIT_RE = /[^。！？!?；;]+[。！？!?；;]?/g; // 切句：按中英文句末标点
const SENT_LEAD_NOISE_RE = /^[\s>*_`~#+"'「『“《（(【\[·•-]+|^\d{1,2}[.、)]\s*/; // 句首的 Markdown 标记、引号、列表序号（比较开头两字时忽略）
const LINE_MARK_RE = /^\s*(?:#{1,6}\s+|>\s?|[-*+]\s+|\d{1,2}[.、)]\s+)/; // 行首的标题、引用、列表标记

// ===== F. 去 AI 味（均查叙述性正文；口径对齐本号公众号 lint 与 humanizer-zh）=====
const BANNED_WORDS_RE = /综上|值得注意的是|赋能|抓手|闭环|深度解析|一文读懂|重磅|最佳样本|活教材|一文讲清|保姆级|纯干货/g; // 本号禁词：错误
const HYPE_RE = /革命性|颠覆性|颠覆式|史诗级|最强|碾压|封神|神器|秒杀|王炸|炸裂|杀疯了|无敌|完爆|闭眼入|无脑冲/g; // 夸大宣称词：错误
const FAKE_ATTRIBUTION_RE = /专家认为|专家表示|专家指出|研究表明|研究显示|数据显示|行业报告|报告显示|业内人士|观察者认为|有观点认为|普遍认为|众所周知|据我所知|据了解/g; // 模糊归因：错误
const AI_VOCAB_RE = /此外|至关重要|极其重要|不可或缺|深入探讨|彰显|凸显|标志着|关键时刻|发挥着.{0,4}作用|深刻的|不断演变|格局|宝贵的|充满活力|致力于|开创性|无缝|卓越|令人惊叹|叹为观止|史无前例|底层逻辑|助力|全方位|多维度|一站式/g; // AI 词汇：错误（含原 AI_FLAVOR_WORDS 警告里并入的五个词）
const NEGATION_PARALLEL_RE = /不仅.{1,20}(而且|还|更是)|这不?仅仅是|并非只是|与其说.{1,12}不如说/g; // 否定式排比：错误
const HOLLOW_ENDING_RE = /总之|总而言之|综上所述|归根结底|总的来说|未来可期|拭目以待|值得期待|大有可为|让我们一起|相信.{1,12}(会|将)/g; // 空洞收束语：只在结尾 200 字内查，错误
const SEMICOLON_RE = /；/g; // 中文分号：本号纪律句末不用分号，错误
const CHAT_RESIDUE_RE = /好问题|您说得完全正确|希望对您有帮助|希望这对您有帮助|请告诉我|如果需要我可以/g; // 聊天残留：错误
const DASH_RE = /——|—/g; // 破折号：1~3 次警告，超过 3 次错误
const THREE_PART_RE = new RegExp('(?<![\\p{L}\\p{N}、])([\\p{L}\\p{N}]+)、([\\p{L}\\p{N}]+)、([\\p{L}\\p{N}]+)(?!、)', 'gu'); // 顿号连接、恰好三项的列举（A、B、C）：前一项不能还是顿号或汉字数字，后一项不能还是顿号，四项及以上不算
const BOLD_SPAN_RE = /\*\*[^*\n]+?\*\*/g; // 一处加粗
const BOLD_SUBHEAD_RE = /^\*\*[^*\n]+\*\*$/; // 单独成行的加粗短句（当小标题用，不计入加粗过多）
const COLON_LIST_ITEM_RE = /^\s*(?:[-*+]|\d{1,2}[.、)])\s+\*\*[^*\n]+?[：:]\*\*/; // 列表项以「**……：**」开头
const FALSE_RANGE_RE = /从.{2,10}到.{2,10}/g; // 虚假范围：警告
const OVERQUALIFY_RE = /在某种程度上|某种意义上|从某种角度/g; // 过度限定：错误
const ENDING_APHORISM_RE = /不是.{1,10}[，。]|而是|比任何/g; // 结尾疑似定位金句：警告

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const USAGE = [
  '用法：node lint.mjs <稿.md> [--root <轨道目录>] [--json]',
  '  --root <轨道目录>  轨道目录（读 persona.md、config.json 与 YYYY-MM-DD 子目录里的旧稿）；缺省时从稿件所在目录向上找第一个含 persona.md 的目录',
  '  --json             输出机读 JSON：{ ok, errors, warnings, stats }',
  '  --help             显示本用法',
  '热点稿（frontmatter 的 line 为 H）：旁边须有同名事实卡 <稿名>.facts.json，正文里的数字、版本、日期都要能在事实卡里找到；config.json 的 hot 段可调时效天数、最少条数与类别',
  '退出码：0 无错误；1 有错误；2 用法或文件错误',
].join('\n');

// ===== 基础工具 =====
const cpLength = s => Array.from(String(s ?? '')).length; // 按码位计字符数
const numEq = (a, b) => Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a), Math.abs(b)); // 数值相等（容忍浮点误差）
const numKey = v => v.toPrecision(12); // 数值 → 登记表键（0.1*3 与 0.3 落到同一个键）
const normNum = v => Number(v.toPrecision(12)); // 归一浮点误差（三成 = 3*0.1 算出来是 0.30000000000000004）
const normalizeText = s => String(s ?? '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n'); // 去 BOM，统一 LF
const blankOut = s => s.replace(/[^\n]/g, ' '); // 等长抹白：每个非换行字符换成空格，偏移量不变

/** 用正则找出全部命中（每次新建正则，避免全局正则的 lastIndex 状态串扰）。 */
function findHits(re, text) {
  const out = [];
  const r = new RegExp(re.source, re.flags);
  let m;
  while ((m = r.exec(text)) !== null) {
    if (m[0] === '') { r.lastIndex += 1; continue; }
    out.push({ raw: m[0], index: m.index, end: m.index + m[0].length, groups: m.slice(1) });
  }
  return out;
}

/** 命中处的上下文片段：所在行内向前后各取 radius 字，截断处加「…」。 */
function snippet(text, start, end, radius = 14) {
  const lineStart = text.lastIndexOf('\n', start - 1) + 1;
  let lineEnd = text.indexOf('\n', end);
  if (lineEnd === -1) lineEnd = text.length;
  let s = lineStart;
  let e = lineEnd;
  if (start - s > radius) s = start - radius;
  if (e - end > radius) e = end + radius;
  const mid = text.slice(s, e).trim();
  return `${s > lineStart ? '…' : ''}${mid}${e < lineEnd ? '…' : ''}`;
}

/** 两个命中区间是否重叠。 */
const overlaps = (a, b) => a.index < b.end && b.index < a.end;

class UsageError extends Error {}
class TrackRootError extends Error {}
class ConfigError extends Error {}

// ===== frontmatter 解析 =====
/** 解析每行 `key: value` 的 frontmatter；返回 { hasFront, meta, body }。 */
export function parseFrontmatter(text) {
  const t = normalizeText(text);
  const m = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(t);
  if (!m) return { hasFront: false, meta: {}, body: t, raw: '' };
  const meta = {};
  for (const line of m[1].split('\n')) {
    const kv = /^([A-Za-z_][A-Za-z0-9_-]*)\s*:\s*(.*)$/.exec(line);
    if (!kv) continue;
    let val = kv[2].trim();
    const q = /^(["'“「‘])(.*)\1$/.exec(val); // 去掉成对包裹的引号
    if (q) val = q[2];
    meta[kv[1]] = val;
  }
  return { hasFront: true, meta, body: t.slice(m[0].length), raw: m[1] };
}

// ===== 分段 =====
/** 正文按空行分段；围栏代码块整体算一段。返回 [{ start, end, text, code, table, heading }]。 */
export function splitBlocks(body) {
  const lines = body.split('\n');
  const offsets = [];
  let off = 0;
  for (const l of lines) { offsets.push(off); off += l.length + 1; }
  const blocks = [];
  let cur = null;
  let inFence = false;
  const close = () => {
    if (!cur) return;
    blocks.push({
      start: offsets[cur.first],
      end: offsets[cur.last] + lines[cur.last].length,
      text: lines.slice(cur.first, cur.last + 1).join('\n'),
      code: cur.code,
      table: /^\s*\|/.test(lines[cur.first]),
      heading: /^#{1,6}\s/.test(lines[cur.first]),
    });
    cur = null;
  };
  for (let i = 0; i < lines.length; i += 1) {
    const l = lines[i];
    const isFence = /^\s*(```|~~~)/.test(l);
    if (inFence) { cur.last = i; if (isFence) inFence = false; continue; }
    if (isFence) { cur = cur ? { ...cur, last: i, code: true } : { first: i, last: i, code: true }; inFence = true; continue; }
    if (l.trim() === '') { close(); continue; }
    cur = cur ? { ...cur, last: i } : { first: i, last: i, code: false };
  }
  close();
  return blocks;
}

/** 正文偏移量落在第几块（0 基）。 */
function blockIndexAt(blocks, index) {
  let lo = 0;
  let hi = blocks.length - 1;
  let ans = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (blocks[mid].start <= index) { ans = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return ans;
}

/** 叙述性正文：把代码块、表格段、行内代码等长抹白，偏移量与正文一致。 */
export function buildProse(body, blocks) {
  let t = body;
  for (const b of [...blocks].reverse()) {
    if (b.code || b.table) t = t.slice(0, b.start) + blankOut(b.text) + t.slice(b.end);
  }
  return t.replace(/`[^`\n]*`/g, m => blankOut(m));
}

/** 段落字数：去掉图片、链接语法、行内代码反引号与行首 Markdown 标记后，不含空白的码位数。 */
function paragraphLength(text) {
  const t = text
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/`([^`]*)`/g, '$1')
    .split('\n')
    .map(l => l.replace(LINE_MARK_RE, ''))
    .join('\n');
  return cpLength(t.replace(/\s+/g, ''));
}

/** 切句：返回去掉首尾空白、去掉句末标点的句子。 */
function splitSentences(text) {
  return (text.match(SENTENCE_SPLIT_RE) || []).map(s => s.trim().replace(/[。！？!?；;]+$/, '').trim()).filter(Boolean);
}

/** 句子开头两个字（忽略句首标记）。 */
function sentenceHead(s) {
  const t = s.replace(SENT_LEAD_NOISE_RE, '').replace(SENT_LEAD_NOISE_RE, '');
  return Array.from(t.trim()).slice(0, 2).join('');
}

/** 句子字数：不含空白、不含句末标点的码位数。 */
const sentenceLength = s => cpLength(s.replace(/\s+/g, ''));

// ===== 数字识别与登记 =====
/** 中文数字（一千以内、不含「万」位的写法）转数值；「千」单独出现按一千算，不合法返回 NaN。 */
export function cnToInt(s) {
  let section = 0;
  let num = 0;
  for (const ch of s) {
    if (ch in CN_DIGITS) {
      if (num !== 0) return NaN; // 「二三」这类连写不是量级写法
      num = CN_DIGITS[ch];
    } else if (ch in CN_SMALL_UNITS) {
      section += (num || 1) * CN_SMALL_UNITS[ch];
      num = 0;
    } else {
      return NaN;
    }
  }
  return section + num;
}

/** 把「42」「千亿」「20亿」「1.5万」这类写法换算成数值；解析不了返回 NaN。 */
export function parseQuantity(raw) {
  const t = String(raw ?? '').replace(/\s+/g, '');
  if (!t) return NaN;
  let m = ARABIC_FULL_RE.exec(t);
  if (m) return normNum(parseFloat(m[1].replace(/,/g, '')) * MAG_UNITS[m[2] || '']);
  m = /^([零一二三四五六七八九十百千两]+)(亿|万|成|倍)$/.exec(t);
  if (m) return normNum(cnToInt(m[1]) * CN_MAG_UNITS[m[2]]);
  if (/^上[亿万]$/.test(t)) return CN_MAG_UNITS[t[1]];
  return NaN;
}

/** 从正文里识别数字：阿拉伯数字（可带万/亿/万亿）与中文量级写法（千亿、上亿、三成、五倍）。 */
export function extractNumbers(text) {
  const out = [];
  for (const h of findHits(ARABIC_NUMBER_RE, text)) {
    const mag = h.groups[2] || '';
    const value = normNum(parseFloat(h.groups[0].replace(/,/g, '')) * MAG_UNITS[mag]);
    out.push({ raw: h.raw.trim(), value, index: h.index, end: h.end, kind: 'arabic' });
  }
  for (const h of findHits(CN_NUMBER_RE, text)) {
    const [num, unit] = h.groups;
    if (num === '上' && !(unit === '亿' || unit === '万')) continue; // 「上」只认上亿、上万
    const base = num === '上' ? 1 : cnToInt(num);
    out.push({ raw: h.raw, value: normNum(base * CN_MAG_UNITS[unit]), index: h.index, end: h.end, kind: 'cn' });
  }
  return out.sort((a, b) => a.index - b.index);
}

/** persona.md 里 ```numbers 代码块的每一行 → [{ raw, value }]；行尾允许 # 或 // 注释。 */
export function parsePersonaNumbers(personaText) {
  const out = [];
  for (const block of findHits(/```numbers\s*\n([\s\S]*?)```/g, String(personaText ?? ''))) {
    for (const line of block.groups[0].split('\n')) {
      const t = line.replace(/(#|\/\/).*$/, '').trim();
      if (!t) continue;
      const value = parseQuantity(t);
      if (Number.isFinite(value)) out.push({ raw: t, value });
    }
  }
  return out;
}

/** 登记表：数值键 → { value, source, raw }。来源先到先得：内置常数 > persona 白名单 > 事实卡数字 > 稿件 calc。 */
export function buildRegistry(personaNumbers = [], calcValues = [], factsNumbers = []) {
  const reg = new Map();
  for (const n of BUILTIN_NUMBERS) reg.set(numKey(n), { value: n, source: 'builtin', raw: String(n) });
  for (const p of personaNumbers) if (!reg.has(numKey(p.value))) reg.set(numKey(p.value), { value: p.value, source: 'persona', raw: p.raw });
  for (const f of factsNumbers) if (!reg.has(numKey(f.value))) reg.set(numKey(f.value), { value: f.value, source: 'facts', raw: f.raw });
  for (const v of calcValues) if (!reg.has(numKey(v))) reg.set(numKey(v), { value: v, source: 'calc', raw: String(v) });
  return reg;
}

// ===== 热点稿：事实卡（纯函数：事实卡 JSON 字符串 → 校验错误与登记来源，不碰文件）=====
/** 「YYYY-MM-DD」→ { y, m, d }；不是这个格式、或不是真实日期（2 月 30 日、13 月）返回 null。 */
export function parseIsoDate(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s ?? '').trim());
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return null;
  return { y, m: mo, d };
}

const mdForm = (m, d) => `${m}月${d}日`; // 日期归一化写法一：M月D日（去空格、不补零）
const ymdForm = (y, m, d) => `${y}年${m}月${d}日`; // 日期归一化写法二：YYYY年M月D日
const isoForm = (y, m, d) => `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`; // 还原成 YYYY-MM-DD（报错与算窗口用）

/** 从一段文本里找出全部日期与年份：年月日、月日、ISO 三种写法都归一化成「M月D日」与「YYYY年M月D日」（只有月日时没有后者）；月或日越界的不收。 */
export function collectDates(text) {
  const dates = new Set();
  const years = new Set();
  const t = String(text ?? '');
  const validMd = (m, d) => m >= 1 && m <= 12 && d >= 1 && d <= 31;
  for (const h of findHits(FACT_YMD_RE, t)) {
    const [y, m, d] = h.groups.map(Number);
    years.add(y);
    if (validMd(m, d)) { dates.add(mdForm(m, d)); dates.add(ymdForm(y, m, d)); }
  }
  for (const h of findHits(FACT_MD_RE, t)) {
    const [m, d] = h.groups.map(Number);
    if (validMd(m, d)) dates.add(mdForm(m, d));
  }
  for (const h of findHits(DATE_ISO_RE, t)) {
    const p = parseIsoDate(h.raw);
    if (!p) continue;
    years.add(p.y);
    dates.add(mdForm(p.m, p.d));
    dates.add(ymdForm(p.y, p.m, p.d));
  }
  for (const h of findHits(FACT_YEAR_RE, t)) years.add(Number(h.groups[0]));
  return { dates, years };
}

/**
 * 版本串是否出现在事实卡正文里：两边都去空格、不区分大小写、去掉前导 v；
 * 事实卡里该串的前后不能还是数字或小数点（正文写 2.0、事实卡是 2.0.1，不算找到）。factsTextNorm 须是去空格、小写后的文本。
 */
export function versionInFacts(version, factsTextNorm) {
  const v = String(version ?? '').replace(/\s+/g, '').toLowerCase().replace(/^v/, '');
  if (!v) return false;
  const hay = String(factsTextNorm ?? '');
  let from = 0;
  for (;;) {
    const i = hay.indexOf(v, from);
    if (i === -1) return false;
    const before = hay[i - 1] ?? '';
    const after = hay[i + v.length] ?? '';
    if (!/[\d.]/.test(before) && !/[\d.]/.test(after)) return true;
    from = i + 1;
  }
}

/** 空的事实卡登记来源（常青稿、或事实卡读不出时用）。 */
const emptyFacts = () => ({ errors: [], parsed: false, count: 0, numbers: [], numKeys: new Set(), dates: new Set(), years: new Set(), dateIsos: [], latest: null, textNorm: '' });

/**
 * 校验事实卡并整理成登记来源。事实卡文件不存在不在这里报（lintText 报 FACTS_MISSING）。
 * 每条须有 text / url / site / date / kind，url 以 https:// 开头，date 为 YYYY-MM-DD 的真实日期，kind 为 official；重复 url、重复 id 都不算错。
 * @param {string} factsRaw 事实卡文件原文（JSON 数组）
 * @returns {{ errors: Array<{ code: string, message: string }>, parsed: boolean, count: number, numbers: Array<{ raw: string, value: number }>, numKeys: Set<string>,
 *   dates: Set<string>, years: Set<number>, dateIsos: string[], latest: string|null, textNorm: string }}
 *   parsed：JSON 解析成了数组；count：条数；numbers / numKeys：text 与 date 字段里的数字（与正文同一套抽取函数）；
 *   dates / years：归一化后的日期与年份；dateIsos / latest：date 字段的有效日期与其中最新一条；textNorm：去空格、小写的全部 text（版本串比对用）
 */
export function checkFacts(factsRaw) {
  const out = emptyFacts();
  const errors = out.errors;
  let list;
  try {
    list = JSON.parse(String(factsRaw).replace(/^\uFEFF/, ''));
  } catch (err) {
    errors.push({ code: 'FACTS_INVALID_JSON', message: `事实卡不是合法 JSON：${err.message}` });
    return out;
  }
  if (!Array.isArray(list)) {
    errors.push({ code: 'FACTS_INVALID_JSON', message: '事实卡必须是一个 JSON 数组，每一项形如 { "id", "text", "url", "site", "date", "kind" }' });
    return out;
  }
  out.parsed = true;
  out.count = list.length;
  const texts = [];
  list.forEach((item, i) => {
    const label = `事实卡第 ${i + 1} 条`;
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      errors.push({ code: 'FACTS_ENTRY_INVALID', message: `${label}不是 JSON 对象` });
      return;
    }
    const problems = [];
    for (const k of FACTS_FIELDS) if (typeof item[k] !== 'string' || !item[k].trim()) problems.push(`缺 ${k}`);
    const url = typeof item.url === 'string' ? item.url.trim() : '';
    if (url && !HTTPS_RE.test(url)) problems.push(`url「${url}」不是 https:// 开头`);
    const dateRaw = typeof item.date === 'string' ? item.date.trim() : '';
    const iso = dateRaw ? parseIsoDate(dateRaw) : null;
    if (dateRaw && !iso) problems.push(`date「${dateRaw}」不是 YYYY-MM-DD 格式的有效日期`);
    if (problems.length) errors.push({ code: 'FACTS_ENTRY_INVALID', message: `${label}：${problems.join('；')}` });
    const kind = typeof item.kind === 'string' ? item.kind.trim() : '';
    if (kind && kind !== 'official') errors.push({ code: 'FACTS_NOT_OFFICIAL', message: `${label}的 kind 是「${kind}」，这条轨道只认一手来源（kind 必须是 official）` });
    // 登记来源：text 里的数字与日期；date 字段里的数字与日期
    const text = typeof item.text === 'string' ? item.text : '';
    texts.push(text);
    for (const n of extractNumbers(text)) out.numbers.push({ raw: n.raw, value: n.value });
    if (iso) {
      out.numbers.push({ raw: dateRaw, value: iso.y }, { raw: dateRaw, value: iso.m }, { raw: dateRaw, value: iso.d });
      out.dates.add(mdForm(iso.m, iso.d));
      out.dates.add(ymdForm(iso.y, iso.m, iso.d));
      out.years.add(iso.y);
      out.dateIsos.push(isoForm(iso.y, iso.m, iso.d));
    }
    const found = collectDates(text);
    for (const d of found.dates) out.dates.add(d);
    for (const y of found.years) out.years.add(y);
  });
  out.dateIsos.sort();
  out.latest = out.dateIsos.length ? out.dateIsos[out.dateIsos.length - 1] : null;
  out.textNorm = texts.join('\n').replace(/\s+/g, '').toLowerCase();
  out.numKeys = new Set(out.numbers.map(n => numKey(n.value)));
  return out;
}

/** 稿件日期：稿件所在目录名是 YYYY-MM-DD 就用它，否则取今天（fallback 为 true，报错消息里要注明）。 */
export function articleDate(filePath, today) {
  const dir = filePath ? path.basename(path.dirname(filePath)) : '';
  if (DATE_DIR_RE.test(dir)) return { iso: dir, fallback: false };
  return { iso: today, fallback: true };
}

function localIso(d) {
  return isoForm(d.getFullYear(), d.getMonth() + 1, d.getDate());
}

/** 时效：至少一条事实的 date 落在「稿件日期往前 freshDays 天到稿件日期」内算新鲜（两端都含；晚于稿件日期的不算）。 */
export function factsFreshness(dateIsos, articleIso, freshDays) {
  const latest = dateIsos.length ? [...dateIsos].sort().pop() : null;
  const end = parseIsoDate(articleIso);
  if (!end) return { ok: false, latest, windowStart: '', windowEnd: String(articleIso ?? '') };
  const endMs = Date.UTC(end.y, end.m - 1, end.d);
  const startMs = endMs - freshDays * DAY_MS;
  const s = new Date(startMs);
  const ok = dateIsos.some(iso => {
    const p = parseIsoDate(iso);
    if (!p) return false;
    const ms = Date.UTC(p.y, p.m - 1, p.d);
    return ms >= startMs && ms <= endMs;
  });
  return { ok, latest, windowStart: isoForm(s.getUTCFullYear(), s.getUTCMonth() + 1, s.getUTCDate()), windowEnd: isoForm(end.y, end.m, end.d) };
}

// ===== calc 求值（小型递归下降，不用 eval / new Function）=====
class CalcError extends Error {}

/**
 * 计算只含数字、小括号、+ - * / × ÷ 的算式。
 * @returns {{ value: number, operands: number[] }} value 为结果，operands 为算式里出现的全部数字字面量（按出现顺序）
 * @throws {CalcError} 算式不合法
 */
export function evalCalcDetail(expr) {
  if (typeof expr !== 'string' || !expr.trim()) throw new CalcError('等号左边为空');
  if (!CALC_ALLOWED_RE.test(expr)) throw new CalcError('等号左边只允许数字、小括号、+ - * / × ÷ 和空白');
  const src = expr.replace(/×/g, '*').replace(/÷/g, '/');
  const operands = [];
  let pos = 0;
  const skipWs = () => { while (pos < src.length && /\s/.test(src[pos])) pos += 1; };
  const peek = () => { skipWs(); return src[pos]; };
  function parseExpr() {
    let v = parseTerm();
    for (;;) {
      const op = peek();
      if (op !== '+' && op !== '-') return v;
      pos += 1;
      const r = parseTerm();
      v = op === '+' ? v + r : v - r;
    }
  }
  function parseTerm() {
    let v = parseFactor();
    for (;;) {
      const op = peek();
      if (op !== '*' && op !== '/') return v;
      pos += 1;
      const r = parseFactor();
      if (op === '/' && r === 0) throw new CalcError('除数为零');
      v = op === '*' ? v * r : v / r;
    }
  }
  function parseFactor() {
    const c = peek();
    if (c === '-') { pos += 1; return -parseFactor(); }
    if (c === '+') { pos += 1; return parseFactor(); }
    if (c === '(') {
      pos += 1;
      const v = parseExpr();
      if (peek() !== ')') throw new CalcError('括号不配对');
      pos += 1;
      return v;
    }
    skipWs();
    const m = /^\d+(?:\.\d+)?/.exec(src.slice(pos));
    if (!m) throw new CalcError(`无法识别的字符「${c ?? '行尾'}」`);
    pos += m[0].length;
    const n = parseFloat(m[0]);
    operands.push(n);
    return n;
  }
  const value = parseExpr();
  skipWs();
  if (pos !== src.length) throw new CalcError('算式后有多余内容');
  if (!Number.isFinite(value)) throw new CalcError('结果不是有限数');
  return { value: normNum(value), operands: operands.map(normNum) };
}

/** 只取算式结果（evalCalcDetail 的简写）。 */
export function evalCalc(expr) {
  return evalCalcDetail(expr).value;
}

/**
 * 校验 frontmatter 的 calc（JSON 数组字符串，如 ["1000-600=400"]）。
 * 一条等式成立时，等式里出现的所有数字（左边的操作数与右边的结果）都登记；
 * 等式不成立报 CALC_MISMATCH；语法不合法报 CALC_SYNTAX。
 * @returns {{ errors: Array<{ code: string, message: string }>, values: number[] }}
 */
export function checkCalc(calcRaw) {
  const errors = [];
  const values = [];
  if (calcRaw === undefined || !String(calcRaw).trim()) return { errors, values };
  const syntax = message => errors.push({ code: 'CALC_SYNTAX', message });
  let list;
  try {
    list = JSON.parse(calcRaw);
  } catch {
    syntax(`frontmatter 的 calc「${calcRaw}」不是合法的 JSON 数组字符串，应写成 ["1000-600=400"]`);
    return { errors, values };
  }
  if (!Array.isArray(list)) {
    syntax('frontmatter 的 calc 必须是 JSON 数组，应写成 ["1000-600=400"]');
    return { errors, values };
  }
  list.forEach((item, i) => {
    const label = `frontmatter calc 第 ${i + 1} 项`;
    if (typeof item !== 'string') { syntax(`${label}不是字符串`); return; }
    const eq = item.indexOf('=');
    if (eq === -1) { syntax(`${label}「${item}」语法不合法：缺少等号，应写成 左边=右边`); return; }
    const lhs = item.slice(0, eq).trim();
    const rhs = item.slice(eq + 1).trim();
    let left;
    try {
      left = evalCalcDetail(lhs);
    } catch (err) {
      syntax(`${label}「${item}」语法不合法：${err.message}`);
      return;
    }
    const right = parseQuantity(rhs);
    if (!Number.isFinite(right)) { syntax(`${label}「${item}」语法不合法：等号右边必须是数字（可带万、亿）`); return; }
    if (!numEq(left.value, right)) {
      errors.push({ code: 'CALC_MISMATCH', message: `${label}「${item}」两边不等：左边算得 ${left.value}，右边写的是 ${right}` });
      return;
    }
    for (const v of [...left.operands, right]) if (!values.some(x => numEq(x, v))) values.push(v);
  });
  return { errors, values };
}

/**
 * 正文中每个数字都必须能登记。
 * @param {Array<[number, number]>} mask 已由 DATE 规则处理的区间，其中的数字不再重复报
 * @param {string} [hint] 报错消息末尾追加的登记途径提示（热点稿提示写进事实卡）
 * @returns {{ errors: Array, numbers: Array }} numbers 按原文分组，带段号、是否登记、登记来源
 */
export function checkNumbers(body, { blocks, registry, mask = [], hint = '' }) {
  const groups = new Map();
  for (const n of extractNumbers(body)) {
    if (mask.some(([s, e]) => n.index >= s && n.index < e)) continue;
    if (/^20\d{2}$/.test(n.raw) && /^\s*年/.test(body.slice(n.end))) continue; // 年份交给 DATE 规则
    const hit = registry.get(numKey(n.value));
    const g = groups.get(n.raw) || { raw: n.raw, value: n.value, paragraphs: new Set(), registered: Boolean(hit), source: hit ? hit.source : '' };
    g.paragraphs.add(blockIndexAt(blocks, n.index) + 1);
    groups.set(n.raw, g);
  }
  const errors = [];
  const numbers = [];
  for (const g of groups.values()) {
    const paragraphs = [...g.paragraphs].sort((a, b) => a - b);
    numbers.push({ raw: g.raw, value: g.value, paragraphs, registered: g.registered, source: g.source });
    if (!g.registered) {
      errors.push({
        code: 'UNREGISTERED_NUMBER',
        message: `第 ${paragraphs.join('、')} 段出现未登记数字「${g.raw}」：删掉，或登记到 persona.md 的 numbers 块 / 稿件 frontmatter 的 calc${hint}`,
      });
    }
  }
  return { errors, numbers };
}

// ===== 去 AI 味：需要段级/行级结构的几项（纯函数，输入为叙述性正文与其分段）=====
/**
 * @param {string} prose 叙述性正文（代码块、表格已抹白，偏移量与正文一致）
 * @param {Array} blocks splitBlocks 的结果
 * @returns {{ errors: Array, warnings: Array }}
 */
export function styleStructureFindings(prose, blocks) {
  const errors = [];
  const warnings = [];
  const proseBlocks = blocks.map((b, i) => ({ ...b, no: i + 1, prose: prose.slice(b.start, b.end) })).filter(b => !b.code && !b.table && b.prose.trim());

  // 加粗：单独成行的加粗短句当小标题用，不计；其余行里的加粗累计达到 BOLD_MIN 处给警告
  let boldCount = 0;
  const boldParas = new Set();
  // 列表项以「**……：**」开头：按段汇总
  const colonItems = new Map();
  for (const b of proseBlocks) {
    let items = 0;
    for (const line of b.prose.split('\n')) {
      const core = line.replace(LINE_MARK_RE, '').trim();
      if (COLON_LIST_ITEM_RE.test(line)) items += 1;
      if (!BOLD_SUBHEAD_RE.test(core)) {
        for (const h of findHits(BOLD_SPAN_RE, line)) {
          boldCount += 1;
          boldParas.add(b.no);
        }
      }
    }
    if (items) colonItems.set(b.no, items);
  }
  if (boldCount >= BOLD_MIN) {
    warnings.push({ code: 'BOLD_IN_PARAGRAPH', severity: 'warning', message: `第 ${[...boldParas].sort((a, b) => a - b).join('、')} 段的行内加粗共 ${boldCount} 处，达到 ${BOLD_MIN} 处，AI 味重：去掉加粗，或把要点提成单独成行的小标题` });
  }
  for (const [no, items] of colonItems) {
    warnings.push({ code: 'COLON_LIST_ITEM', severity: 'warning', message: `第 ${no} 段有 ${items} 个列表项以「**……：**」开头，是典型的 AI 内联标题列表：改成连贯段落，或去掉加粗` });
  }

  // 三项列举：顿号连接、恰好三项，达到 THREE_PART_MIN 处给警告
  const triples = findHits(THREE_PART_RE, prose);
  if (triples.length >= THREE_PART_MIN) {
    const paras = [...new Set(triples.map(h => blockIndexAt(blocks, h.index) + 1))].sort((a, b) => a - b);
    const sample = triples.slice(0, 3).map(h => h.raw).join('」「');
    warnings.push({ code: 'THREE_PART_LIST', severity: 'warning', message: `第 ${paras.join('、')} 段共 ${triples.length} 处三项列举（如「${sample}」）：三段式列举偏多，改成两项或四项` });
  }

  // 破折号：1~3 次警告，超过 3 次错误
  const dashes = findHits(DASH_RE, prose).length;
  if (dashes > DASH_MAX) errors.push({ code: 'DASH_OVERUSE', severity: 'error', message: `叙述性正文出现破折号 ${dashes} 次，超过 ${DASH_MAX} 次：改成逗号或句号` });
  else if (dashes > 0) warnings.push({ code: 'DASH', severity: 'warning', message: `叙述性正文出现破折号 ${dashes} 次：建议改成逗号或句号` });

  // 句子节奏：连续三句长度相差不超过 RHYTHM_SPREAD 字且每句都超过 RHYTHM_LONG 字
  for (const b of proseBlocks) {
    if (b.heading) continue;
    const sentences = splitSentences(b.prose);
    const lens = sentences.map(sentenceLength);
    for (let j = 0; j + 2 < lens.length; j += 1) {
      const tri = lens.slice(j, j + 3);
      if (tri.every(n => n > RHYTHM_LONG) && Math.max(...tri) - Math.min(...tri) <= RHYTHM_SPREAD) {
        warnings.push({ code: 'SENTENCE_RHYTHM', severity: 'warning', message: `第 ${b.no} 段连续三句长度相近（${tri.join('、')} 字）且都超过 ${RHYTHM_LONG} 字：打断其中一句，长短交错` });
        j += 2;
      }
    }
  }
  return { errors, warnings };
}

// ===== 头条平台约束（复用 lib/platform 的 checkVariant，只保留本脚本其它规则没覆盖到的项）=====
function platformFindings(md, baseDir, ownFindings, config) {
  const r = checkVariant('toutiao', md, { baseDir, rules: { titleMin: config.titleMin, titleMax: config.titleMax, bodyMin: config.bodyMin } });
  const ownRaws = ownFindings.map(f => f.raw).filter(Boolean);
  const coveredPrefixes = ['缺少 frontmatter', 'frontmatter 缺少', '标题 ', '叙述性正文仅', '本地配图不存在']; // 已由 FRONT_MISSING / TITLE_LENGTH / BODY_LENGTH / IMAGE 覆盖
  const redundant = msg => {
    if (coveredPrefixes.some(p => msg.startsWith(p))) return true;
    const hit = /「(.+?)」/.exec(msg);
    return Boolean(hit) && ownRaws.some(raw => hit[1].includes(raw) || raw.includes(hit[1]));
  };
  const out = [];
  r.errors.filter(msg => !redundant(msg)).forEach(msg => out.push({ code: 'PLATFORM_CONSTRAINT', severity: 'error', message: `头条平台约束：${msg}` }));
  r.warnings.filter(msg => !redundant(msg)).forEach(msg => out.push({ code: 'PLATFORM_CONSTRAINT', severity: 'warning', message: `头条平台约束（提示）：${msg}` }));
  return out;
}

/**
 * 纯函数：稿件文本 → 机检结果。frontmatter 的 line 为 H 时按热点稿口径：正文里的数字、版本、日期以事实卡为准（opts.facts）。
 * @param {string} md 稿件全文（含 frontmatter）
 * @param {{ persona?: string, oldDrafts?: Array<{ name: string, text: string }>, root?: string, filePath?: string, config?: object, hot?: object, facts?: string|null, today?: string }} [opts]
 *   persona 为 persona.md 内容；oldDrafts 为旧稿（name 用于报错定位）；root 用于解析相对路径配图；config 为篇幅参数（缺省用 DEFAULT_CONFIG，其中的 hot 段也认）；
 *   hot 为热点稿参数（freshDays / minFacts / categories，缺省用 DEFAULT_HOT）；facts 为事实卡文件原文（仅热点稿用，文件不存在传 null）；
 *   today 为「今天」的 YYYY-MM-DD（仅热点稿用：稿件所在目录名不是日期时拿它当稿件日期，缺省取系统日期）
 * @returns {{ ok, errors, warnings, line, hot, stats: { titleLength, bodyChars, paragraphCount, numbers, factsCount? } }} factsCount 只在热点稿的 stats 里出现
 */
export function lintText(md, opts = {}) {
  const persona = opts.persona ?? '';
  const oldDrafts = opts.oldDrafts ?? [];
  const root = opts.root ?? '';
  const filePath = opts.filePath ?? '';
  const config = { ...DEFAULT_CONFIG, ...(opts.config || {}) };
  const text = normalizeText(md);
  const { hasFront, meta, body } = parseFrontmatter(text);
  const isHot = meta.line === 'H'; // 热点稿：正文里的数字、版本、日期以同目录的事实卡为准
  const hot = parseHot(opts.hot ?? config.hot);
  const blocks = splitBlocks(body);
  const prose = buildProse(body, blocks);
  const errors = [];
  const warnings = [];
  const err = (code, message, extra = {}) => errors.push({ code, severity: 'error', message, ...extra });
  const warn = (code, message, extra = {}) => warnings.push({ code, severity: 'warning', message, ...extra });
  const para = index => blockIndexAt(blocks, index) + 1;
  const ctx = (index, end) => snippet(body, index, end);
  /** 词表规则：逐处报告，带段号与上下文片段。text 缺省查正文，去 AI 味各项传叙述性正文；allow 为真时放行（热点稿的事实卡豁免）。 */
  const wordRule = (re, code, message, severity = 'error', text = body, allow = null) => {
    const list = severity === 'error' ? errors : warnings;
    for (const h of findHits(re, text)) {
      if (allow && allow(h)) continue;
      list.push({ code, severity, message: message(h, para(h.index), ctx(h.index, h.end)), raw: h.raw, index: h.index, end: h.end });
    }
  };

  // ---------- 热点稿：事实卡（取证与写作分离，写手只能依据事实卡写）----------
  let facts = emptyFacts();
  if (isHot) {
    if (opts.facts == null) {
      const name = filePath ? path.basename(factsPathFor(filePath)) : '<稿名>.facts.json';
      err('FACTS_MISSING', `找不到事实卡 ${name}：热点稿旁边要有同目录同名的事实卡，写手只能依据事实卡写`);
    } else {
      facts = checkFacts(opts.facts);
      facts.errors.forEach(e => err(e.code, e.message));
      if (facts.parsed && facts.count < hot.minFacts) err('FACTS_TOO_FEW', `事实卡只有 ${facts.count} 条，要求至少 ${hot.minFacts} 条`);
      const ad = articleDate(filePath, opts.today ?? localIso(new Date()));
      const fresh = factsFreshness(facts.dateIsos, ad.iso, hot.freshDays);
      if (facts.parsed && !fresh.ok) {
        const note = ad.fallback ? `；稿件所在目录名不是 YYYY-MM-DD，按今天 ${ad.iso} 计算` : '';
        err('FACTS_STALE', `事实卡里没有一条事实的日期落在 ${fresh.windowStart} 到 ${fresh.windowEnd} 这 ${hot.freshDays} 天内（最新一条是 ${fresh.latest ?? '无有效日期'}）${note}`);
      }
    }
  }

  // ---------- A. frontmatter 与结构 ----------
  if (!hasFront) err('FRONT_MISSING', '缺少 frontmatter（文件开头需要 --- 包住的元信息块）');
  else {
    for (const k of isHot ? ['title', ...HOT_META] : FRONT_REQUIRED) {
      if (meta[k]) continue;
      if (isHot && HOT_META.includes(k)) err('HOT_META_MISSING', `frontmatter 缺少热点稿必填字段：${k}${HOT_META_HINT[k]}`);
      else err('FRONT_MISSING', `frontmatter 缺少字段：${k}`);
    }
  }
  if (isHot && meta.category && hot.categories.length && !hot.categories.includes(meta.category)) {
    err('HOT_CATEGORY', `frontmatter 的 category「${meta.category}」不在允许的类别里，只能是：${hot.categories.join('、')}`);
  }
  for (const [key, allowed] of Object.entries(isHot ? { line: FRONT_ENUMS.line } : FRONT_ENUMS)) { // 热点稿不校验 skeleton / opening / hook
    if (!meta[key] || allowed.includes(meta[key])) continue;
    const range = allowed.length > 3 ? `${allowed[0]}~${allowed[allowed.length - 1]}` : allowed.join(' 或 ');
    err('FRONT_ENUM', `frontmatter 的 ${key} 只能是 ${range}，现在是「${meta[key]}」`);
  }
  const title = meta.title || '';
  const titleLength = cpLength(title);
  if (title && (titleLength < config.titleMin || titleLength > config.titleMax)) {
    err('TITLE_LENGTH', `标题 ${titleLength} 字，要求 ${config.titleMin}~${config.titleMax} 字：「${title}」`);
  }
  const bodyChars = narrative(body).length;
  if (bodyChars < config.bodyMin || bodyChars > config.bodyMax) {
    err('BODY_LENGTH', `叙述性正文 ${bodyChars} 字，要求 ${config.bodyMin}~${config.bodyMax} 字（只计字母与数字，不含标点、标题、表格、代码）`);
  }
  if (meta.digest && cpLength(meta.digest) > DIGEST_MAX) err('DIGEST_LENGTH', `摘要 ${cpLength(meta.digest)} 字，要求不超过 ${DIGEST_MAX} 字`);

  // ---------- B. 标题 ----------
  if (title) {
    for (const h of findHits(TITLE_CLICKBAIT_RE, title)) err('TITLE_CLICKBAIT', `标题含标题党词「${h.raw}」：「${title}」`, { raw: h.raw });
    if (!isHot) for (const h of findHits(TIME_WORDS_RE, title)) err('TITLE_TIME', `标题含时效词「${h.raw}」，常青稿的标题不能带时间指向：「${title}」`, { raw: h.raw });
    for (const { kind, re } of TITLE_FACT_RES) {
      for (const h of findHits(re, title)) {
        if (isHot && kind === '年份' && facts.years.has(Number(h.raw))) continue; // 热点稿：年份等于某条事实的年份就放行
        if (isHot && kind === '版本号' && versionInFacts(h.raw, facts.textNorm)) continue; // 热点稿：版本串在事实卡 text 里就放行
        err('TITLE_FACT', `标题含外部事实样式（${kind}）「${h.raw}」：「${title}」`, { raw: h.raw });
      }
    }
  }

  // ---------- C. 平台违规与导向（查正文）----------
  if (!isHot) wordRule(TIME_WORDS_RE, 'TIME_WORDS', (h, p, c) => `第 ${p} 段出现时效词「${h.raw}」：「${c}」`); // 热点稿不查时效词：今天、昨天、最新、发布都是正常写法
  wordRule(DIVERSION_RE, 'DIVERSION', (h, p, c) => `第 ${p} 段出现导流词「${h.raw}」：「${c}」`);
  wordRule(FOLLOW_GUIDE_RE, 'DIVERSION', (h, p, c) => `第 ${p} 段引导关注「${h.raw}」：「${c}」`);
  const followGuideSpans = findHits(FOLLOW_GUIDE_RE, body);
  for (const h of findHits(FOLLOW_ANY_RE, body)) {
    if (followGuideSpans.some(g => overlaps(h, g))) continue; // 已按引导句式报错的「关注」不再重复警告
    warn('DIVERSION', `第 ${para(h.index)} 段出现「关注」，确认不是在引导读者关注：「${ctx(h.index, h.end)}」`, { raw: h.raw });
  }
  wordRule(COMMENT_GUIDE_RE, 'DIVERSION', (h, p, c) => `第 ${p} 段引导评论「${h.raw}」：「${c}」`);
  wordRule(POLITICS_RE, 'POLITICS', (h, p, c) => `第 ${p} 段出现时政敏感词「${h.raw}」：「${c}」`);
  wordRule(FINANCE_JOBS_RE, 'FINANCE_JOBS', (h, p, c) => `第 ${p} 段出现财经或就业敏感词「${h.raw}」：「${c}」`);
  wordRule(MEDICAL_RE, 'MEDICAL', (h, p, c) => `第 ${p} 段出现医疗词「${h.raw}」：「${c}」`);
  wordRule(ABSOLUTE_RE, 'ABSOLUTE', (h, p, c) => `第 ${p} 段出现绝对化表述「${h.raw}」：「${c}」`);
  if (!isHot) {
    // 热点稿的主角本来就是公司或产品，不报 NAMED_ENTITIES
    const entitySeen = new Set();
    for (const h of findHits(NAMED_ENTITIES_RE, body)) {
      if (entitySeen.has(h.raw)) continue;
      entitySeen.add(h.raw);
      warn('NAMED_ENTITIES', `第 ${para(h.index)} 段出现公司或产品名「${h.raw}」，确认没有对它的参数、功能、价格、表现做断言：「${ctx(h.index, h.end)}」`, { raw: h.raw });
    }
  }

  // ---------- D. 零外部事实（查正文；热点稿的版本号 / 星数 / 百分比 / 价格 / 倍数成数改为「数字在事实卡 text 里找得到就放行」）----------
  wordRule(URL_RE, 'URL', (h, p, c) => `第 ${p} 段出现网址或域名「${h.raw}」：「${c}」`);
  const fromFacts = h => { // 热点稿：命中处的数字（与正文同一套抽取函数，千分位按去逗号后的完整数值）在事实卡 text 里登记过
    // 百分比的正则只吃到末位数字（「30%」的命中原文是「0%」），所以从正文里取命中处之前、紧挨着的那个完整数字
    const nums = extractNumbers(body.slice(Math.max(0, h.index - 15), h.end));
    const v = nums[nums.length - 1]?.value;
    return Number.isFinite(v) && facts.numKeys.has(numKey(v));
  };
  const hotNote = what => (isHot ? `；热点稿的${what}必须出现在事实卡的 text 里，否则删掉` : '');
  wordRule(VERSION_RE, 'VERSION', (h, p, c) => `第 ${p} 段出现版本号样式「${h.raw}」：「${c}」${hotNote('版本号')}`, 'error', body, isHot ? h => versionInFacts(h.raw, facts.textNorm) : null);
  wordRule(PRICE_RE, 'PRICE', (h, p, c) => `第 ${p} 段出现价格「${h.raw}」：「${c}」${hotNote('价格')}`, 'error', body, isHot ? fromFacts : null);
  wordRule(STARS_RE, 'STARS', (h, p, c) => `第 ${p} 段出现星标数「${h.raw}」：「${c}」${hotNote('星数')}`, 'error', body, isHot ? fromFacts : null);
  wordRule(PERCENT_RE, 'PERCENT', (h, p, c) => `第 ${p} 段出现百分比「${h.raw}」：「${c}」${hotNote('百分比')}`, 'error', body, isHot ? fromFacts : null);
  wordRule(MULTIPLE_CLAIM_RE, 'MULTIPLE_CLAIM', (h, p, c) => `第 ${p} 段出现倍数或成数宣称「${h.raw}」：「${c}」${hotNote('倍数与成数')}`, 'error', body, isHot ? fromFacts : null);
  const personaNumbers = parsePersonaNumbers(persona);
  const whitelistedYears = new Set(personaNumbers.filter(p => Number.isInteger(p.value) && p.value >= 2000 && p.value <= 2099).map(p => p.value));
  const dateHits = [];
  if (isHot) {
    // 热点稿：日期必须登记——月日、ISO、年份三种写法归一化后都要能在事实卡里找到，找不到报 UNREGISTERED_DATE
    for (const h of findHits(DATE_YEAR_RE, body)) dateHits.push({ ...h, dateKind: 'year' });
    for (const h of findHits(DATE_MD_RE, body)) dateHits.push({ ...h, dateKind: 'md' });
    for (const h of findHits(DATE_ISO_RE, body)) dateHits.push({ ...h, dateKind: 'iso' });
    for (const h of dateHits.sort((a, b) => a.index - b.index)) {
      const raw = h.raw.trim();
      let ok = false;
      if (h.dateKind === 'year') ok = facts.years.has(Number(raw.replace(/\s*年$/, '')));
      else if (h.dateKind === 'iso') { const p = parseIsoDate(raw); ok = Boolean(p) && facts.dates.has(ymdForm(p.y, p.m, p.d)); }
      else { const m = /(\d{1,2})\s*月\s*(\d{1,2})\s*日/.exec(raw); ok = Boolean(m) && facts.dates.has(mdForm(Number(m[1]), Number(m[2]))); }
      if (!ok) err('UNREGISTERED_DATE', `第 ${para(h.index)} 段出现未登记日期「${raw}」：「${ctx(h.index, h.end)}」；事实卡里没有这个日期，补进事实卡或删掉`, { raw });
    }
  } else {
    for (const h of findHits(DATE_YEAR_RE, body)) {
      if (whitelistedYears.has(parseInt(h.raw, 10))) continue; // persona 白名单年份放行
      dateHits.push(h);
    }
    dateHits.push(...findHits(DATE_MD_RE, body), ...findHits(DATE_ISO_RE, body));
    for (const h of dateHits.sort((a, b) => a.index - b.index)) {
      err('DATE', `第 ${para(h.index)} 段出现具体日期或年份「${h.raw.trim()}」：「${ctx(h.index, h.end)}」`, { raw: h.raw.trim() });
    }
  }
  const calc = checkCalc(meta.calc);
  calc.errors.forEach(e => err(e.code, e.message));
  const registry = buildRegistry(personaNumbers, calc.values, facts.numbers);
  const { errors: numberErrors, numbers } = checkNumbers(body, {
    blocks,
    registry,
    mask: dateHits.map(h => [h.index, h.end]),
    hint: isHot ? ' / 事实卡（<稿名>.facts.json）的 text' : '',
  });
  numberErrors.forEach(e => err(e.code, e.message));

  // ---------- E. 自我重复与文风 ----------
  for (const old of oldDrafts) {
    const metrics = overlapMetrics(old.text, text);
    const body8 = metrics.body8_overlap;
    const lcs = metrics.lcs_len;
    if ((body8 != null && body8 > SELF_REPEAT_BODY8) || lcs > SELF_REPEAT_LCS) {
      const parts = [];
      if (body8 != null) parts.push(`正文 8-gram 重合率 ${body8.toFixed(2)}（上限 ${SELF_REPEAT_BODY8}）`);
      parts.push(`最长公共连续片段 ${lcs} 字（上限 ${SELF_REPEAT_LCS}）`);
      err('SELF_REPEAT', `与旧稿 ${old.name} 过于相似：${parts.join('，')}`);
    }
  }
  const structure = styleStructureFindings(prose, blocks);
  structure.errors.forEach(e => err(e.code, e.message));
  structure.warnings.forEach(w => warn(w.code, w.message));
  blocks.forEach((b, i) => {
    if (b.code || b.table) return;
    const sentences = splitSentences(prose.slice(b.start, b.end));
    const heads = sentences.map(sentenceHead);
    for (let j = 0; j + 2 < heads.length; j += 1) {
      if (heads[j].length < 2 || heads[j] !== heads[j + 1] || heads[j] !== heads[j + 2]) continue;
      warn('PARALLELISM', `第 ${i + 1} 段连续三句以「${heads[j]}」开头：「${sentences[j].slice(0, 16)}…」`);
      j += 2;
    }
    if (b.heading) return;
    const len = paragraphLength(prose.slice(b.start, b.end));
    if (len > PARA_ERROR) err('LONG_PARAGRAPH', `第 ${i + 1} 段 ${len} 字，超过 ${PARA_ERROR} 字，必须拆段`);
    else if (len > PARA_WARN) warn('LONG_PARAGRAPH', `第 ${i + 1} 段 ${len} 字，超过 ${PARA_WARN} 字，建议拆段`);
  });
  wordRule(IMAGE_RE, 'IMAGE', (h, p) => `第 ${p} 段出现图片语法，本轨道不配图，封面在头条后台选`);

  // ---------- F. 去 AI 味（查叙述性正文）----------
  const proseRule = (re, code, message, severity = 'error') => wordRule(re, code, message, severity, prose); // 词表类规则一律查叙述性正文
  // 禁词与 AI 味词有交集（综上/综上所述、值得注意的是），同一处只报更长的那条，不重复报
  const bannedHits = findHits(BANNED_WORDS_RE, prose);
  const flavorHits = findHits(AI_FLAVOR_ERROR_RE, prose).filter(f => !bannedHits.some(b => overlaps(f, b) && b.raw.length >= f.raw.length));
  const keptBanned = bannedHits.filter(b => !flavorHits.some(f => overlaps(f, b)));
  keptBanned.forEach(h => err('BANNED_WORDS', `第 ${para(h.index)} 段出现本号禁词「${h.raw}」：「${ctx(h.index, h.end)}」`, { raw: h.raw, index: h.index, end: h.end }));
  flavorHits.forEach(h => err('AI_FLAVOR_WORDS', `第 ${para(h.index)} 段出现 AI 味词「${h.raw}」：「${ctx(h.index, h.end)}」`, { raw: h.raw, index: h.index, end: h.end }));
  proseRule(HYPE_RE, 'HYPE', (h, p, c) => `第 ${p} 段出现夸大宣称词「${h.raw}」：「${c}」，改成具体事实`);
  proseRule(FAKE_ATTRIBUTION_RE, 'FAKE_ATTRIBUTION', (h, p, c) => `第 ${p} 段出现模糊归因「${h.raw}」：「${c}」；${isHot ? '热点稿的事实只能来自事实卡里的一手来源，这类没有出处的判断删掉' : '本轨道不写外部事实，这类没有出处的判断删掉'}`);
  proseRule(AI_VOCAB_RE, 'AI_VOCAB', (h, p, c) => `第 ${p} 段出现 AI 词汇「${h.raw}」：「${c}」，换成具体的动作或东西`);
  proseRule(NEGATION_PARALLEL_RE, 'NEGATION_PARALLEL', (h, p, c) => `第 ${p} 段出现否定式排比「${h.raw}」：「${c}」，直接说后半句`);
  proseRule(SEMICOLON_RE, 'SEMICOLON', (h, p, c) => `第 ${p} 段出现中文分号「；」：「${c}」；本号纪律句末不用分号，改句号`);
  proseRule(CHAT_RESIDUE_RE, 'CHAT_RESIDUE', (h, p, c) => `第 ${p} 段残留聊天口吻「${h.raw}」：「${c}」，删掉`);
  proseRule(OVERQUALIFY_RE, 'OVERQUALIFY', (h, p, c) => `第 ${p} 段出现过度限定「${h.raw}」：「${c}」，直接说`);
  proseRule(FALSE_RANGE_RE, 'FALSE_RANGE', (h, p, c) => `第 ${p} 段出现「从…到…」式范围「${h.raw}」：「${c}」；两项不在同一尺度上就删掉`, 'warning');
  // 空洞收束语：只在结尾 200 字内查；已被 AI_FLAVOR_WORDS 报过的同一处不重复
  const tailStart = prose.trimEnd().length - HOLLOW_ENDING_CHARS;
  for (const h of findHits(HOLLOW_ENDING_RE, prose)) {
    if (h.index < Math.max(0, tailStart) || flavorHits.some(f => overlaps(h, f))) continue;
    err('HOLLOW_ENDING', `结尾 ${HOLLOW_ENDING_CHARS} 字内出现空洞收束语「${h.raw}」：「${ctx(h.index, h.end)}」，换成一条读者明天能执行的动作`);
  }
  // 结尾疑似定位金句：最后一段不足 60 字且命中「不是…而是」「比任何」
  const proseBlocks = blocks.filter(b => !b.code && !b.table && !b.heading && prose.slice(b.start, b.end).trim());
  const last = proseBlocks[proseBlocks.length - 1];
  if (last) {
    const lastText = prose.slice(last.start, last.end);
    const len = cpLength(lastText.replace(/\s+/g, ''));
    const hit = findHits(ENDING_APHORISM_RE, lastText)[0];
    if (len < ENDING_APHORISM_MAX && hit) {
      warn('ENDING_APHORISM', `结尾疑似定位金句：最后一段仅 ${len} 字且命中「${hit.raw}」：「${lastText.trim()}」，改成具体的动作或观察`);
    }
  }

  // ---------- 头条平台约束（lib/platform 的 checkVariant 补充项）----------
  const platform = platformFindings(text, root || (filePath && path.dirname(filePath)) || process.cwd(), [...errors, ...warnings], config);
  platform.forEach(f => (f.severity === 'error' ? errors : warnings).push({ code: f.code, severity: f.severity, message: f.message }));

  // 整理输出：只留 code / severity / message
  const clean = list => list.map(({ code, severity, message }) => ({ code, severity, message }));
  const outErrors = clean(errors);
  const outWarnings = clean(warnings);
  return {
    ok: outErrors.length === 0,
    file: filePath,
    line: meta.line || '',
    hot,
    errors: outErrors,
    warnings: outWarnings,
    stats: { titleLength, bodyChars, paragraphCount: blocks.length, numbers, ...(isHot ? { factsCount: facts.count } : {}) }, // factsCount 只在热点稿里出现
  };
}

// ===== 文件层 =====
/** 从某个目录向上找，第一个含 persona.md 的目录即轨道目录；找不到返回 null。 */
export function findTrackRoot(startDir) {
  let dir = path.resolve(startDir);
  for (;;) {
    if (fs.existsSync(path.join(dir, 'persona.md'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/** 读轨道目录的 config.json 并解析成对象；文件不存在返回 null；不是合法 JSON 或不是对象抛 ConfigError。 */
function readConfigJson(root) {
  const file = path.join(root, 'config.json');
  if (!fs.existsSync(file)) return null;
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch (err) {
    throw new ConfigError(`轨道目录的 config.json 不是合法 JSON（${file}）：${err.message}`);
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new ConfigError(`轨道目录的 config.json 必须是一个 JSON 对象（${file}）`);
  return { raw, file };
}

/** 读轨道目录的 config.json（可缺省）：只取 titleMin / titleMax / bodyMin / bodyMax，其余键忽略；不合法抛 ConfigError。 */
export function loadConfig(root) {
  const read = readConfigJson(root);
  if (!read) return { ...DEFAULT_CONFIG, source: '' };
  const { raw, file } = read;
  const out = { ...DEFAULT_CONFIG };
  for (const key of Object.keys(DEFAULT_CONFIG)) {
    if (raw[key] === undefined) continue;
    const v = raw[key];
    if (!Number.isInteger(v) || v < 0) throw new ConfigError(`轨道目录的 config.json 里 ${key} 必须是非负整数，现在是 ${JSON.stringify(v)}（${file}）`);
    out[key] = v;
  }
  if (out.titleMin > out.titleMax) throw new ConfigError(`轨道目录的 config.json 里 titleMin 不能大于 titleMax（${out.titleMin} > ${out.titleMax}，${file}）`);
  if (out.bodyMin > out.bodyMax) throw new ConfigError(`轨道目录的 config.json 里 bodyMin 不能大于 bodyMax（${out.bodyMin} > ${out.bodyMax}，${file}）`);
  return { ...out, source: file };
}

/** 校验并补全 config.json 的 hot 段：freshDays / minFacts 须为非负整数，categories 须为字符串数组（空数组表示不限制类别）；缺省或未写的键用 DEFAULT_HOT；不合法抛 ConfigError。 */
export function parseHot(raw, where = 'config.json 的 hot 段') {
  const out = { ...DEFAULT_HOT, categories: [...DEFAULT_HOT.categories] };
  if (raw === undefined || raw === null) return out;
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new ConfigError(`轨道目录的 ${where} 必须是一个 JSON 对象`);
  for (const key of ['freshDays', 'minFacts']) {
    if (raw[key] === undefined) continue;
    if (!Number.isInteger(raw[key]) || raw[key] < 0) throw new ConfigError(`轨道目录的 ${where} 里 ${key} 必须是非负整数，现在是 ${JSON.stringify(raw[key])}`);
    out[key] = raw[key];
  }
  if (raw.categories !== undefined) {
    if (!Array.isArray(raw.categories) || raw.categories.some(c => typeof c !== 'string' || !c.trim())) {
      throw new ConfigError(`轨道目录的 ${where} 里 categories 必须是字符串数组（空数组表示不限制类别）`);
    }
    out.categories = raw.categories.map(c => c.trim());
  }
  return out;
}

/** 读轨道目录 config.json 的 hot 段（热点稿参数，整段可缺省）；不合法抛 ConfigError。 */
export function loadHotConfig(root) {
  const read = readConfigJson(root);
  if (!read) return { ...DEFAULT_HOT, categories: [...DEFAULT_HOT.categories], source: '' };
  return { ...parseHot(read.raw.hot, `config.json 的 hot 段（${read.file}）`), source: read.file };
}

/** 读取轨道目录上下文：persona.md 与各 YYYY-MM-DD 子目录里的旧稿（排除被检文件自身与 *.redline.md 盲测报告）。 */
export function loadContext(root, exceptFile = '') {
  const personaPath = path.join(root, 'persona.md');
  const personaExists = fs.existsSync(personaPath);
  const persona = personaExists ? fs.readFileSync(personaPath, 'utf8') : '';
  const oldDrafts = [];
  let entries = [];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    entries = [];
  }
  const except = exceptFile ? path.resolve(exceptFile).toLowerCase() : '';
  for (const ent of entries) {
    if (!ent.isDirectory() || !DATE_DIR_RE.test(ent.name)) continue;
    const dir = path.join(root, ent.name);
    for (const name of fs.readdirSync(dir).filter(n => n.toLowerCase().endsWith('.md') && !REDLINE_REPORT_RE.test(n)).sort()) {
      const p = path.join(dir, name);
      if (path.resolve(p).toLowerCase() === except) continue;
      oldDrafts.push({ name: `${ent.name}/${name}`, path: p, text: fs.readFileSync(p, 'utf8') });
    }
  }
  return { root, persona, personaPath, personaExists, oldDrafts };
}

/** 事实卡路径：与稿件同目录、同名的 <稿名>.facts.json。 */
export function factsPathFor(file) {
  return `${path.resolve(file).replace(/\.md$/i, '')}.facts.json`;
}

/**
 * 文件版机检：定位轨道目录（opts.root 优先，否则从稿件目录向上找），读配置与上下文，再交给 lintText。
 * 热点稿（line 为 H）另读同目录同名的事实卡 <稿名>.facts.json（config.json 的 hot 段也只对热点稿读）。
 * 找不到轨道目录抛 TrackRootError，config.json 不合法抛 ConfigError（命令行都按退出码 2 处理）。
 */
export function lintFile(file, opts = {}) {
  const abs = path.resolve(file);
  const root = opts.root ? path.resolve(opts.root) : findTrackRoot(path.dirname(abs));
  if (!root) throw new TrackRootError(`从稿件所在目录向上没有找到含 persona.md 的轨道目录：${path.dirname(abs)}；请用 --root 指定轨道目录`);
  const config = loadConfig(root);
  const text = fs.readFileSync(abs, 'utf8');
  const isHot = parseFrontmatter(text).meta.line === 'H';
  const hot = isHot ? loadHotConfig(root) : parseHot(undefined);
  const factsPath = factsPathFor(abs);
  const facts = isHot && fs.existsSync(factsPath) ? fs.readFileSync(factsPath, 'utf8') : null;
  const ctx = loadContext(root, abs);
  const report = lintText(text, { persona: ctx.persona, oldDrafts: ctx.oldDrafts, root, filePath: abs, config, hot, facts });
  if (!ctx.personaExists) {
    report.warnings.unshift({ code: 'PERSONA_MISSING', severity: 'warning', message: `轨道目录下没有 persona.md（${ctx.personaPath}），数字白名单为空、年份无豁免` });
  }
  report.root = root;
  report.config = config;
  report.factsPath = factsPath;
  report.oldDraftCount = ctx.oldDrafts.length;
  return report;
}

// ===== 人读报告 =====
export function formatReport(report) {
  const c = report.config || DEFAULT_CONFIG;
  const isHot = report.line === 'H';
  const h = report.hot || DEFAULT_HOT;
  const lines = [`${isHot ? '热点稿' : '常青稿'}机检：${report.file || '（内存文本）'}`];
  if (report.root) {
    lines.push(`轨道目录：${report.root}｜篇幅：标题 ${c.titleMin}~${c.titleMax} 字、正文 ${c.bodyMin}~${c.bodyMax} 字${report.config && report.config.source ? '（config.json）' : '（默认）'}${isHot ? `｜热点：事实 ${h.freshDays} 天内、至少 ${h.minFacts} 条` : ''}`);
  }
  lines.push(`标题 ${report.stats.titleLength} 字｜叙述性正文 ${report.stats.bodyChars} 字｜${report.stats.paragraphCount} 段｜正文数字 ${report.stats.numbers.length} 种${isHot ? `｜事实卡 ${report.stats.factsCount ?? 0} 条` : ''}${report.oldDraftCount == null ? '' : `｜对照旧稿 ${report.oldDraftCount} 篇`}`);
  lines.push(report.errors.length ? `错误 ${report.errors.length} 项：` : '错误 0 项');
  report.errors.forEach((e, i) => lines.push(`  ${i + 1}. [${e.code}] ${e.message}`));
  if (report.warnings.length) {
    lines.push(`警告 ${report.warnings.length} 项：`);
    report.warnings.forEach((w, i) => lines.push(`  ${i + 1}. [${w.code}] ${w.message}`));
  }
  lines.push(report.ok ? `结论：通过（${report.errors.length} 项错误，${report.warnings.length} 项警告）` : `结论：不通过（${report.errors.length} 项错误，${report.warnings.length} 项警告）`);
  return lines.join('\n');
}

// ===== 命令行 =====
function parseArgs(argv) {
  const args = { file: '', root: '', json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--json') args.json = true;
    else if (a === '--root') {
      const v = argv[i + 1];
      if (!v || v.startsWith('-')) throw new UsageError('--root 后面要跟轨道目录路径');
      args.root = v;
      i += 1;
    } else if (a.startsWith('--root=')) args.root = a.slice('--root='.length);
    else if (a === '-h' || a === '--help') args.help = true;
    else if (a.startsWith('-') && a !== '-') throw new UsageError(`不认识的参数：${a}`);
    else if (!args.file) args.file = a;
    else throw new UsageError(`多余的参数：${a}`);
  }
  return args;
}

function main(argv) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (err) {
    if (err instanceof UsageError) { console.error(`错误：${err.message}\n${USAGE}`); return 2; }
    throw err;
  }
  if (args.help) { console.log(USAGE); return 0; }
  if (!args.file) { console.error(`错误：缺少稿件文件路径\n${USAGE}`); return 2; }
  const file = path.resolve(args.file);
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) {
    console.error(`错误：找不到稿件文件：${file}\n${USAGE}`);
    return 2;
  }
  let report;
  try {
    report = lintFile(file, { root: args.root ? path.resolve(args.root) : undefined });
  } catch (err) {
    if (err instanceof TrackRootError || err instanceof ConfigError) { console.error(`错误：${err.message}\n${USAGE}`); return 2; }
    throw err;
  }
  if (args.json) {
    console.log(JSON.stringify({ ok: report.ok, errors: report.errors, warnings: report.warnings, stats: report.stats }, null, 2));
  } else {
    console.log(formatReport(report));
  }
  return report.ok ? 0 : 1;
}

const isMain = Boolean(process.argv[1]) && path.resolve(process.argv[1]).toLowerCase() === SCRIPT_PATH.toLowerCase();
if (isMain) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (err) {
    console.error(`错误：${err instanceof UsageError ? err.message : `机检失败：${err.message}`}\n${USAGE}`);
    process.exitCode = 2;
  }
}
