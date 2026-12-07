# 巡检终端管理台：错峰排班 + 双向 TLS 接收端 + 证书停用

两台巡检终端重启后容易在同一时刻一起起报。本系统在原有“证书停用”能力之上新增**错峰排班**：

- 报送**每 10 秒为一轮**（`round = floor(epoch_ms / 10000)`，轮次由墙钟派生，重启不变）；
- 网管给每台终端各设一个**轮内起报时段**（半开区间 `[startSec, endSec)`，单位秒），两段**不能重叠**（首尾相接允许），改动**从下一轮生效**；
- 终端按排班休眠到自己的时段才发送；接收端**按收到请求头的时刻**判定轮次与时段，**正文读完和收尾可以跨时段**；
- **每台每轮最多受理一笔**；正文未收齐就断线**不占名额**，同一窗口内可重试；
- 接收端重启后**保留排班与本轮已用名额**；终端错过时段就等下一轮；
- 网页列出各终端**下次可起报的时段**和**本轮是否已受理**。

零第三方 npm 依赖，Node.js ≥ 20 即可运行；交付物含可启动的 Docker Compose。

## 组成

| 部件 | 说明 |
| --- | --- |
| `server/src/schedule.js` | 排班时间模型与纯函数：轮次换算、半开区间判定、重叠/合法性校验、下次窗口计算 |
| `server/src/server.js` | 入口：拉起 mTLS 接收端（8443）与管理网页（8080），含可靠关停（长连接不挂住 SIGTERM） |
| `server/src/mtls-api.js` | 终端侧 API：`GET /v1/schedule`（查排班）、`POST /v1/uploads`（受理，按请求头时刻判定）、`POST /v1/uploads/:id/finalize`、`GET /v1/uploads/:id/receipt`、`GET /v1/ping` |
| `server/src/admin.js` / `page.js` | 网管网页与 API：错峰排班编辑、证书列表、停用、停用记录、待收尾上传、最近上传、轮次进度条 |
| `server/src/store.js` | JSON 文件持久化：上传、停用记录、已知证书、**排班修订、每轮名额**，重启不丢 |
| `terminal/terminal.js` | 样例终端：查排班 → 休眠到自身时段 → keep-alive 单连接 上传→收尾→取回执；断线窗口内重试 |
| `scripts/gen-certs.sh` | 生成根 CA、服务器证书、terminal-a/b 客户端证书（同一 CA） |
| `test/scenario.js` | 综合自测（24 项断言，含同轮断线重试、跨时段收尾、下一轮生效） |
| `test/restart-persistence.js` | 重启持久化专项自测（7 项断言，自管服务生命周期） |
| `Dockerfile` / `docker-compose.yml` | 单一镜像 + 6 个服务（certgen/server/terminal-a/terminal-b/selftest/selftest-restart） |

## 关键设计

### 错峰排班

- **轮次由墙钟派生**：`round=floor(now/10000)`，不依赖进程内计数器，因此重启后同一时刻仍落在同一轮，名额按轮恢复。
- **排班修订（revision）机制**：每次网管保存生成一条 `{effectiveRound: 当前轮+1, slots}` 修订；判定时取 `effectiveRound <= 当前轮` 的最新一条——天然实现“改动从下一轮生效”，当前轮仍按旧版执行。
- **按请求头到达时刻判定**：Node 的请求处理在头部收齐时触发，处理器同步完成停用/时段/名额三项判定后才开始读正文；因此“请求头在时段内、正文跨时段读完”照常受理。`finalize`/`receipt` 完全不做时段检查，跨时段收尾、取回执都允许。
- **名额在正文完整收齐后才占用**：`readBody` 监听 `aborted`/`close`，正文未收齐的请求以异常结束、不写任何状态（日志记录“不占名额”）；完整收齐后通过 `tryUseQuota` 同步落盘占用。
- **终端不自行猜时间**：先 `GET /v1/schedule` 获取服务端时间、当前轮、自身时段与下次窗口绝对时间戳，按服务端口径休眠；错过时段或本轮已受理时，响应直接给出下一个窗口。
- **默认排班**：首次启动（或旧数据升级）自动写入 `terminal-a=[0,4)`、`terminal-b=[5,9)`，互不重叠，`compose up` 后立即可演示。
- **持久化与滚动**：排班修订与 `roundQuotas` 都在 `state.json`；重启时丢弃上一轮遗留名额、保留本轮名额；修订只保留最近 10 条。

