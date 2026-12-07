'use strict';

// 样例巡检终端：持客户端证书，通过 keep-alive 复用同一条 HTTPS 连接，
// 按接收端下发的【错峰排班】在自己的时段内执行
//   上传(受理) → 收尾(提交) → 取回执。
//
// 关键行为：
//   - 终端不自行计算轮次，先 GET /v1/schedule，时间口径完全以接收端为准；
//   - 没轮到自己的时段就 sleep 到窗口起点，两台终端同时重启也不会同时起报；
//   - 错过时段（409 outside reporting slot）→ 等响应里的下一个窗口；
//   - 本轮已受理过（409 round quota already used）→ 等下一轮；
//   - 正文未发完断线不占名额，同一窗口内可重试（最多 RETRIES 次）；
//   - 受理之后的收尾/取回执允许跨时段（接收端不做时段检查）。

const fs = require('fs');
const https = require('https');

const TERMINAL_NAME = process.env.TERMINAL_NAME || 'terminal-a';
const SERVER_URL = process.env.SERVER_URL || 'https://localhost:8443';
const CERT_FILE = process.env.CERT_FILE || `./certs/${TERMINAL_NAME}.crt`;
const KEY_FILE = process.env.KEY_FILE || `./certs/${TERMINAL_NAME}.key`;
const CA_FILE = process.env.CA_FILE || './certs/ca.crt';
const RETRIES = Number(process.env.RETRIES || 3);     // 同一窗口内断线重试次数
const POLL_MS = Number(process.env.POLL_MS || 500);    // 等待窗口时的查询粒度

const agent = new https.Agent({
  keepAlive: true,
  maxSockets: 1, // 强制单连接，直观展示“同一连接连续上传”
  cert: fs.readFileSync(CERT_FILE),
  key: fs.readFileSync(KEY_FILE),
  ca: fs.readFileSync(CA_FILE),
});

