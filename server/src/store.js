'use strict';

// 简单 JSON 文件存储：上传记录、停用记录、出现过的证书。
// 演示量级（低频写）直接同步写 + 临时文件改名，保证不写坏。

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const sched = require('./schedule');

class Store {
  constructor(file) {
    this.file = file;
    // scheduleRevisions: 错峰排班修订（每条 effectiveRound + slots）
    // roundQuotas:       本轮已用名额 { fingerprint: { round, cn } }，随轮次滚动清理
    this.state = {
      uploads: {},
      revocations: {},
      knownCerts: {},
      serverSecret: null,
      scheduleRevisions: [],
      roundQuotas: {},
    };
    this._load();
  }

  _load() {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      Object.assign(this.state, parsed);
    } catch {
      // 首次启动或文件损坏：从空状态开始
    }
    if (!this.state.serverSecret) {
      this.state.serverSecret = crypto.randomBytes(32).toString('hex');
      this.save();
    }
    // 兼容旧版数据 / 首次启动：补默认排班（当前轮立即生效），并初始化名额表
    if (!Array.isArray(this.state.scheduleRevisions)) this.state.scheduleRevisions = [];
    if (this.state.scheduleRevisions.length === 0) {
      this.state.scheduleRevisions = [{
        effectiveRound: sched.roundAt(Date.now()),
        slots: { ...sched.DEFAULT_SLOTS },
        createdAt: new Date().toISOString(),
      }];
      this.save();
    }
    if (!this.state.roundQuotas || typeof this.state.roundQuotas !== 'object') {
      this.state.roundQuotas = {};
      this.save();
    }
    // 重启恢复：丢弃上一轮遗留名额（本轮的保留，满足“重启保留本轮已用名额”）
    const cur = sched.roundAt(Date.now());
    let pruned = false;
    for (const [fp, q] of Object.entries(this.state.roundQuotas)) {
      if (!q || q.round !== cur) { delete this.state.roundQuotas[fp]; pruned = true; }
    }
    if (pruned) this.save();
  }

  save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2));
    fs.renameSync(tmp, this.file);
  }

  serverSecret() {
    return this.state.serverSecret;
  }

  // ---- 上传 ----
  createUpload(u) {
    this.state.uploads[u.id] = u;
    this.save();
    return u;
  }

  getUpload(id) {
    return this.state.uploads[id] || null;
  }

  updateUpload(id, patch) {
    const u = this.state.uploads[id];
    if (!u) return null;
    Object.assign(u, patch);
    this.save();
    return u;
  }

  pendingUploads() {
    return Object.values(this.state.uploads)
      .filter((u) => u.status === 'accepted')
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  recentUploads(limit = 20) {
    return Object.values(this.state.uploads)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, limit);
  }

  // ---- 停用 ----
  revoke(fingerprint, reason) {
    const known = this.state.knownCerts[fingerprint];
    const rec = {
      fingerprint,
      cn: known ? known.cn : null,
      reason: reason || '',
      revokedAt: new Date().toISOString(),
      rejectedCount: 0, // 停用后拦截到的新上传次数
    };
    this.state.revocations[fingerprint] = rec;
    this.save();
    return rec;
  }

  isRevoked(fingerprint) {
    return Boolean(this.state.revocations[fingerprint]);
  }

  bumpRejected(fingerprint) {
    const rec = this.state.revocations[fingerprint];
    if (rec) {
      rec.rejectedCount += 1;
      this.save();
    }
  }

  revocations() {
    return Object.values(this.state.revocations)
      .sort((a, b) => b.revokedAt.localeCompare(a.revokedAt));
  }

  // ---- 已知证书（按客户端 hello 中出现过的证书登记）----
  touchCert(fingerprint, cn) {
    const now = new Date().toISOString();
    const cur = this.state.knownCerts[fingerprint];
    if (cur) {
      cur.lastSeen = now;
      if (cn && cur.cn !== cn) cur.cn = cn;
    } else {
      this.state.knownCerts[fingerprint] = { fingerprint, cn: cn || null, firstSeen: now, lastSeen: now };
    }
    this.save();
  }

  // ---- 错峰排班 ----
  scheduleRevisions() {
    return this.state.scheduleRevisions.slice().sort((a, b) => a.effectiveRound - b.effectiveRound);
  }

  // 保存一版“下一轮生效”的排班。已存在的待生效修订（同一 effectiveRound）被替换。
  saveSchedule(slots, nowMs = Date.now()) {
    const effectiveRound = sched.roundAt(nowMs) + 1;
    this.state.scheduleRevisions = this.state.scheduleRevisions.filter(
      (r) => r.effectiveRound !== effectiveRound
    );
    const rev = {
      effectiveRound,
      slots,
      createdAt: new Date(nowMs).toISOString(),
    };
    this.state.scheduleRevisions.push(rev);
    // 只保留最近 10 条修订，避免无限增长
    if (this.state.scheduleRevisions.length > 10) {
      this.state.scheduleRevisions.sort((a, b) => a.effectiveRound - b.effectiveRound);
      this.state.scheduleRevisions = this.state.scheduleRevisions.slice(-10);
    }
    this.save();
    return rev;
  }

  activeSchedule(nowMs = Date.now()) {
    const round = sched.roundAt(nowMs);
    const rev = sched.applicableRevision(this.state.scheduleRevisions, round);
    return { round, revision: rev, slots: rev ? rev.slots : {} };
  }

  // ---- 每轮名额（每台终端每轮最多一笔）----
  quotaFor(fingerprint, round) {
    const q = this.state.roundQuotas[fingerprint];
    return q && q.round === round ? q : null;
  }

  // 仅当本轮尚未占名额时占用，返回是否占用成功（同步写盘，重启可恢复）
  tryUseQuota(fingerprint, round, cn) {
    this._pruneQuotas(round);
    const cur = this.state.roundQuotas[fingerprint];
    if (cur && cur.round === round) return false;
    this.state.roundQuotas[fingerprint] = { round, cn: cn || null, at: new Date().toISOString() };
    this.save();
    return true;
  }

  _pruneQuotas(round) {
    let pruned = false;
    for (const [fp, q] of Object.entries(this.state.roundQuotas)) {
      if (!q || q.round !== round) { delete this.state.roundQuotas[fp]; pruned = true; }
    }
    if (pruned) this.save();
  }

  roundQuotas(nowMs = Date.now()) {
    const round = sched.roundAt(nowMs);
    this._pruneQuotas(round);
    return { round, quotas: { ...this.state.roundQuotas } };
  }

  publicState() {
    const now = Date.now();
    const rev = this.state.revocations;
    const { round, quotas } = this.roundQuotas(now);
    const active = sched.applicableRevision(this.state.scheduleRevisions, round);
    const pending = sched.pendingRevision(this.state.scheduleRevisions, round);
    const slots = active ? active.slots : {};
    // 网页行集合：已知证书 CN ∪ 排班中出现的 CN
    const cns = new Set();
    Object.values(this.state.knownCerts).forEach((c) => c.cn && cns.add(c.cn));
    Object.keys(slots).forEach((cn) => cns.add(cn));
    if (pending) Object.keys(pending.slots).forEach((cn) => cns.add(cn));
    const terminals = [...cns].sort().map((cn) => {
      const slot = slots[cn] || null;
      const win = sched.nextWindow(now, slot, Boolean(slot && this._cnUsedThisRound(quotas, cn, round)));
      return {
        cn,
        slot,
        pendingSlot: pending ? (pending.slots[cn] || null) : null,
        acceptedThisRound: slot ? this._cnUsedThisRound(quotas, cn, round) : false,
        nextWindowStartMs: win ? win.startMs : null,
        nextWindowEndMs: win ? win.endMs : null,
        nextWindowRound: win ? win.round : null,
      };
    });
    return {
      now: new Date(now).toISOString(),
      nowMs: now,
      roundMs: sched.ROUND_MS,
      round,
      roundStartMs: sched.roundStartMs(round),
      roundEndMs: sched.roundEndMs(round),
      activeEffectiveRound: active ? active.effectiveRound : null,
      pendingEffectiveRound: pending ? pending.effectiveRound : null,
      schedule: terminals,
      knownCerts: Object.values(this.state.knownCerts)
        .map((c) => ({ ...c, revoked: Boolean(rev[c.fingerprint]) }))
        .sort((a, b) => a.firstSeen.localeCompare(b.firstSeen)),
      revocations: this.revocations(),
      pendingUploads: this.pendingUploads(),
      recentUploads: this.recentUploads(20),
    };
  }

  _cnUsedThisRound(quotas, cn, round) {
    return Object.values(quotas).some((q) => q && q.round === round && q.cn === cn);
  }
}

module.exports = { Store };
