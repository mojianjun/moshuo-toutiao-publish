// init.test.mjs —— 初始化轨道目录脚本的单元测试：复制、不覆盖、模板缺失、命令行退出码，以及初始化后能直接取题。
// 目标目录放系统临时目录，跑完即删；模板源用技能自己的 templates 与 references（init 允许读）。

import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DEFAULT_CONFIG, loadConfig, parseLedger, parseTopics } from './track.mjs';
import { pickTopics } from './pick.mjs';
import { COPY_PLAN, defaultSkillDir, initTrack, nextSteps, run } from './init.mjs';

const SCRIPT = fileURLToPath(new URL('./init.mjs', import.meta.url));
/** 技能目录（本文件的上一级）：init.mjs 默认从这里复制模板。 */
const SKILL_DIR = defaultSkillDir();
const FIVE = ['persona.md', 'topics.md', 'ledger.md', 'RULES.md', 'config.json'];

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

/** 在系统临时目录建一个空目录，测试结束后统一删除。 */
function makeDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'evergreen-init-'));
  TEMP_DIRS.push(dir);
  return dir;
}

function capture() {
  const stdout = [];
  const stderr = [];
  return { io: { stdout: (s) => stdout.push(s), stderr: (s) => stderr.push(s) }, stdout, stderr };
}

describe('initTrack', () => {
  test('复制计划与要求的五个文件一一对应', () => {
    assert.deepEqual(
      COPY_PLAN.map(([src, name]) => `${src} → ${name}`),
      [
        'templates/persona.example.md → persona.md',
        'references/topics.seed.md → topics.md',
        'templates/ledger.md → ledger.md',
        'references/rules.md → RULES.md',
        'templates/config.example.json → config.json',
      ],
    );
    assert.equal(SKILL_DIR, path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'));
  });

  test('从技能的 templates 与 references 复制五个文件；目录不存在则创建', () => {
    const base = makeDir();
    const track = path.join(base, '轨道', 'toutiao-daily'); // 两级都不存在
    const result = initTrack(track);
    assert.equal(result.dir, path.resolve(track));
    assert.deepEqual(result.created, FIVE);
    assert.deepEqual(result.skipped, []);
    assert.deepEqual(result.missing, []);
    for (const [src, name] of COPY_PLAN) {
      assert.equal(fs.readFileSync(path.join(track, name), 'utf8'), fs.readFileSync(path.join(SKILL_DIR, src), 'utf8'), name);
    }
  });

  test('目标已存在的文件不覆盖，内容保持原样', () => {
    const track = makeDir();
    assert.deepEqual(initTrack(track).created, FIVE);
    const again = initTrack(track);
    assert.deepEqual(again.created, []);
    assert.deepEqual(again.skipped, FIVE);
    fs.writeFileSync(path.join(track, 'persona.md'), '# 我自己写的人设\n', 'utf8');
    fs.writeFileSync(path.join(track, 'ledger.md'), '我的台账', 'utf8');
    const third = initTrack(track);
    assert.equal(fs.readFileSync(path.join(track, 'persona.md'), 'utf8'), '# 我自己写的人设\n');
    assert.equal(fs.readFileSync(path.join(track, 'ledger.md'), 'utf8'), '我的台账');
    assert.equal(third.created.length, 0);
    // 只缺一个文件时只补那一个
    fs.rmSync(path.join(track, 'config.json'));
    assert.deepEqual(initTrack(track).created, ['config.json']);
  });

  test('技能目录里缺模板时记在 missing，不中断其它文件', () => {
    const base = makeDir();
    const fakeSkill = path.join(base, 'fake-skill');
    fs.mkdirSync(path.join(fakeSkill, 'templates'), { recursive: true });
    fs.writeFileSync(path.join(fakeSkill, 'templates', 'persona.example.md'), '# 假人设\n', 'utf8');
    const track = path.join(base, 'track');
    const result = initTrack(track, fakeSkill);
    assert.deepEqual(result.created, ['persona.md']);
    assert.deepEqual(result.missing, COPY_PLAN.slice(1).map(([src]) => src));
    assert.equal(fs.readFileSync(path.join(track, 'persona.md'), 'utf8'), '# 假人设\n');
  });

  test('用真实模板初始化后：参数是默认值、台账为空、选题库能解析并可直接取题', () => {
    const track = makeDir();
    initTrack(track);
    assert.deepEqual(loadConfig(track), DEFAULT_CONFIG);
    assert.deepEqual(parseLedger(fs.readFileSync(path.join(track, 'ledger.md'), 'utf8')), { rows: [], warnings: [] });
    const topics = parseTopics(fs.readFileSync(path.join(track, 'topics.md'), 'utf8'));
    assert.deepEqual(Object.keys(topics.lines), ['A', 'B']);
    assert.equal(Object.keys(topics.byId).length, 60);
    const picked = pickTopics({ topics, rows: [], date: '2026-12-22', config: DEFAULT_CONFIG });
    assert.deepEqual(
      picked.picks.map((p) => p.topic),
      ['A01', 'B01'],
    );
    assert.deepEqual(picked.warnings, []);
  });

  test('下一步提示包含替换人设、改选题库与参数、跑一次取题', () => {
    const text = nextSteps('E:\\轨道', 'E:\\技能\\scripts\\pick.mjs').join('\n');
    assert.match(text, /1\. 整体替换 persona\.md/);
    assert.match(text, /2\. 按需修改 topics\.md.*config\.json/);
    assert.match(text, /3\. 跑一次取题：node "E:\\技能\\scripts\\pick\.mjs" --root "E:\\轨道" --date YYYY-MM-DD/);
  });
});

describe('命令行 run', () => {
  test('正常：打印已创建的文件与下一步，退出码 0', () => {
    const track = path.join(makeDir(), 'track');
    const c = capture();
    assert.equal(run([track], c.io), 0, c.stderr.join('\n'));
    const text = c.stdout.join('\n');
    assert.match(text, /已创建：persona\.md、topics\.md、ledger\.md、RULES\.md、config\.json/);
    assert.match(text, /下一步：/);
    assert.deepEqual(fs.readdirSync(track).sort(), FIVE.slice().sort());
    // 再跑一次：提示已存在、未覆盖
    const again = capture();
    assert.equal(run([track], again.io), 0);
    assert.match(again.stdout.join('\n'), /已存在、未覆盖：persona\.md、topics\.md、ledger\.md、RULES\.md、config\.json/);
    assert.doesNotMatch(again.stdout.join('\n'), /已创建：/);
  });

  test('缺参数、多参数、目标路径被普通文件占着时退出码 2 并说明', () => {
    const base = makeDir();
    assert.equal(run([], capture().io), 2);
    assert.equal(run([path.join(base, 'a'), path.join(base, 'b')], capture().io), 2);
    const occupied = path.join(base, '是个文件');
    fs.writeFileSync(occupied, 'x', 'utf8');
    const c = capture();
    assert.equal(run([occupied], c.io), 2);
    assert.match(c.stderr.join('\n'), /创建轨道目录失败/);
    assert.equal(fs.readFileSync(occupied, 'utf8'), 'x');
  });

  test('真实子进程：初始化后五个文件齐全，退出码 0', () => {
    const track = path.join(makeDir(), 'track');
    const r = spawnSync(process.execPath, [SCRIPT, track], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(fs.readdirSync(track).sort(), FIVE.slice().sort());
    assert.match(r.stdout, /跑一次取题/);
    const bad = spawnSync(process.execPath, [SCRIPT], { encoding: 'utf8' });
    assert.equal(bad.status, 2);
  });
});
