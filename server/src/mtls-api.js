'use strict';

// 双向 TLS 接收端（终端侧 API）。
//
// 关键点：TLS 握手只在连接建立时验证证书是否由 CA 签发；
// “证书是否已停用”必须在【每个请求】到达时重新判断——
// 这样即使终端复用早已建立的 HTTPS 连接，停用后的新上传照样被拒绝。
// 而“停用前已受理（accepted）的上传”允许继续收尾（finalize）并取回回执，
// 因此 finalize / receipt 路由【不做】停用检查，只校验上传归属同一证书。

const crypto = require('crypto');
const sched = require('./schedule');
const { sendJson, readBody } = require('./util');

async function handleMtlsRequest(req, res, store) {
  const url = new URL(req.url, 'https://localhost');
  const cert = req.socket.getPeerCertificate();
  if (!cert || !cert.fingerprint256) {
    return sendJson(res, 401, { error: 'client certificate required' });
  }
  const fp = cert.fingerprint256;
  const cn = (cert.subject && cert.subject.CN) || 'unknown';
  store.touchCert(fp, cn);

  // 连通性探测：不拦截，但会告知该证书是否已停用（便于演示对照）
  if (req.method === 'GET' && url.pathname === '/v1/ping') {
    return sendJson(res, 200, {
      ok: true,
      cn,
      fingerprint: fp,
      revoked: store.isRevoked(fp),
      now: new Date().toISOString(),
    });
  }

  // 终端查询自己的排班：终端不自行猜轮次，一切时间口径以接收端返回为准
  if (req.method === 'GET' && url.pathname === '/v1/schedule') {
    const now = Date.now();
    const round = sched.roundAt(now);
    const active = store.activeSchedule(now);
    const slot = active.slots[cn] || null;
    const quota = store.quotaFor(fp, round);
    const win = sched.nextWindow(now, slot, Boolean(quota));
    return sendJson(res, 200, {
      cn,
      fingerprint: fp,
      serverTimeMs: now,
      roundMs: sched.ROUND_MS,
      round,
      roundStartMs: sched.roundStartMs(round),
      roundEndMs: sched.roundEndMs(round),
      slot, // 本终端当前生效时段（轮内秒），null 表示未排班
      acceptedThisRound: Boolean(quota),
      // 下次可起报窗口（绝对毫秒）；已在窗口内则 startMs 即当前时刻附近
      nextWindowStartMs: win ? win.startMs : null,
      nextWindowEndMs: win ? win.endMs : null,
    });
  }

  // 新上传（受理）—— 停用检查、排班判定都在这里，按【请求头到达时刻】执行
  if (req.method === 'POST' && url.pathname === '/v1/uploads') {
    if (store.isRevoked(fp)) {
      store.bumpRejected(fp);
      return sendJson(res, 403, {
        error: 'certificate revoked',
        fingerprint: fp,
        hint: '该证书已被网管停用，新上传被拒绝',
      });
    }

    // —— 排班判定：以请求头到达时刻为准（正文读完/收尾允许跨时段）——
    const headerMs = Date.now();
    const round = sched.roundAt(headerMs);
    const { slots } = store.activeSchedule(headerMs);
    const slot = slots[cn] || null;
    if (!slot) {
      return sendJson(res, 409, {
        error: 'terminal not scheduled',
        round,
        hint: '该终端未被排班，请联系网管在管理页设置起报时段',
      });
    }
    if (!sched.inSlot(slot, sched.offsetAt(headerMs))) {
      const win = sched.nextWindow(headerMs, slot, Boolean(store.quotaFor(fp, round)));
      return sendJson(res, 409, {
        error: 'outside reporting slot',
        round,
        slot,
        headerTime: new Date(headerMs).toISOString(),
        nextWindowStartMs: win ? win.startMs : null,
        nextWindowEndMs: win ? win.endMs : null,
        hint: `当前轮次 ${round} 的起报时段为 [${slot.startSec}s,${slot.endSec}s)，请等到下一时段`,
      });
    }
    if (store.quotaFor(fp, round)) {
      const win = sched.nextWindow(headerMs, slot, true);
      return sendJson(res, 409, {
        error: 'round quota already used',
        round,
        slot,
        nextWindowStartMs: win ? win.startMs : null,
        nextWindowEndMs: win ? win.endMs : null,
        hint: `本轮（第 ${round} 轮）已受理过一笔，每轮最多一笔，请等下一轮`,
      });
    }

    // —— 读正文：未收齐就断线不占名额（readBody 以 aborted 拒绝，下面不写任何状态）——
    let raw;
    try {
      raw = await readBody(req);
    } catch (err) {
      if (err.statusCode === 413) return sendJson(res, 413, { error: err.message });
      // 客户端中途断线：名额未占用，终端可在同一时段内重试
      console.log(`[mtls] 上传正文未收齐（断线），不占名额: cn=${cn} round=${round} reason=${err.message}`);
      if (!res.headersSent) {
        sendJson(res, 400, { error: 'request body incomplete', round, slot, quotaUsed: false });
      }
      return;
    }

    let meta = {};
    try {
      meta = JSON.parse(raw.toString('utf8') || '{}');
    } catch {
      return sendJson(res, 400, { error: 'invalid JSON body' });
    }

    // 正文完整收齐才占名额（同步持久化，重启后本轮名额仍在）
    if (!store.tryUseQuota(fp, round, cn)) {
      const win = sched.nextWindow(Date.now(), slot, true);
      return sendJson(res, 409, {
        error: 'round quota already used',
        round,
        nextWindowStartMs: win ? win.startMs : null,
        nextWindowEndMs: win ? win.endMs : null,
      });
    }

    const id = crypto.randomUUID();
    const sha256 = crypto.createHash('sha256').update(raw).digest('hex');
    store.createUpload({
      id,
      fingerprint: fp,
      cn,
      kind: typeof meta.kind === 'string' ? meta.kind.slice(0, 64) : 'unknown',
      bytes: raw.length,
      sha256,
      status: 'accepted', // 已受理，待收尾
      round,               // 受理轮次（按请求头时刻判定）
      slot,                // 受理时所属时段
      headerAt: new Date(headerMs).toISOString(),
      createdAt: new Date().toISOString(),
      finalizedAt: null,
      receipt: null,
    });
    return sendJson(res, 201, {
      uploadId: id,
      status: 'accepted',
      round,
      slot,
    });
  }

  // 收尾（提交）—— 停用前已受理的上传仍可完成；仅校验归属
  const mFinalize = url.pathname.match(/^\/v1\/uploads\/([0-9a-fA-F-]{36})\/finalize$/);
  if (req.method === 'POST' && mFinalize) {
    const u = store.getUpload(mFinalize[1]);
    if (!u) return sendJson(res, 404, { error: 'upload not found' });
    if (u.fingerprint !== fp) {
      return sendJson(res, 403, { error: 'upload belongs to a different certificate' });
    }
    if (u.status === 'finalized') {
      // 幂等：重复收尾直接返回原回执
      return sendJson(res, 200, { uploadId: u.id, status: 'finalized', receipt: u.receipt });
    }
    const issuedAt = new Date().toISOString();
    const receipt = {
      receiptId: crypto.randomUUID(),
      uploadId: u.id,
      sha256: u.sha256,
      bytes: u.bytes,
      issuedAt,
      // HMAC 签收，便于终端校验回执确实出自本接收端
      signature: crypto
        .createHmac('sha256', store.serverSecret())
        .update(`${u.id}.${u.sha256}.${issuedAt}`)
        .digest('hex'),
    };
    store.updateUpload(u.id, { status: 'finalized', finalizedAt: issuedAt, receipt });
    return sendJson(res, 200, { uploadId: u.id, status: 'finalized', receipt });
  }

  // 取回执 —— 同样不做停用检查
  const mReceipt = url.pathname.match(/^\/v1\/uploads\/([0-9a-fA-F-]{36})\/receipt$/);
  if (req.method === 'GET' && mReceipt) {
    const u = store.getUpload(mReceipt[1]);
    if (!u) return sendJson(res, 404, { error: 'upload not found' });
    if (u.fingerprint !== fp) {
      return sendJson(res, 403, { error: 'upload belongs to a different certificate' });
    }
    if (u.status !== 'finalized') {
      return sendJson(res, 409, { error: 'upload not finalized yet', status: u.status });
    }
    return sendJson(res, 200, { uploadId: u.id, receipt: u.receipt });
  }

  return sendJson(res, 404, { error: 'not found' });
}

module.exports = { handleMtlsRequest };