### 证书停用（原有能力，保持不回归）

- **停用按请求判定，而非按连接判定**：TLS 握手只验证“证书由本 CA 签发”；“是否已停用”在每个请求到达时查停用列表，复用旧连接照样被拦。
- **两阶段上传**：`受理(accepted)` → `收尾(finalized)` 发回执。停用检查只在受理时执行；`finalize`/`receipt` 只校验归属。
- **回执**：含上传 ID、内容 SHA-256、签发时间与服务端 HMAC 签名。

## API 摘要

| 接口 | 方法 | 说明 |
| --- | --- | --- |
| `/v1/schedule` | GET（mTLS） | 返回服务端时间、当前轮、本终端时段、本轮是否已受理、下次窗口起止时间戳 |
| `/v1/uploads` | POST（mTLS） | 受理新上传。409 子类：`terminal not scheduled` / `outside reporting slot`（含下次窗口）/ `round quota already used`；正文断线返回 400 且 `quotaUsed:false` |
| `/v1/uploads/:id/finalize`、`/v1/uploads/:id/receipt` | POST/GET（mTLS） | 收尾/取回执，不做时段与停用检查 |
| `/api/schedule` | POST（管理端） | 整版保存排班，校验合法性与重叠，返回 `effectiveRound`（下一轮） |
| `/api/state` | GET（管理端） | 轮次、修订、各终端当前/待生效时段、本轮受理标记、下次窗口、证书与上传数据 |

## 运行（Docker Compose）

```bash
docker compose up --build          # 起 certgen→server→terminal-a/b，终端自动按排班错峰起报
# 打开管理网页 http://localhost:8080/  在“错峰排班”区块改时段并保存（下一轮生效）
docker compose --profile test run --rm selftest          # 综合自测 24 项
docker compose --profile test run --rm selftest-restart # 重启持久化自测 7 项
docker compose down -v             # 重置演示数据
```

证书由 `certgen` 服务一次性生成到 `./certs`（已存在则跳过；`FORCE=1` 重新生成）。

## 运行（宿主机，便于调试）

```bash
npm run certs        # 生成证书到 ./certs
npm start            # 起服务（8443 mTLS / 8080 网页，ROUND_MS 可覆盖轮长，默认 10000）
npm run terminal:a   # 另开终端：样例终端 A，按排班在 [0,4) 起报
npm run terminal:b   # 另开终端：样例终端 B，按排班在 [5,9) 起报
npm test             # 一键自测（自动起服务、跑 24+7 项场景、清理）
# 故障注入演示（正文发一半断线，窗口内重试、不占名额）：
FAULT_ABORT=1 TERMINAL_NAME=terminal-a node terminal/terminal.js
```

## 实测结果（本机 Node v22.23.4 / OpenSSL 3.0.22 实测）

### 1. 一键自测 `npm test`：综合 24/24 + 重启专项 7/7 全部通过

综合自测覆盖：默认排班查询、重叠/越界时段拒绝、时段外 409、**同轮正文断线不占名额且窗口内重试成功**、同轮第二笔 409、跨时段收尾/取回执、**请求头在时段内正文跨时段读完照常受理**、排班下一轮生效、证书停用不回归（同连接 403）、B 终端不受影响。节选：

```
PASS  5. 时段外起报被拒（outside reporting slot） — HTTP 409 round=179667763
PASS  6. 正文发一半主动断线（对端连接已断） — socket hang up
[mtls] 上传正文未收齐（断线），不占名额: cn=terminal-a round=179667757 reason=request aborted by client
PASS  7. 同轮断线后窗口内重试成功（断线不占名额） — round=179667764
PASS  8. 同轮第二笔被拒（每轮最多一笔） — HTTP 409
PASS  11. 请求头在时段内、正文跨时段读完 → 照常受理 — 头到达=21:07:43.704 round=179667766
PASS  13. 保存新排班成功（下一轮生效） — effectiveRound=179667767
PASS  15. 下一轮起按新时段 [1,3) 排班
PASS  19. 停用后新上传被拒绝（复用当前同一连接） — HTTP 403 localPort=51868 vs ping=51868
结果: 24 通过, 0 失败
```

重启专项：同轮受理一笔并保存新排班 → SIGTERM 关停 → 同数据文件重启 → 同轮再传 409（名额保留）、修订保留、跨轮后新排班生效且新一轮名额恢复：

