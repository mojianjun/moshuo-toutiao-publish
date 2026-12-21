'use strict';

/**
 * 发布锁。口径来源：moshuo-distribute 的 lib/core.js 的 isProcessAlive / acquireLock / releaseLock，2026-12-21 复制。
 * 同一数据目录同一时刻只允许一个发布进程：锁文件用独占创建（wx），写不进去说明有人在跑；
 * 持有者进程已经不在时视为残锁，自动清理后再试一次。取不到锁就报中文错误，绝不并发入箱。
 */

const fs = require('fs');
const path = require('path');

const nowIso = () => new Date().toISOString(); // 口径来源：moshuo-distribute 的 lib/util.js

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === 'EPERM');
  }
}

/** 取锁：{ acquired: true } 或 { acquired: false, holder }。 */
function acquireLock(lockFile) {
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = fs.openSync(lockFile, 'wx');
      fs.writeSync(fd, JSON.stringify({ pid: process.pid, startedAt: nowIso() }));
      fs.closeSync(fd);
      return { acquired: true };
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      let holder = null;
      try {
        holder = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
      } catch {
        holder = null;
      }
      if (holder && isProcessAlive(holder.pid)) return { acquired: false, holder };
      try {
        fs.unlinkSync(lockFile);
      } catch {
        // 并发清理竞态可忽略
      }
    }
  }
  return { acquired: false, holder: null };
}

/** 放锁：只删自己进程写下的锁文件。 */
function releaseLock(lockFile) {
  try {
    const holder = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
    if (holder && holder.pid === process.pid) fs.unlinkSync(lockFile);
  } catch {
    // 锁已不在
  }
}

module.exports = { isProcessAlive, acquireLock, releaseLock };
