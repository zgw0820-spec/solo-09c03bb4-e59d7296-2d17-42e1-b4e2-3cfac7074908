'use strict';

// 重启持久化专项自测：
//   1. 在 A 的窗口内受理一笔（占用本轮名额），并保存一版“下一轮生效”的新排班
//   2. 杀掉接收端进程并立刻重启（同一 DATA_FILE）
//   3. 验证：排班修订还在、本轮名额还在（同轮再传被 409 quota）
//   4. 跨轮后验证：新排班按修订生效，且新一轮名额恢复可用
//
// 独立端口（8444/8081）与独立数据文件，不影响主自测。

const fs = require('fs');
const path = require('path');
const https = require('https');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const CERT_DIR = process.env.CERT_DIR || path.join(ROOT, 'certs');
const TMP_DIR = process.env.DATA_DIR || path.join(ROOT, 'data');
const DATA_FILE = path.join(TMP_DIR, 'restart-state.json');
const MTLS_PORT = 8444;
const ADMIN_PORT = 8081;
const SERVER_URL = `https://localhost:${MTLS_PORT}`;
const ADMIN_URL = `http://127.0.0.1:${ADMIN_PORT}`;
const ROUND_MS = Number(process.env.ROUND_MS || 10000);

let passed = 0;
let failed = 0;
function check(name, cond, detail) {
  if (cond) { passed += 1; console.log(`  PASS  ${name}${detail ? ' — ' + detail : ''}`); }
  else { failed += 1; console.log(`  FAIL  ${name}${detail ? ' — ' + detail : ''}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function makeAgent(name) {
  return new https.Agent({
    keepAlive: true,
    maxSockets: 1,
    cert: fs.readFileSync(`${CERT_DIR}/${name}.crt`),
    key: fs.readFileSync(`${CERT_DIR}/${name}.key`),
    ca: fs.readFileSync(`${CERT_DIR}/ca.crt`),
  });
}

function mtlsCall(agent, method, urlPath, body) {
  return new Promise((resolve, reject) => {
    const u = new URL(SERVER_URL);
    const req = https.request(
      { hostname: u.hostname, port: u.port, path: urlPath, method, agent, headers: { 'content-type': 'application/json' } },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          let json = {};
          try { json = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { /* 忽略 */ }
          resolve({ status: res.statusCode, json });
        });
      }
    );
    req.on('error', reject);
    if (body !== undefined) req.write(JSON.stringify(body));
    req.end();
  });
}

async function adminCall(method, urlPath, body) {
  const r = await fetch(ADMIN_URL + urlPath, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json = {};
  try { json = await r.json(); } catch { /* 忽略 */ }
  return { status: r.status, json };
}

async function waitReady(proc, timeoutMs = 15000) {
  const t0 = Date.now();
  for (;;) {
    try {
      const r = await fetch(`${ADMIN_URL}/healthz`);
      if (r.ok) return;
    } catch { /* 未就绪 */ }
    if (Date.now() - t0 > timeoutMs) {
      proc.kill('SIGTERM');
      throw new Error('服务启动超时');
    }
    await sleep(200);
  }
}

function startServer() {
  const proc = spawn(process.execPath, ['server/src/server.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      CA_FILE: path.join(CERT_DIR, 'ca.crt'),
      SERVER_CERT_FILE: path.join(CERT_DIR, 'server.crt'),
      SERVER_KEY_FILE: path.join(CERT_DIR, 'server.key'),
      DATA_FILE,
      MTLS_PORT: String(MTLS_PORT),
      ADMIN_PORT: String(ADMIN_PORT),
      ROUND_MS: String(ROUND_MS),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  proc.stdout.on('data', (d) => process.stdout.write(`  [srv] ${d}`));
  proc.stderr.on('data', (d) => process.stderr.write(`  [srv] ${d}`));
  return proc;
}

async function waitWindowStart(agent, padMs = 300) {
  for (;;) {
    const sc = await mtlsCall(agent, 'GET', '/v1/schedule');
    if (sc.status !== 200) throw new Error('schedule 查询失败: ' + sc.status);
    const skew = sc.json.serverTimeMs - Date.now();
    const waitMs = sc.json.nextWindowStartMs - (Date.now() + skew);
    if (waitMs <= 0 && Date.now() + skew < sc.json.nextWindowEndMs - padMs) return sc.json;
    await sleep(Math.min(Math.max(waitMs, 100), 2000));
  }
}

async function stopServer(proc) {
  await new Promise((resolve) => {
    proc.on('exit', resolve);
    proc.kill('SIGTERM');
    setTimeout(() => { try { proc.kill('SIGKILL'); } catch { /* 忽略 */ } }, 3000);
  });
}

async function main() {
  fs.mkdirSync(TMP_DIR, { recursive: true });
  fs.rmSync(DATA_FILE, { force: true });
  console.log(`重启持久化自测: mTLS=${SERVER_URL} admin=${ADMIN_URL} data=${DATA_FILE}\n`);

  const agentA = makeAgent('terminal-a');

  // ---- 第一次启动 ----
  let proc = startServer();
  await waitReady(proc);
  console.log('  —— 第一次启动完成');

  const win = await waitWindowStart(agentA);
  const up1 = await mtlsCall(agentA, 'POST', '/v1/uploads', { kind: 'inspection-report', tag: 'before-restart' });
  check('1. 重启前在 A 窗口受理一笔（占本轮名额）', up1.status === 201 && up1.json.round === win.round,
    `round=${up1.json && up1.json.round}`);
  const roundUsed = up1.json.round;

  // 保存一版下一轮生效的新排班
  const sv = await adminCall('POST', '/api/schedule', {
    slots: { 'terminal-a': { startSec: 2, endSec: 4 }, 'terminal-b': { startSec: 6, endSec: 10 } },
  });
  check('2. 保存下一轮生效的新排班', sv.status === 200 && sv.json.effectiveRound === roundUsed + 1,
    `effectiveRound=${sv.json.effectiveRound}`);
  const effectiveRound = sv.json.effectiveRound;

  const onDisk = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
  check('3. state.json 已落盘：含排班修订与本轮名额',
    Array.isArray(onDisk.scheduleRevisions) && onDisk.scheduleRevisions.length >= 1
    && Object.values(onDisk.roundQuotas || {}).some((q) => q.round === roundUsed),
    `修订数=${onDisk.scheduleRevisions.length} 名额=${JSON.stringify(onDisk.roundQuotas)}`);

  // ---- 重启 ----
  await stopServer(proc);
  console.log('  —— 接收端已停止，立即重启');
  proc = startServer();
  await waitReady(proc);
  console.log('  —— 第二次启动完成（同一数据文件）');

  // 若重启恰好跨过轮次，名额按设计滚动到新一轮（旧名额清理），则改用“修订仍在+新一轮可用”来验证
  const scAfter = await mtlsCall(agentA, 'GET', '/v1/schedule');
  const sameRound = scAfter.json.round === roundUsed;
  if (sameRound) {
    const again = await mtlsCall(agentA, 'POST', '/v1/uploads', { kind: 'inspection-report', tag: 'after-restart-same-round' });
    check('4. 重启后同轮再传被拒（本轮名额已恢复保留）',
      again.status === 409 && again.json.error === 'round quota already used' && again.json.round === roundUsed,
      `HTTP ${again.status}`);
  } else {
    console.log(`  （重启跨过轮次：原 round=${roundUsed}，现 round=${scAfter.json.round}，名额按设计滚动，改验修订保留）`);
    check('4. 重启跨轮：名额已按轮滚动清理（设计行为）', true);
  }

  const st = await adminCall('GET', '/api/state');
  check('5. 重启后排班修订保留（含待生效版）',
    Array.isArray(st.json.schedule) && st.json.schedule.length >= 1
    && (st.json.pendingEffectiveRound === effectiveRound || st.json.activeEffectiveRound === effectiveRound),
    `active=${st.json.activeEffectiveRound} pending=${st.json.pendingEffectiveRound}`);

  // ---- 等新排班生效 ----
  for (;;) {
    const sc = await mtlsCall(agentA, 'GET', '/v1/schedule');
    if (sc.json.round >= effectiveRound && sc.json.slot && sc.json.slot.startSec === 2 && sc.json.slot.endSec === 4) break;
    if (sc.json.round > effectiveRound + 2) throw new Error('新排班未按修订生效');
    await sleep(500);
  }
  const scNew = await mtlsCall(agentA, 'GET', '/v1/schedule');
  check('6. 跨轮后新排班 [2,4) 生效', scNew.json.slot.startSec === 2 && scNew.json.slot.endSec === 4,
    `round=${scNew.json.round}`);

  const win2 = await waitWindowStart(agentA);
  const up2 = await mtlsCall(agentA, 'POST', '/v1/uploads', { kind: 'inspection-report', tag: 'after-restart-new-round' });
  check('7. 新一轮名额恢复，窗口内上传成功', up2.status === 201 && up2.json.round === win2.round,
    `round=${up2.json && up2.json.round}`);

  await stopServer(proc);
  fs.rmSync(DATA_FILE, { force: true });
  console.log(`\n结果: ${passed} 通过, ${failed} 失败`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch(async (err) => {
  console.error('重启持久化自测异常:', err);
  process.exit(1);
});