```
PASS  3. state.json 已落盘：含排班修订与本轮名额
PASS  4. 重启后同轮再传被拒（本轮名额已恢复保留） — HTTP 409
PASS  5. 重启后排班修订保留（含待生效版）
PASS  6. 跨轮后新排班 [2,4) 生效
PASS  7. 新一轮名额恢复，窗口内上传成功
结果: 7 通过, 0 失败
```

### 2. 实景：两台终端同时启动后的错峰行为

```
[terminal-a] 进入起报窗口：第 179667770 轮时段 [0s,4s)（localPort=59304）
[terminal-a] 上传 #1 已受理 … 第179667770轮 时段[0s,4s) (localPort=59304)
[terminal-b] 第 179667770 轮时段 5s-9s 未到，休眠 3880ms 到 …:25.000
[terminal-b] 进入起报窗口：第 179667770 轮时段 [5s,9s)（localPort=59296）
[terminal-b] 上传 #1 已受理 … 第179667770轮 时段[5s,9s) (localPort=59296)
```

同一轮内 A 在整 10 秒点、B 在 +5 秒点起报，持续多轮不错位；两台终端各自 localPort 恒定（keep-alive 复用）。

### 3. 实景：管理页改排班，下一轮生效

`POST /api/schedule` 改为 A=`[1,3)`、B=`[6,9)` 后，响应 `effectiveRound=…780`；当轮终端仍按旧时段，下一轮起日志变为：

```
[terminal-a] 进入起报窗口：第 179667780 轮时段 [1s,3s) … 21:10:01.003 受理
[terminal-b] 上传 #11 已受理: 第179667780轮 时段[6s,9s) … 21:10:06.004 受理
```

重叠时段提交被拒：`{"error":"时段重叠：terminal-a 的 [2,7) 与 terminal-b 的 [6,9) 不能重叠"}`（HTTP 400）。

### 4. 实景：故障注入断线（`FAULT_ABORT=1`）

终端每个窗口正文发一半主动断连，服务端逐次记录“正文未收齐（断线），不占名额”；终端窗口内重试 3 次仍失败则等下一轮，且下一轮查询显示 `本轮已受理=false`，证明名额未被断线请求消耗。正常模式下单次断线后同窗口重试成功的路径由自测第 7 项覆盖。

### 5. 实景：接收端重启

SIGTERM 后进程在 1.2s 优雅期内退出（修复了 `server.close()` 被长连接挂住导致的 EADDRINUSE），新进程同一 `state.json` 启动：同一轮次下 A/B 的时段与“本轮已受理”标记原样恢复；两台终端 TLS 自动重连（新 localPort）并继续按各自时段报送。

### 6. 管理页数据核对

`GET /api/state` 实测返回当前轮、生效/待生效修订号、每台终端的当前时段、待生效时段、`acceptedThisRound`、`nextWindowStartMs/EndMs`（绝对时间戳）与轮次进度所需的 `roundStartMs/roundEndMs`；页面 1 秒刷新进度条、3 秒刷新整表，最近上传带轮次与时段列。

## 未完成项 / 已知限制

- **未实机验证 Docker Compose**：本环境无 docker 命令。compose 已人工逐行核对服务/镜像/卷/环境变量/依赖引用，等效命令（`node server/src/server.js`、`node terminal/terminal.js`、两个自测脚本、`gen-certs.sh`）均已在宿主机实测；首次在有 Docker 的机器上 `docker compose up --build` 若有问题请反馈。
- **排班按证书 CN 标识**：名额按证书指纹计数（重启可靠），但时段配置以 CN 为键。若将来存在多张同 CN 证书，它们会共享同一时段；当前演示两张证书 CN 唯一。
- **管理网页无认证**：8080 端口假定位于受信管理网段，生产应加认证/网关。
- **时钟假设**：终端用服务端 `serverTimeMs` 估算休眠时长，判定权威始终在服务端；若终端与服务端时钟偏差接近一个窗口长度，可能出现一次“到点却被 409”，终端会按响应中的下次窗口自动纠正。
- **容器内进程以 root 运行**（演示简化）；生产应加非 root USER 并调整卷属主。
- **存储为单文件 JSON、同步写盘**：演示量级够用；高并发/多实例需换数据库。
- **停用列表为应用层实现**：未接 CRL/OCSP；回执为 HMAC 而非证书数字签名（沿用上一版限制）。
