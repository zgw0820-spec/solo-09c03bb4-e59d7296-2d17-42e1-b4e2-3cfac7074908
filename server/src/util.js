'use strict';

const MAX_BODY = 1024 * 1024; // 1 MB

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

// 读取请求体；超过限制时继续排空数据（保持连接可复用），最后以 413 拒绝。
// 对端在正文收齐前断线（aborted/close 未见 end）时以 aborted 错误拒绝，
// 由调用方保证“不占名额”。
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        tooLarge = true;
        return; // 丢弃后续数据但继续排空
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      if (tooLarge) {
        const e = new Error('payload too large (max 1MB)');
        e.statusCode = 413;
        reject(e);
      } else {
        resolve(Buffer.concat(chunks));
      }
    });
    req.on('aborted', () => fail(Object.assign(new Error('request aborted by client'), { aborted: true })));
    req.on('error', (err) => fail(err));
    // 兜底：部分 Node 版本提前关闭 socket 只触发 close
    req.on('close', () => {
      if (!settled && !req.complete) {
        fail(Object.assign(new Error('connection closed before body complete'), { aborted: true }));
      }
    });
  });
}

module.exports = { sendJson, readBody };