function call(method, path, body) {
  return new Promise((resolve, reject) => {
    const u = new URL(SERVER_URL);
    let sock = null;
    const req = https.request(
      {
        hostname: u.hostname,
        port: u.port,
        path,
        method,
        agent,
        headers: { 'content-type': 'application/json' },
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
    req.on('socket', (s) => { sock = s; }); // 复用连接时也会触发，拿到的是同一条 socket
    req.on('error', reject);
    if (body !== undefined) req.write(JSON.stringify(body));
    req.end();
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));
const log = (msg) => console.log(`[${new Date().toISOString()}] [${TERMINAL_NAME}] ${msg}`);

// 查询排班并休眠到本终端的起报窗口；返回进入窗口时的排班信息
async function waitForSlot() {
  for (;;) {
    const sc = await call('GET', '/v1/schedule');
    if (sc.status !== 200) {
      log(`查询排班失败 HTTP ${sc.status}，${POLL_MS}ms 后重试`);
      await sleep(POLL_MS * 4);
      continue;
    }
    const info = sc.json;
    if (!info.slot) {
      log('未被排班（slot=null），5 秒后重新查询');
      await sleep(5000);
      continue;
    }
    // 以服务端时间为准估算本地等待时长（容器间时钟一般一致；误差只影响提前量，判定仍在服务端）
    const localNow = Date.now();
    const skew = info.serverTimeMs - localNow;
    const waitMs = info.nextWindowStartMs - (localNow + skew);
    if (waitMs > POLL_MS) {
      log(`第 ${info.round} 轮时段 ${info.slot.startSec}s-${info.slot.endSec}s 未到，休眠 ${waitMs}ms 到 ${new Date(info.nextWindowStartMs).toISOString()}（本轮已受理=${info.acceptedThisRound}）`);
      await sleep(waitMs);
      continue;
    }
    log(`进入起报窗口：第 ${info.round} 轮时段 [${info.slot.startSec}s,${info.slot.endSec}s)（localPort=${sc.localPort}）`);
    return info;
  }
}

let seq = 0;
let running = true;

async function uploadOnce(payload) {
  // 单独的请求对象，便于在“正文发一半”时主动 destroy 模拟断线（自测/演示用 FAULT_ABORT 控制）
  return new Promise((resolve, reject) => {
    const u = new URL(SERVER_URL);
    let sock = null;
    const data = JSON.stringify(payload);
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
    req.on('error', reject);
    if (process.env.FAULT_ABORT === '1') {
      // 故障注入：请求头先发出，正文写一半主动断连
      req.write(data.slice(0, Math.max(1, Math.floor(data.length / 2))));
      setTimeout(() => {
        log('【故障注入】正文发送一半主动断开连接');
        req.destroy();
      }, 200);
      return;
    }
    req.end(data);
  });
}

async function cycle() {
  seq += 1;
  const n = seq;
  const payload = {
    kind: 'inspection-report',
    terminal: TERMINAL_NAME,
    seq: n,
    metrics: {
      checkpoint: 'CP-' + (1 + Math.floor(Math.random() * 8)),
      temperature: +(15 + Math.random() * 20).toFixed(1),
      humidity: +(30 + Math.random() * 60).toFixed(1),
      battery: +(60 + Math.random() * 40).toFixed(0),
    },
    ts: new Date().toISOString(),
  };

  // 1. 等到自己的排班窗口
  const info = await waitForSlot();

  // 2. 窗口内上传（断线可重试；409 则按服务端指示等下一轮）
  let up = null;
  for (let attempt = 1; attempt <= RETRIES; attempt += 1) {
    try {
      up = await uploadOnce(payload);
    } catch (err) {
      // 断线类错误：正文未收齐不占名额，窗口内重试
      log(`上传 #${n} 第 ${attempt} 次断线: ${err.message}（不占名额，窗口内重试）`);
      await sleep(POLL_MS * 2);
      continue;
    }
    if (up.status === 201) break;
    if (up.status === 409) {
      log(`上传 #${n} 被排班拒绝: HTTP 409 ${up.json.error || ''} ${up.json.hint || ''}（等下一时段）`);
      return;
    }
    if (up.status === 403) {
      log(`上传 #${n} 被拒绝: HTTP 403 ${up.json.error || ''}`);
      return;
    }
    log(`上传 #${n} 被拒绝: HTTP ${up.status} ${up.json.error || ''}`);
    return;
  }
  if (!up || up.status !== 201) {
    log(`上传 #${n} 重试 ${RETRIES} 次仍未成功，本轮放弃，等下一轮`);
    return;
  }

  const id = up.json.uploadId;
  log(`上传 #${n} 已受理: id=${id.slice(0, 8)}… 第${up.json.round}轮 时段[${up.json.slot.startSec}s,${up.json.slot.endSec}s) (localPort=${up.localPort})`);

  // 3. 收尾 / 取回执：允许跨时段，接收端对这两个动作不做排班检查
  const fin = await call('POST', `/v1/uploads/${id}/finalize`);
  if (fin.status !== 200) {
    log(`上传 #${n} (${id.slice(0, 8)}…) 收尾失败: HTTP ${fin.status} ${fin.json.error || ''}`);
    return;
  }
  const rc = await call('GET', `/v1/uploads/${id}/receipt`);
  log(`上传 #${n} 完成: id=${id.slice(0, 8)}… 回执=${fin.json.receipt.receiptId.slice(0, 8)}… 取回执HTTP=${rc.status} (localPort=${up.localPort})`);
}

async function loop() {
  log(`启动，目标 ${SERVER_URL}，证书 ${CERT_FILE}，按接收端排班时段起报（复用同一连接）`);
  while (running) {
    try {
      await cycle();
    } catch (err) {
      log(`循环异常: ${err.message}`);
      await sleep(2000);
    }
  }
}

process.on('SIGTERM', () => { running = false; });
process.on('SIGINT', () => { running = false; });
loop();
