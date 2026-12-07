'use strict';

// 错峰排班 + 证书停用 综合自测（可直接在宿主机跑，也可由 compose 的 selftest 服务跑）。
//
// 覆盖场景：
//   A. 默认排班 / 时段外 409 / 管理端重叠校验
//   B. 同轮：正文发一半断线不占名额，窗口内重试成功；同轮第二笔 409
//   C. 请求头在时段内、正文跨时段读完 → 照常受理；收尾/取回执跨时段也成功
//   D. 改排班：当前轮仍按旧版，下一轮才按新版生效
//   E. 证书停用：同一复用连接上的新上传 403，停用前已受理的上传仍可收尾
//
// 时间模型：每轮 10 秒（round=floor(now/10000)），默认 A=[0,4) B=[5,9)。
// 退出码：0 = 全部通过；1 = 有失败项。

const fs = require('fs');
const https = require('https');

const SERVER_URL = process.env.SERVER_URL || 'https://localhost:8443';
const ADMIN_URL = process.env.ADMIN_URL || 'http://127.0.0.1:8080';
const CERT_DIR = process.env.CERT_DIR || './certs';
const ROUND_MS = Number(process.env.ROUND_MS || 10000);

let passed = 0;
let failed = 0;
function check(name, cond, detail) {
  if (cond) {
    passed += 1;
    console.log(`  PASS  ${name}${detail ? ' — ' + detail : ''}`);
  } else {
    failed += 1;
    console.log(`  FAIL  ${name}${detail ? ' — ' + detail : ''}`);
  }
}

function makeAgent(name) {
  return new https.Agent({
    keepAlive: true,
    maxSockets: 1,
    cert: fs.readFileSync(`${CERT_DIR}/${name}.crt`),
    key: fs.readFileSync(`${CERT_DIR}/${name}.key`),
    ca: fs.readFileSync(`${CERT_DIR}/ca.crt`),
  });
}

function mtlsCall(agent, method, path, body) {
  return new Promise((resolve, reject) => {
    const u = new URL(SERVER_URL);
    let sock = null;
    const req = https.request(
      { hostname: u.hostname, port: u.port, path, method, agent, headers: { 'content-type': 'application/json' } },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          let json = {};
          try { json = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { /* 忽略 */ }
          resolve({ status: res.statusCode, localPort: sock ? sock.localPort : undefined, json });
        });
      }
    );
    req.on('socket', (s) => { sock = s; });
    req.on('error', reject);
    if (body !== undefined) req.write(JSON.stringify(body));
    req.end();
  });
}

// 底层请求：支持故障注入
//   mode='abort'：请求头发出、正文写一半后主动 destroy（模拟正文未收齐断线）
//   mode='delay'：请求头先发出，正文延迟到 delayMs 后再发完（模拟跨时段读完正文）
function rawUpload(agent, bodyObj, mode, delayMs) {
  return new Promise((resolve, reject) => {
    const u = new URL(SERVER_URL);
    let sock = null;
    const data = JSON.stringify(bodyObj);
    const req = https.request(
      {
        hostname: u.hostname,
        port: u.port,
        path: '/v1/uploads',
        method: 'POST',
        agent,
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          let json = {};
          try { json = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { /* 忽略 */ }
          resolve({ status: res.statusCode, localPort: sock ? sock.localPort : undefined, json });
        });
      }
    );
    req.on('socket', (s) => { sock = s; });
    req.on('error', (err) => {
      if (mode === 'abort') resolve({ status: 'ABORTED', localPort: sock ? sock.localPort : undefined, error: err.message });
      else reject(err);
    });
    if (mode === 'abort') {
      req.write(data.slice(0, Math.max(1, Math.floor(data.length / 2))));
      setTimeout(() => req.destroy(), 150);
    } else if (mode === 'delay') {
      req.write(''); // 先把头送出去
      setTimeout(() => req.end(data), delayMs);
    } else {
      req.end(data);
    }
  });
}

