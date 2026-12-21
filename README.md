# moshuo-toutiao-publish

> 莫说科技头条稿技能：给头条草稿箱备稿的一条可重复流程。常青稿（不联网、零外部事实）加热点稿（联网找题、事实只认一手来源）：取题 → 写手写稿并去 AI 味 → 确定性机检 → 独立红线盲测 → 停在「可入草稿箱」。

**English** — A cross-harness Agent Skill that prepares tech articles for a content platform's draft box. Two lanes: evergreen articles written with no web access under a zero-external-facts discipline, and hot-topic articles where the lead agent does the web research with first-hand sources only while writers work from a fact card. A deterministic lint checks titles, unregistered numbers, platform-banned words and AI-flavor patterns; an independent red-line review (with source spot-checks for hot topics) gates everything. Plain shell + Node, no host-specific tools. It never publishes and contains no platform write operations.

## 为什么要有它

AI 生成内容在内容平台上有两个高发扣分点：「AI 低质、批量同质化」与「不实信息」。这条流程用四道闸对冲：

- **常青稿零外部事实**：不联网写稿，等于放弃了对时效事实的核验，所以常青稿只写不依赖外部事实的内容。正文数字只有三类来源：人设事实卡白名单、通识常数、frontmatter 里声明并由脚本复算的文中假设算例。
- **热点稿取证与写作分开**：主代理联网找题，只读官方公告、发布页、官方文档、模型卡、仓库，把要写的事实整理进「事实卡」；写手不联网，只依据事实卡写。机检核对正文里的每个数字、版本、日期都能在事实卡里找到，盲测再联网抽查至少 3 处。
- **不模板化**：取题由脚本按台账确定性轮换（同选题 90 天不重复、同小主题组 7 天不重复、同日骨架与钩子互不相同、热点类别按日轮换），并与旧稿做重合率机检。
- **人工发布**：技能只到草稿。AI 生成内容发布时按平台与法规如实标识（中国《人工智能生成合成内容标识办法》自 2025-09-01 施行；今日头条要求选「AI 生成」声明，AI 创作内容不得声明原创）。

## 两条车道

| 车道 | 线 | 联网 | 事实口径 | 取题 |
|---|---|---|---|---|
| 常青稿 | A「AI / 技术讲透」、B「技术人经验与方法」 | 不联网 | 零外部事实 | 选题库加台账，确定性轮换 |
| 热点稿 | H | 主代理联网取证，写手不联网 | 只认一手来源，正文数字必须在事实卡里 | 按日轮换类别，取证后定主角 |

## 能做什么

| 步骤 | 脚本或文件 | 作用 |
|---|---|---|
| 初始化轨道目录 | `scripts/init.mjs` | 生成人设事实卡、选题库样例（60 条）、台账、规范副本与参数 |
| 取题 | `scripts/pick.mjs` | 常青稿按台账查重并轮换骨架、开头、钩子；热点稿按日轮换类别（`--lane hot`） |
| 热点稿找题与取证 | `references/hot-research.md` | 三关筛选、查重、读官方页面、写事实卡 `<稿名>.facts.json` |
| 写稿 | `references/writing-brief.md`、`references/writing-brief-hot.md` | 写手子代理任务书，含硬约束与「去 AI 味」自查清单 |
| 机检 | `scripts/lint.mjs` | 按 `line` 自动选口径：标题、篇幅、未登记数字、时效词、导流词、时政财经医疗词、绝对化表述、AI 味词表、事实卡核对、与旧稿重合率 |
| 盲测 | `references/redline.md` | 独立子代理的六组审题（热点稿含事实核证）与机读结论格式 |
| 入草稿箱 | `scripts/export.mjs` | 导出可粘贴的纯文本；宿主环境已有「只存草稿」工具时按轨道 `RULES.md` 接入 |
| 台账 | `scripts/ledger.mjs` | 追加与更新台账行，带列数与取值校验、防重复占位 |

## 快速开始

依赖：Node 18 以上，无第三方包。

```bash
git clone https://github.com/mojianjun/moshuo-toutiao-publish.git
cd moshuo-toutiao-publish
npm test                                   # 全部单测

node scripts/init.mjs ../my-track          # 初始化一个轨道目录
```

然后编辑 `../my-track/persona.md`（必须整体替换成你自己的可写事实与数字白名单），按需修改 `topics.md` 与 `config.json`，再按 [SKILL.md](SKILL.md) 的流程走：

```bash
node scripts/pick.mjs --root ../my-track --date 2026-12-22            # 取题：常青稿两题 + 热点稿两个类别
# 热点稿：按 references/hot-research.md 联网取证，写 <稿名>.facts.json
# 按 references/writing-brief.md 与 writing-brief-hot.md 派写手子代理写稿
node scripts/lint.mjs ../my-track/2026-12-22/H-xxx.md                  # 机检，退出码 0 通过
# 按 references/redline.md 派独立子代理盲测
node scripts/export.mjs ../my-track/2026-12-22/H-xxx.md                # 导出纯文本
```

把整个目录放进 Agent 的技能目录（如 `~/.dsh/skills/moshuo-toutiao-publish` 或 `~/.claude/skills/moshuo-toutiao-publish`），说「写常青稿」「头条常青稿」「写热点稿」「机检这篇稿」即可触发。每日定时触发交给宿主环境自己的定时任务。技能只到草稿箱，不点发布；发布由人工在平台后台完成。

## 轨道目录

```
my-track/
├── RULES.md            规范副本（事实纪律、禁写清单、人设、文风、每轮步骤、失败处理），改规则改它
├── persona.md          人设事实卡与数字白名单
├── topics.md           常青稿选题库，分线、分小主题组
├── ledger.md           选题台账
├── config.json         篇数、查重天数、热点类别、标题与篇幅口径
├── TEST_OK             首次测试闸：没有它，任务只写稿不入箱
└── 2026-12-22/         当日稿件、热点稿的事实卡、盲测结论与回执
```

## 风险声明

- 本技能不发布，不内置任何平台的写操作。在宿主环境接入入草稿箱工具时，须遵守平台规则与内容合规要求；AI 生成内容必须按平台与法规标识，账号风险由使用者自行承担。
- 机检是词表与规则匹配：能拦住词，拦不住结构上的工整。它不替代人工审稿，也不保证稿件通过任何平台的 AI 内容判定。
- 机检只能核对「正文数字是否出现在事实卡里」，判断不了来源页面是不是真的一手、数据是不是官方自测；这一层靠盲测的事实核证和发布前的人工把关。

## License

MIT
