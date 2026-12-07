'use strict';

// 错峰排班的时间模型与纯函数（无 IO，便于自测）。
//
// 时间模型：
//   - 报送按“轮”组织，每轮 ROUND_MS（默认 10000ms，即 10 秒）；
//   - 轮次编号 round = floor(epoch_ms / ROUND_MS)，由墙钟直接派生，
//     因此接收端重启后同一时刻仍落在同一轮，已用名额可以按轮恢复；
//   - 每台终端在轮内拥有一个半开时段 [startSec, endSec)，单位秒，0<=start<end<=10；
//   - 不同终端的时段不允许重叠（首尾相接允许，如 A=[0,5) B=[5,9)）。
//
// 排班修订（revision）：
//   网管每次保存生成一条 { effectiveRound, slots } 修订，effectiveRound=当前轮+1，
//   即“改动从下一轮生效”；判定时取 effectiveRound <= 当前轮 的最新一条。

const ROUND_MS = Number(process.env.ROUND_MS || 10000);
const ROUND_SEC = ROUND_MS / 1000;

// 首次启动（或旧数据升级）时的默认排班：A 占轮首、B 占轮中，互不重叠。
const DEFAULT_SLOTS = {
  'terminal-a': { startSec: 0, endSec: 4 },
  'terminal-b': { startSec: 5, endSec: 9 },
};

class ScheduleError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.statusCode = statusCode;
  }
}

function roundAt(tsMs) {
  return Math.floor(tsMs / ROUND_MS);
}

function roundStartMs(round) {
  return round * ROUND_MS;
}

function roundEndMs(round) {
  return (round + 1) * ROUND_MS;
}

function offsetAt(tsMs) {
  return tsMs % ROUND_MS;
}

// 取某一轮适用的排班修订（effectiveRound <= round 中最新的一条）。
function applicableRevision(revisions, round) {
  let pick = null;
  for (const rev of revisions) {
    if (rev.effectiveRound <= round && (!pick || rev.effectiveRound > pick.effectiveRound)) {
      pick = rev;
    }
  }
  return pick;
}

// 取尚未生效的排班修订（供网页展示“下一轮待生效”）。
function pendingRevision(revisions, round) {
  let pick = null;
  for (const rev of revisions) {
    if (rev.effectiveRound > round && (!pick || rev.effectiveRound < pick.effectiveRound)) {
      pick = rev;
    }
  }
  return pick;
}

function inSlot(slot, offsetMs) {
  if (!slot) return false;
  return offsetMs >= slot.startSec * 1000 && offsetMs < slot.endSec * 1000;
}

function overlaps(a, b) {
  // 半开区间：首尾相接不算重叠
  return !(a.endSec <= b.startSec || b.endSec <= a.startSec);
}

const CN_RE = /^[\w.\- ]{1,64}$/;

// 校验网管提交的整版排班，不合法直接抛 ScheduleError(400)。
function validateSlots(slots) {
  if (!slots || typeof slots !== 'object' || Array.isArray(slots)) {
    throw new ScheduleError('slots 必须是 { 终端CN: { startSec, endSec } } 形式的对象');
  }
  const entries = Object.entries(slots);
  if (entries.length === 0) {
    throw new ScheduleError('至少要保留一个终端的排班时段');
  }
  for (const [cn, slot] of entries) {
    if (!CN_RE.test(cn)) {
      throw new ScheduleError(`终端 CN 非法：${JSON.stringify(cn)}（1-64 位字母数字/空格/._-）`);
    }
    if (!slot || typeof slot !== 'object') {
      throw new ScheduleError(`${cn} 的时段格式非法`);
    }
    const { startSec, endSec } = slot;
    if (!Number.isInteger(startSec) || !Number.isInteger(endSec)
      || startSec < 0 || endSec > ROUND_SEC || startSec >= endSec) {
      throw new ScheduleError(
        `${cn} 的时段非法：要求 0 <= startSec < endSec <= ${ROUND_SEC} 的整数秒，收到 start=${startSec} end=${endSec}`
      );
    }
  }
  for (let i = 0; i < entries.length; i += 1) {
    for (let j = i + 1; j < entries.length; j += 1) {
      const [cnA, sA] = entries[i];
      const [cnB, sB] = entries[j];
      if (overlaps(sA, sB)) {
        throw new ScheduleError(
          `时段重叠：${cnA} 的 [${sA.startSec},${sA.endSec}) 与 ${cnB} 的 [${sB.startSec},${sB.endSec}) 不能重叠`
        );
      }
    }
  }
  return true;
}

// 计算某终端“下次可起报”的窗口（绝对毫秒时间戳）。
// 已在时段内且本轮未占用名额 -> 现在即可；错过时段或本轮已受理 -> 下一轮同时段。
function nextWindow(tsMs, slot, acceptedThisRound) {
  if (!slot) return null;
  const round = roundAt(tsMs);
  const off = offsetAt(tsMs);
  const startMs = slot.startSec * 1000;
  const endMs = slot.endSec * 1000;
  let targetRound = round;
  if (acceptedThisRound || off >= endMs) {
    targetRound = round + 1; // 本轮名额已用 / 已错过时段 -> 下一轮
  } else if (off < startMs) {
    targetRound = round; // 本轮时段还没到
  }
  const base = roundStartMs(targetRound);
  return {
    round: targetRound,
    startMs: base + startMs,
    endMs: base + endMs,
  };
}

function fmtSlot(slot) {
  return slot ? `[${slot.startSec}s, ${slot.endSec}s)` : null;
}

module.exports = {
  ROUND_MS,
  ROUND_SEC,
  DEFAULT_SLOTS,
  ScheduleError,
  roundAt,
  roundStartMs,
  roundEndMs,
  offsetAt,
  applicableRevision,
  pendingRevision,
  inSlot,
  overlaps,
  validateSlots,
  nextWindow,
  fmtSlot,
};