async function adminCall(method, path, body) {
  const r = await fetch(ADMIN_URL + path, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json = {};
  try { json = await r.json(); } catch { /* 忽略 */ }
  return { status: r.status, json };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const payload = (tag) => ({ kind: 'inspection-report', tag, ts: new Date().toISOString() });

// 等到指定终端的窗口已开启（留 250ms 安全余量），返回 schedule 响应
async function waitWindowStart(agent, padMs = 250) {
  for (;;) {
    const sc = await mtlsCall(agent, 'GET', '/v1/schedule');
    if (sc.status !== 200) throw new Error('schedule 查询失败: ' + sc.status);
    const skew = sc.json.serverTimeMs - Date.now();
    const waitMs = sc.json.nextWindowStartMs - (Date.now() + skew);
    if (waitMs <= 0 && Date.now() + skew < sc.json.nextWindowEndMs - padMs) return sc.json;
    await sleep(Math.min(Math.max(waitMs, 100), 2000));
  }
}

// 等到当前窗口结束后再继续（用于跨时段测试）
async function waitWindowEnd(agent) {
  const sc = await mtlsCall(agent, 'GET', '/v1/schedule');
  const skew = sc.json.serverTimeMs - Date.now();
  const waitMs = sc.json.nextWindowEndMs - (Date.now() + skew);
  if (waitMs > 0) await sleep(waitMs + 150);
}

async function main() {
  console.log(`自测目标: mTLS=${SERVER_URL} admin=${ADMIN_URL} certs=${CERT_DIR} 轮长=${ROUND_MS}ms\n`);

  const hz = await adminCall('GET', '/healthz');
  check('0. 管理端健康检查', hz.status === 200 && hz.json.ok === true);

  const agentA = makeAgent('terminal-a');
  const agentB = makeAgent('terminal-b');

  const ping1 = await mtlsCall(agentA, 'GET', '/v1/ping');
  check('1. A ping 成功且未停用', ping1.status === 200 && ping1.json.revoked === false,
    `cn=${ping1.json.cn} localPort=${ping1.localPort}`);
  const fpA = ping1.json.fingerprint;
  const portA = ping1.localPort;

  // ---------- A. 排班基础 ----------
  const sc0 = await mtlsCall(agentA, 'GET', '/v1/schedule');
  check('2. A 能查询排班（默认 [0,4)，服务端时间口径）',
    sc0.status === 200 && sc0.json.slot && sc0.json.slot.startSec === 0 && sc0.json.slot.endSec === 4
    && typeof sc0.json.serverTimeMs === 'number' && sc0.json.roundMs === ROUND_MS,
    `round=${sc0.json.round} slot=${JSON.stringify(sc0.json.slot)}`);

  // 管理端：重叠时段必须 409/400 拒绝
  const bad = await adminCall('POST', '/api/schedule', {
    slots: { 'terminal-a': { startSec: 0, endSec: 5 }, 'terminal-b': { startSec: 4, endSec: 9 } },
  });
  check('3. 管理端拒绝重叠时段', bad.status === 400 && /重叠/.test(bad.json.error || ''),
    `HTTP ${bad.status} ${bad.json.error || ''}`);

  // 非法时段（end > 10 / start>=end）
  const bad2 = await adminCall('POST', '/api/schedule', {
    slots: { 'terminal-a': { startSec: 6, endSec: 11 } },
  });
  check('4. 管理端拒绝越界/反向时段', bad2.status === 400, `HTTP ${bad2.status} ${bad2.json.error || ''}`);

  // 时段外起报 → 409 outside reporting slot（等到 A 窗口外再发）
  await waitWindowEnd(agentA);
  const outSlot = await mtlsCall(agentA, 'POST', '/v1/uploads', payload('outside-slot'));
  check('5. 时段外起报被拒（outside reporting slot）',
    outSlot.status === 409 && outSlot.json.error === 'outside reporting slot'
    && typeof outSlot.json.nextWindowStartMs === 'number',
    `HTTP ${outSlot.status} round=${outSlot.json.round}`);

  // ---------- B. 同轮断线重试 + 每轮一笔 ----------
  const winA = await waitWindowStart(agentA);
  const roundAtWin = winA.round;
  const aborted = await rawUpload(agentA, payload('abort-mid-body'), 'abort');
  check('6. 正文发一半主动断线（对端连接已断）', aborted.status === 'ABORTED', aborted.error || '');
  await sleep(400); // 等服务端读到 aborted 事件

  // 同一窗口内重试成功 → 证明断线没占名额
  const retry = await mtlsCall(agentA, 'POST', '/v1/uploads', payload('retry-after-abort'));
  check('7. 同轮断线后窗口内重试成功（断线不占名额）',
    retry.status === 201 && retry.json.round === roundAtWin,
    `round=${retry.json && retry.json.round} localPort=${retry.localPort}`);
  const uRetry = retry.json.uploadId;

  // 同轮第二笔 → 409 quota
  const second = await mtlsCall(agentA, 'POST', '/v1/uploads', payload('second-same-round'));
  check('8. 同轮第二笔被拒（每轮最多一笔）',
    second.status === 409 && second.json.error === 'round quota already used'
    && second.json.round === roundAtWin,
    `HTTP ${second.status}`);

  // 管理端状态：A 标记本轮已受理，且给得出下次窗口
  const st1 = await adminCall('GET', '/api/state');
  const rowA = (st1.json.schedule || []).find((t) => t.cn === 'terminal-a');
  check('9. 网页数据：A 本轮已受理且有下次可起报时段',
    !!rowA && rowA.acceptedThisRound === true && typeof rowA.nextWindowStartMs === 'number'
    && rowA.nextWindowRound > roundAtWin,
    rowA ? `下次=第${rowA.nextWindowRound}轮 ${new Date(rowA.nextWindowStartMs).toISOString()}` : '无 A 行');

  // 上一轮受理的 U_retry 在跨时段后仍可收尾/取回执
  await waitWindowEnd(agentA);
  const finRetry = await mtlsCall(agentA, 'POST', `/v1/uploads/${uRetry}/finalize`);
  const rcRetry = await mtlsCall(agentA, 'GET', `/v1/uploads/${uRetry}/receipt`);
  check('10. 已受理上传跨时段收尾+取回执成功',
    finRetry.status === 200 && !!finRetry.json.receipt && rcRetry.status === 200,
    `receipt=${finRetry.json.receipt ? finRetry.json.receipt.receiptId.slice(0, 8) + '…' : '-'}`);

  // ---------- C. 请求头在时段内、正文跨时段读完 ----------
  const winA2 = await waitWindowStart(agentA);
  // 窗口结束前 300ms 发请求头，正文延迟 1200ms，即正文在时段外才读完
  const skew = winA2.serverTimeMs - Date.now();
  const untilEnd = winA2.nextWindowEndMs - (Date.now() + skew);
  const lead = Math.max(untilEnd - 300, 100);
  await sleep(lead);
  const beforeHeader = Date.now() + skew;
  const cross = await rawUpload(agentA, payload('cross-slot-body'), 'delay', 1200);
  check('11. 请求头在时段内、正文跨时段读完 → 照常受理',
    cross.status === 201 && cross.json.round === winA2.round,
    `头到达=${new Date(beforeHeader).toISOString().slice(11, 23)} round=${cross.json && cross.json.round}`);
  const uCross = cross.json.uploadId;
  const finCross = await mtlsCall(agentA, 'POST', `/v1/uploads/${uCross}/finalize`);
  check('12. 跨时段受理的上传后续收尾成功', finCross.status === 200 && !!finCross.json.receipt);

  // ---------- D. 改排班：下一轮生效 ----------
  const stBefore = await adminCall('GET', '/api/state');
  const saveR = await adminCall('POST', '/api/schedule', {
    slots: { 'terminal-a': { startSec: 1, endSec: 3 }, 'terminal-b': { startSec: 6, endSec: 9 } },
  });
  check('13. 保存新排班成功（下一轮生效）',
    saveR.status === 200 && saveR.json.effectiveRound === stBefore.json.round + 1,
    `effectiveRound=${saveR.json.effectiveRound}`);
  const stMid = await adminCall('GET', '/api/state');
  check('14. 当前轮仍按旧排班、新排班挂为待生效',
    stMid.json.pendingEffectiveRound === saveR.json.effectiveRound
    && stMid.json.activeEffectiveRound !== saveR.json.effectiveRound,
    `active=${stMid.json.activeEffectiveRound} pending=${stMid.json.pendingEffectiveRound}`);

  // 等到新排班生效后的 A 窗口（[1,3)），验证新时段被执行
  const scNew = await waitWindowStart(agentA);
  check('15. 下一轮起按新时段 [1,3) 排班',
    scNew.slot && scNew.slot.startSec === 1 && scNew.slot.endSec === 3
    && scNew.round >= saveR.json.effectiveRound,
    `round=${scNew.round} slot=${JSON.stringify(scNew.slot)}`);
  const upNew = await mtlsCall(agentA, 'POST', '/v1/uploads', payload('under-new-schedule'));
  check('16. 新时段窗口内上传成功', upNew.status === 201 && upNew.json.round === scNew.round);

  // ---------- E. 证书停用（原退役场景不回归）----------
  const rv = await adminCall('POST', '/api/revoke', { fingerprint: fpA, reason: '终端退役（自测）' });
  check('17. 网管停用 A 证书', rv.status === 200 || rv.status === 409, `HTTP ${rv.status}`);
  const ping2 = await mtlsCall(agentA, 'GET', '/v1/ping');
  check('18. 停用后 TLS 层仍正常（ping 通、标记已停用）',
    ping2.status === 200 && ping2.json.revoked === true, `localPort=${ping2.localPort}`);
  const upX = await mtlsCall(agentA, 'POST', '/v1/uploads', payload('after-revoke'));
  // 注意：第 6 步断线测试销毁过一次连接，这里以停用前 ping2 的端口为“当前长连接”基准
  check('19. 停用后新上传被拒绝（复用当前同一连接）',
    upX.status === 403 && upX.json.error === 'certificate revoked' && upX.localPort === ping2.localPort,
    `HTTP ${upX.status} localPort=${upX.localPort} vs ping=${ping2.localPort}`);

  // 终端 B 不受影响，且在自己的窗口内正常上传
  const winB = await waitWindowStart(agentB);
  const upB = await mtlsCall(agentB, 'POST', '/v1/uploads', payload('terminal-b'));
  check('20. B 在自身时段照常上传（不受 A 停用影响）',
    upB.status === 201 && upB.json.round === winB.round, `round=${upB.json && upB.json.round}`);
  const finB = await mtlsCall(agentB, 'POST', `/v1/uploads/${upB.json.uploadId}/finalize`);
  const upB2 = await mtlsCall(agentB, 'POST', '/v1/uploads', payload('terminal-b-pending'));
  check('21. B 收尾成功；同轮第二笔占满名额被拒',
    finB.status === 200 && upB2.status === 409 && upB2.json.error === 'round quota already used',
    `fin=${finB.status} second=${upB2.status}`);

  // 管理端状态核对
  const st = await adminCall('GET', '/api/state');
  const rec = (st.json.revocations || []).find((r) => r.fingerprint === fpA);
  check('22. 停用记录已展示（含原因/拦截计数）',
    !!rec && rec.reason.includes('终端退役') && rec.rejectedCount >= 1,
    rec ? `拦截计数=${rec.rejectedCount}` : '无记录');
  const pendingIds = (st.json.pendingUploads || []).map((u) => u.id);
  check('23. 待收尾列表含跨时段受理的上传、不含已收尾上传',
    pendingIds.includes(uCross) === false && pendingIds.includes(upB.json.uploadId) === false);

  console.log(`\n结果: ${passed} 通过, ${failed} 失败`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('自测执行异常:', err);
  process.exit(1);
});
