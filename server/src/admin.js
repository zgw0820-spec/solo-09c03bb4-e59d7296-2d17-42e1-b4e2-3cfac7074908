'use strict';

// 网管操作端：网页 + 管理 API（HTTP，独立于 mTLS 端口）。

const http = require('http');
const { sendJson, readBody } = require('./util');
const { renderPage } = require('./page');
const sched = require('./schedule');

const FP_RE = /^[0-9A-F]{2}(:[0-9A-F]{2}){31}$/; // SHA-256 指纹 AA:BB:...

function createAdminServer(store) {
  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');

      if (req.method === 'GET' && url.pathname === '/healthz') {
        return sendJson(res, 200, { ok: true });
      }

      if (req.method === 'GET' && url.pathname === '/') {
        const html = renderPage();
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        return res.end(html);
      }

      if (req.method === 'GET' && url.pathname === '/api/state') {
        return sendJson(res, 200, store.publicState());
      }

      if (req.method === 'POST' && url.pathname === '/api/revoke') {
        const raw = await readBody(req);
        let body;
        try {
          body = JSON.parse(raw.toString('utf8') || '{}');
        } catch {
          return sendJson(res, 400, { error: 'invalid JSON body' });
        }
        const fingerprint = String(body.fingerprint || '').trim().toUpperCase();
        if (!FP_RE.test(fingerprint)) {
          return sendJson(res, 400, {
            error: 'fingerprint 必须是 SHA-256 格式（AA:BB:... 共 32 字节）',
          });
        }
        if (store.isRevoked(fingerprint)) {
          return sendJson(res, 409, { error: '该证书已处于停用状态' });
        }
        const reason = String(body.reason || '').slice(0, 200);
        const rec = store.revoke(fingerprint, reason);
        return sendJson(res, 200, { ok: true, revocation: rec });
      }

      // 保存错峰排班（整版替换；校验时段合法且互不重叠；下一轮生效）
      if (req.method === 'POST' && url.pathname === '/api/schedule') {
        const raw = await readBody(req);
        let body;
        try {
          body = JSON.parse(raw.toString('utf8') || '{}');
        } catch {
          return sendJson(res, 400, { error: 'invalid JSON body' });
        }
        const inSlots = body && body.slots;
        const normalized = {};
        if (inSlots && typeof inSlots === 'object' && !Array.isArray(inSlots)) {
          for (const [cn, slot] of Object.entries(inSlots)) {
            const key = String(cn).trim();
            if (!key) continue;
            normalized[key] = {
              startSec: Number(slot && slot.startSec),
              endSec: Number(slot && slot.endSec),
            };
          }
        }
        try {
          sched.validateSlots(normalized);
        } catch (err) {
          return sendJson(res, err.statusCode || 400, { error: err.message });
        }
        const rev = store.saveSchedule(normalized);
        return sendJson(res, 200, {
          ok: true,
          effectiveRound: rev.effectiveRound,
          slots: rev.slots,
          hint: `排班已保存，从第 ${rev.effectiveRound} 轮（下一轮）起生效；当前轮仍按旧排班执行`,
        });
      }

      return sendJson(res, 404, { error: 'not found' });
    } catch (err) {
      return sendJson(res, err.statusCode || 500, { error: err.message || 'internal error' });
    }
  });
}

module.exports = { createAdminServer };
