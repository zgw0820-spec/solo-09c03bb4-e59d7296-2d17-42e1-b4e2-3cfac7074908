'use strict';

// 网管操作网页（单页，原生 JS，3 秒自动刷新；轮次倒计时 1 秒一跳）。

function renderPage() {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>巡检终端管理台：证书停用 + 错峰排班</title>
<style>
  :root { color-scheme: light; }
  body { font-family: system-ui, "PingFang SC", "Microsoft YaHei", sans-serif; margin: 0; background: #f4f6f8; color: #1f2933; }
  header { background: #1f3a5f; color: #fff; padding: 14px 24px; }
  header h1 { font-size: 18px; margin: 0; }
  header .sub { font-size: 12px; opacity: .85; margin-top: 4px; }
  main { max-width: 1080px; margin: 20px auto; padding: 0 16px; }
  section { background: #fff; border: 1px solid #e2e8f0; border-radius: 8px; padding: 16px 20px; margin-bottom: 16px; }
  h2 { font-size: 15px; margin: 0 0 12px; }
  table { width: 100%; border-collapse: collapse; font-size: 13px; }
  th, td { text-align: left; padding: 7px 8px; border-bottom: 1px solid #edf2f7; vertical-align: middle; }
  th { color: #64748b; font-weight: 600; white-space: nowrap; }
  .mono { font-family: ui-monospace, Consolas, monospace; font-size: 12px; }
  .tag { display: inline-block; padding: 1px 8px; border-radius: 999px; font-size: 12px; white-space: nowrap; }
  .tag.ok { background: #dcfce7; color: #166534; }
  .tag.bad { background: #fee2e2; color: #991b1b; }
  .tag.warn { background: #fef9c3; color: #854d0e; }
  .tag.info { background: #dbeafe; color: #1e40af; }
  button { background: #1d4ed8; color: #fff; border: 0; border-radius: 6px; padding: 6px 14px; font-size: 13px; cursor: pointer; }
  button:hover { background: #1e40af; }
  button:disabled { background: #cbd5e1; cursor: default; }
  button.danger { background: #b91c1c; }
  button.danger:hover { background: #991b1b; }
  input { padding: 6px 8px; border: 1px solid #cbd5e1; border-radius: 6px; font-size: 13px; }
  input.num { width: 52px; text-align: center; }
  .row { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
  .empty { color: #94a3b8; font-size: 13px; padding: 6px 0; }
  #toast { position: fixed; top: 14px; right: 14px; padding: 10px 14px; border-radius: 8px; font-size: 13px; display: none; box-shadow: 0 4px 14px rgba(0,0,0,.15); z-index: 10; }
  #toast.ok { background: #166534; color: #fff; }
  #toast.err { background: #991b1b; color: #fff; }
  .meta { color: #64748b; font-size: 12px; }
  .bar { height: 8px; background: #e2e8f0; border-radius: 999px; overflow: hidden; margin-top: 8px; }
  .bar > div { height: 100%; background: #2563eb; transition: width .9s linear; }
  .hint { font-size: 12px; color: #64748b; margin: 8px 0 0; line-height: 1.6; }
  .pending-change { color: #b45309; font-weight: 600; }
</style>
</head>
<body>
<header>
  <h1>巡检终端管理台 · 错峰排班 / 证书停用</h1>
  <div class="sub">
    报送每 10 秒一轮 · 按请求头到达时刻判定轮次与时段（正文读完与收尾可跨时段）· 每台每轮最多受理一笔 ·
    停用按请求即时生效 · <span id="clock"></span>
  </div>
</header>
<main>
  <section>
    <h2>错峰排班（每 <span id="roundLen">10</span> 秒一轮）</h2>
    <div class="meta">
      当前第 <b id="roundNo">-</b> 轮 ·
      本轮排班修订 <span id="activeRev">-</span> ·
      待生效修订 <span id="pendingRev">-</span>
    </div>
    <div class="bar"><div id="roundBar" style="width:0%"></div></div>
    <div class="meta" id="roundEta"></div>
    <div style="margin-top:12px" id="schedule"></div>
    <p class="hint">
      时段为轮内半开区间 [起, 止)，单位秒，0 ≤ 起 &lt; 止 ≤ 10；不同终端的时段不能重叠（首尾相接可以）。<br>
      保存后<b>从下一轮起生效</b>，当前轮仍按旧排班执行；接收端重启后排班与本轮已用名额保留。终端错过自己的时段会自动等下一轮。
    </p>
  </section>

  <section>
    <h2>已知终端证书</h2>
    <div id="certs"></div>
  </section>

  <section>
    <h2>手动停用（按证书指纹）</h2>
    <div class="row">
      <input id="fp" class="mono" size="52" placeholder="SHA-256 指纹，如 3A:7F:...（共 32 字节）">
      <input id="reason" size="28" placeholder="停用原因（可选），如：终端退役">
      <button class="danger" onclick="revokeManual()">停用该证书</button>
    </div>
  </section>

  <section>
    <h2>停用记录</h2>
    <div id="revocations"></div>
  </section>

  <section>
    <h2>尚未收尾的上传（已受理、待提交）</h2>
    <div id="pending"></div>
  </section>

  <section>
    <h2>最近上传</h2>
    <div id="recent"></div>
  </section>
</main>
<div id="toast"></div>
<script>
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const shortFp = (fp) => fp ? esc(fp.split(':').slice(0, 4).join(':')) + '…' : '';
const fmtT = (t) => t ? new Date(t).toLocaleString('zh-CN', { hour12: false }) : '-';
const fmtClock = (ms) => ms == null ? '-' : new Date(ms).toLocaleTimeString('zh-CN', { hour12: false }) +
  '.' + String(new Date(ms).getMilliseconds()).padStart(3, '0');
const slotText = (s) => s ? '[' + s.startSec + 's, ' + s.endSec + 's)' : '未排班';

let latest = null; // 最近一次 /api/state 结果，供 1 秒倒计时复用

function toast(msg, ok) {
  const t = $('toast');
  t.textContent = msg;
  t.className = ok ? 'ok' : 'err';
  t.style.display = 'block';
  setTimeout(() => (t.style.display = 'none'), 3600);
}

async function revoke(fingerprint, reason) {
  const r = await fetch('/api/revoke', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ fingerprint, reason }),
  });
  const j = await r.json().catch(() => ({}));
  if (r.ok) { toast('已停用 ' + shortFp(fingerprint), true); refresh(); }
  else { toast('停用失败：' + (j.error || r.status), false); }
}

function revokeCert(fp, cn) {
  const reason = prompt('停用 ' + (cn || shortFp(fp)) + ' 的原因：', '终端退役');
  if (reason === null) return;
  revoke(fp, reason);
}

function revokeManual() {
  const fp = $('fp').value.trim().toUpperCase();
  if (!fp) return toast('请填写证书指纹', false);
  revoke(fp, $('reason').value.trim());
}

async function saveSchedule() {
  const rows = document.querySelectorAll('tr[data-cn]');
  const slots = {};
  for (const tr of rows) {
    const cn = tr.getAttribute('data-cn');
    const startSec = Number(tr.querySelector('.s-start').value);
    const endSec = Number(tr.querySelector('.s-end').value);
    slots[cn] = { startSec, endSec };
  }
  const r = await fetch('/api/schedule', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ slots }),
  });
  const j = await r.json().catch(() => ({}));
  if (r.ok) { toast(j.hint || ('排班已保存，第 ' + j.effectiveRound + ' 轮生效'), true); refresh(); }
  else { toast('排班保存失败：' + (j.error || r.status), false); }
}

function renderSchedule(s) {
  if (!s.schedule || !s.schedule.length) {
    return '<div class="empty">暂无终端（终端发起任意请求后出现；默认已为 terminal-a / terminal-b 排班）</div>';
  }
  let html = '<table><tr><th>终端 CN</th><th>当前生效时段</th><th>下一轮待生效</th><th>本轮是否已受理</th><th>下次可起报时段（绝对时间）</th>' +
    '<th>调整时段（秒，起 / 止）</th></tr>';
  for (const t of s.schedule) {
    const cur = t.slot;
    const pend = t.pendingSlot;
    const pendingHtml = pend
      ? '<span class="pending-change">' + esc(slotText(pend)) + '（第 ' + s.pendingEffectiveRound + ' 轮生效）</span>'
      : '<span class="meta">无变更</span>';
    const accepted = t.acceptedThisRound
      ? '<span class="tag warn">本轮已受理 1 笔</span>'
      : '<span class="tag ok">本轮名额可用</span>';
    html += '<tr data-cn="' + esc(t.cn) + '">' +
      '<td><b>' + esc(t.cn) + '</b></td>' +
      '<td>' + (cur ? '<span class="tag info">' + esc(slotText(cur)) + '</span>' : '<span class="tag bad">未排班</span>') + '</td>' +
      '<td>' + pendingHtml + '</td>' +
      '<td>' + accepted + '</td>' +
      '<td class="mono">' +
        (t.nextWindowStartMs == null ? '-' :
          fmtClock(t.nextWindowStartMs) + ' – ' + fmtClock(t.nextWindowEndMs) +
          '（第 ' + t.nextWindowRound + ' 轮）') +
      '</td>' +
      '<td class="row">' +
        '<input class="num s-start" type="number" min="0" max="10" step="1" value="' + (cur ? cur.startSec : 0) + '">' +
        '<span class="meta">至</span>' +
        '<input class="num s-end" type="number" min="1" max="10" step="1" value="' + (cur ? cur.endSec : 10) + '">' +
      '</td>' +
    '</tr>';
  }
  html += '</table><div style="margin-top:10px"><button onclick="saveSchedule()">保存排班（下一轮生效）</button></div>';
  return html;
}

function renderCerts(list) {
  if (!list.length) return '<div class="empty">暂无终端接入记录（终端发起任意请求后在此出现，也可用上方手动停用）</div>';
  return '<table><tr><th>证书 CN</th><th>指纹（SHA-256）</th><th>首次接入</th><th>最近接入</th><th>状态</th><th></th></tr>' +
    list.map((c) => '<tr>' +
      '<td>' + esc(c.cn || '-') + '</td>' +
      '<td class="mono" title="' + esc(c.fingerprint) + '">' + shortFp(c.fingerprint) + '</td>' +
      '<td>' + fmtT(c.firstSeen) + '</td><td>' + fmtT(c.lastSeen) + '</td>' +
      '<td>' + (c.revoked ? '<span class="tag bad">已停用</span>' : '<span class="tag ok">正常</span>') + '</td>' +
      '<td>' + (c.revoked ? '' : '<button class="danger" onclick=\\'revokeCert("' + c.fingerprint + '", ' + JSON.stringify(c.cn || '') + ')\\'>停用</button>') + '</td>' +
    '</tr>').join('') + '</table>';
}

function renderRevocations(list) {
  if (!list.length) return '<div class="empty">暂无停用记录</div>';
  return '<table><tr><th>证书 CN</th><th>指纹</th><th>原因</th><th>停用时间</th><th>停用后拦截的新上传</th></tr>' +
    list.map((r) => '<tr>' +
      '<td>' + esc(r.cn || '（未知/未接入过）') + '</td>' +
      '<td class="mono" title="' + esc(r.fingerprint) + '">' + shortFp(r.fingerprint) + '</td>' +
      '<td>' + esc(r.reason || '-') + '</td>' +
      '<td>' + fmtT(r.revokedAt) + '</td>' +
      '<td><span class="tag ' + (r.rejectedCount > 0 ? 'bad' : 'warn') + '">' + r.rejectedCount + ' 次</span></td>' +
    '</tr>').join('') + '</table>';
}

function renderPending(list) {
  if (!list.length) return '<div class="empty">暂无待收尾上传</div>';
  return '<table><tr><th>上传 ID</th><th>终端 CN</th><th>轮次</th><th>时段</th><th>大小</th><th>SHA-256</th><th>受理时间</th></tr>' +
    list.map((u) => '<tr>' +
      '<td class="mono">' + esc(u.id.slice(0, 8)) + '…</td>' +
      '<td>' + esc(u.cn || '-') + '</td>' +
      '<td>第 ' + (u.round != null ? u.round : '-') + ' 轮</td>' +
      '<td>' + (u.slot ? esc(slotText(u.slot)) : '-') + '</td>' +
      '<td>' + u.bytes + ' B</td>' +
      '<td class="mono" title="' + esc(u.sha256) + '">' + esc(u.sha256.slice(0, 12)) + '…</td>' +
      '<td>' + fmtT(u.createdAt) + '</td>' +
    '</tr>').join('') + '</table>';
}

function renderRecent(list) {
  if (!list.length) return '<div class="empty">暂无上传</div>';
  return '<table><tr><th>上传 ID</th><th>终端 CN</th><th>轮次</th><th>状态</th><th>受理时间</th><th>收尾时间</th><th>回执</th></tr>' +
    list.map((u) => '<tr>' +
      '<td class="mono">' + esc(u.id.slice(0, 8)) + '…</td>' +
      '<td>' + esc(u.cn || '-') + '</td>' +
      '<td>第 ' + (u.round != null ? u.round : '-') + ' 轮</td>' +
      '<td>' + (u.status === 'finalized' ? '<span class="tag ok">已收尾</span>' : '<span class="tag warn">待收尾</span>') + '</td>' +
      '<td>' + fmtT(u.createdAt) + '</td>' +
      '<td>' + fmtT(u.finalizedAt) + '</td>' +
      '<td class="mono">' + (u.receipt ? esc(u.receipt.receiptId.slice(0, 8)) + '…' : '-') + '</td>' +
    '</tr>').join('') + '</table>';
}

// 1 秒一跳：只更新轮次进度条与倒计时，避免整表重渲染打断输入
function tick() {
  if (!latest) return;
  const now = Date.now();
  const rms = latest.roundMs || 10000;
  const elapsed = Math.max(0, now - latest.roundStartMs);
  const pct = Math.min(100, (elapsed / rms) * 100);
  $('roundBar').style.width = pct.toFixed(1) + '%';
  const remain = Math.max(0, Math.ceil((latest.roundEndMs - now) / 1000));
  $('roundEta').textContent = '距本轮结束还有 ' + remain + ' 秒';
  if (now >= latest.roundEndMs) refresh(); // 跨轮：立刻拉新数据
}

async function refresh() {
  try {
    const r = await fetch('/api/state');
    const s = await r.json();
    latest = s;
    $('roundLen').textContent = (s.roundMs / 1000) || 10;
    $('roundNo').textContent = s.round;
    $('activeRev').textContent = s.activeEffectiveRound == null ? '-' : ('第 ' + s.activeEffectiveRound + ' 轮版');
    $('pendingRev').textContent = s.pendingEffectiveRound == null ? '无' : ('第 ' + s.pendingEffectiveRound + ' 轮版（待生效）');
    $('schedule').innerHTML = renderSchedule(s);
    $('certs').innerHTML = renderCerts(s.knownCerts);
    $('revocations').innerHTML = renderRevocations(s.revocations);
    $('pending').innerHTML = renderPending(s.pendingUploads);
    $('recent').innerHTML = renderRecent(s.recentUploads);
    $('clock').textContent = '页面刷新于 ' + new Date().toLocaleTimeString('zh-CN', { hour12: false });
    tick();
  } catch (e) {
    $('clock').textContent = '状态获取失败：' + e.message;
  }
}
refresh();
setInterval(refresh, 3000);
setInterval(tick, 1000);
</script>
</body>
</html>`;
}

module.exports = { renderPage };
