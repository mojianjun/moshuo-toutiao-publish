'use strict';

/**
 * 浏览器层。口径来源：moshuo-distribute 的 lib/browser.js，2026-12-21 复制。
 * 只搬入草稿箱用得到的部分：playwright-core 加载、Chrome 查找、持久化 Profile 启动（默认强制直连）、
 * 临时上下文、截图与等待；拟人点击（humanPause / typeHuman / nativeClick / clickLocator）与 waitUntil 用不到，没有搬。
 *
 * 红线：
 * - 不读取、不导出、不打印 Cookie。登录态只留在持久化 Profile 目录里，由浏览器自己带着；
 * - 所有头条请求都在头条号页面的上下文里发出（见 toutiao.cjs 的 pageApi），同源带登录态，本模块不碰请求。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

/** 展开 `~` 与 `${VAR}` / `$VAR`，返回绝对路径（口径来源：moshuo-distribute 的 lib/util.js expandHome）。 */
function expandHome(p) {
  if (!p || typeof p !== 'string') return p;
  let out = p.replace(/^~(?=$|[\\/])/, os.homedir());
  out = out.replace(/\$\{([^}]+)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (_, a, b) => process.env[a || b] || '');
  return path.resolve(out);
}

/**
 * 加载 playwright-core。候选顺序（先找到先用）：
 *   环境变量 PLAYWRIGHT_CORE_PATH → 本技能 node_modules → visual-explainer → moshuo-video-publish → ~/.dsh/plugins。
 * 本技能不把 playwright-core 装进 dependencies，运行时按这个顺序找；都找不到就报中文错误并给出安装指引。
 */
function loadPlaywright() {
  const candidates = [
    process.env.PLAYWRIGHT_CORE_PATH,
    path.join(__dirname, '..', '..', 'node_modules', 'playwright-core'),
    path.join(os.homedir(), '.dsh', 'skills', 'visual-explainer', 'node_modules', 'playwright-core'),
    path.join(os.homedir(), '.dsh', 'skills', 'moshuo-video-publish', 'node_modules', 'playwright-core'),
    path.join(os.homedir(), '.dsh', 'plugins', 'node_modules', 'playwright-core'),
  ].filter(Boolean);
  for (const modPath of candidates) {
    try {
      return require(modPath);
    } catch {
      // 换下一个候选路径
    }
  }
  throw new Error(
    '未找到 playwright-core，无法启动浏览器。本技能不把它装进依赖，任选一种方式提供：'
    + '① 在任一已安装的技能目录（如 ~/.dsh/skills/visual-explainer）执行 npm install playwright-core；'
    + '② 设置环境变量 PLAYWRIGHT_CORE_PATH 指向本机已有的 playwright-core 目录（例如 D:\\node_modules\\playwright-core）',
  );
}

function findChromeExecutable(extra = '') {
  const candidates = [
    extra,
    process.env.MOSHUO_CHROME_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'D:\\Programs\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
  ].filter(Boolean);
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  throw new Error('未找到本机 Chrome / Edge，请在轨道目录 config.json 的 publish.chromePath 中指定浏览器可执行文件路径');
}

/**
 * 以持久化 Profile 启动浏览器（设备指纹与登录态稳定）。
 * 默认强制直连，不走系统代理：出口就是本机真实出口，出口自检与保存草稿的请求同路径。
 * cfg：{ chromePath, profileDir, headless, windowSize, proxyServer? }
 */
async function launchProfileContext(cfg, opts = {}) {
  const { chromium } = loadPlaywright();
  const executablePath = findChromeExecutable(cfg.chromePath);
  const profileDir = expandHome(cfg.profileDir);
  fs.mkdirSync(profileDir, { recursive: true });
  const [w, h] = String(cfg.windowSize || '1440,900').split(',').map(n => Number(n) || 1440);
  const context = await chromium.launchPersistentContext(profileDir, {
    executablePath,
    headless: Boolean(opts.headless ?? cfg.headless),
    viewport: null,
    ignoreDefaultArgs: ['--enable-automation'],
    args: [
      ...(cfg.proxyServer ? [`--proxy-server=${cfg.proxyServer}`] : ['--no-proxy-server', '--proxy-bypass-list=*']),
      '--disable-blink-features=AutomationControlled',
      '--no-first-run',
      '--no-default-browser-check',
      `--window-size=${w},${h}`,
    ],
  });
  await context.addInitScript(() => {
    Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
  });
  const page = context.pages()[0] || (await context.newPage());
  return { context, page, executablePath, profileDir };
}

/** 临时上下文（无登录态），只用于出口自检这类不需要账号的步骤。 */
async function launchTempContext(cfg = {}) {
  const { chromium } = loadPlaywright();
  const browser = await chromium.launch({
    executablePath: findChromeExecutable(cfg.chromePath),
    headless: true,
    args: ['--no-proxy-server', '--proxy-bypass-list=*'],
  });
  const page = await browser.newPage();
  return { browser, page };
}

/** 截图到 filePath；filePath 为空或截图失败时返回空串，不中断流程。 */
function safeScreenshot(page, filePath) {
  if (!filePath) return Promise.resolve('');
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  return page.screenshot({ path: filePath }).then(() => filePath, () => '');
}

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

module.exports = { expandHome, loadPlaywright, findChromeExecutable, launchProfileContext, launchTempContext, safeScreenshot, sleep };
