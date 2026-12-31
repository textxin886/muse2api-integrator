# Noise XX 传输（B 路）

`Noise_XX_25519_AESGCM_SHA256` 的 Node 实现，零运行时依赖
（内置 `node:crypto`：X25519 / AES-256-GCM / SHA256 / HMAC）。
对照 Python 版 `integrator/shell/api/muse_protocol.py`（`NOISE_PATTERN`、
`NoiseTransport`，底层 noiseprotocol 库）与 `protocol_kernel.py`
（`_connect` 三段握手、`_Conn` 帧收发、`_SocksOpener`）逐项移植。

## 模式参数（核对结论）

| 项 | 值 | 依据 |
|---|---|---|
| pattern | XX：`-> e` / `<- e, ee, s, es` / `-> s, se`，无 pre-message、无 PSK | `NOISE_PATTERN` |
| DH | 25519（X25519），公钥 32B 线格式 | 同上 |
| cipher | **AESGCM**（AES-256-GCM，tag 16B 尾随；不是 ChaChaPoly） | 同上 |
| hash | SHA256，HASHLEN=32 | 同上 |
| prologue | 空（Python 版未调用 `set_prologue`） | `NoiseTransport.__init__` |
| 静态密钥 | 每连接随机 32B，不落盘不复用（`secrets.token_bytes(32)`） | 同上 |
| 临时密钥 | 每握手随机生成；固定临时密钥仅测试注入 | noiseprotocol 默认 |
| 握手 payload | msg1/msg3 空；msg2 payload 含 `confidential` ⇒ 机密 VM，抛 `ProtocolFallback` 回退网页端 | `handshake_finish` |
| 帧长 | msg1=32B；msg2=32+48+len(payload)+16；msg3=48+16 | XX token 结构 |
| 传输 nonce | split 后 initiator 发=c1/收=c2（responder 相反），双向各从 0 顺序递增，AD 空；AESGCM nonce=32bit 零+64bit 大端计数器 | Noise 规范 + noiseprotocol 源码核对 |
| WS 封装 | 握手三消息各一个二进制帧；之后 chunk 明文帧（`MAX_NOISE_CHUNK=60000` 切片）逐帧 encrypt 各一个二进制帧；收帧 decrypt 后喂 `ChunkAssembler`；文本帧忽略 | `_connect` / `_Conn` |
| SOCKS5 | per-account 代理同时供 HTTP（`_SocksOpener`）与 WS（websockets `proxy=`）；greeting 报 0x00（+账密时 0x02），CONNECT 用域名 ATYP=0x03（代理端解析 DNS，等价 socks5h），默认端口 1080；WS 参数 max_size=2^24、ping 20s/超时 60s、close 10s | `_SocksOpener` / `_connect` |

解密失败不消费 nonce（与 noiseprotocol 一致）；但 WS 有序前提下出现
验签失败即意味着帧丢失/串话，上层应断连重握手，不要跳帧续收。

## 文件

- `noise.ts` — `CipherState` / `NoiseHandshake`（initiator+responder
  状态机、`split()` 出 `NoiseSession` 双向加解密）/ `NoiseTransport`
  （与 Python 同形封装：`handshakeMsg1` / `handshakeFinish` /
  `encrypt` / `decrypt`）/ X25519 原始密钥编解码（DER 前缀法）。
  启动时断言 `protocol/transport.ts` 的 `NOISE_PATTERN` 与本实现一致，
  模式名被改而状态机未跟进时直接抛错。
- `transport.ts` — 接入骨架：`BinarySocket` / `WsDialer` 接口、
  `NoiseChannel`（握手+chunk 分片发送/重组，真实可用）、
  `GlobalWebSocketDialer`（Node 全局 WebSocket 直连，真实可用；
  不支持代理/自定义 headers/ping 保活）、SOCKS5 编解码纯函数 +
  `socks5Dial`（node:net 真实握手，返回裸 socket 与多读字节）、
  `ProxiedWsDialerSkeleton`（代理 WS 未实现，明确抛错、禁止静默直连）。
- `index.ts` — 统一导出。

## 对拍证据（已验）

向量由 Python noiseprotocol 0.3.1 生成（本机 `pip install --target
/tmp/noise-py noiseprotocol`，未改 Python 代码、未用真实账号）：
固定四把私钥（initiator/responder 的静态+临时，字节序列 0x00..0x7f
分段），msg2 payload=`hello-responder`，传输依次 i→r `ping-1`、
i→r `bytes(0..255)`、r→i `pong-1`、i→r 空明文。生成脚本要点：

```python
from noise.connection import Keypair, NoiseConnection
def conn(role, static, eph):
    c = NoiseConnection.from_name(b"Noise_XX_25519_AESGCM_SHA256")
    (c.set_as_initiator if role == "i" else c.set_as_responder)()
    c.set_keypair_from_private_bytes(Keypair.STATIC, static)
    c.set_keypair_from_private_bytes(Keypair.EPHEMERAL, eph)  # 仅测试
    c.start_handshake(); return c
# i.write_message(b"") -> r.read_message -> r.write_message(b"hello-responder")
# -> i.read_message -> i.write_message(b"") -> r.read_message
# 之后 i.encrypt/r.encrypt 上述四条传输明文，逐条 hex 记录
```

向量嵌入 `test/noise.test.ts`，断言 Node 侧 msg1/msg2/msg3、
handshake hash、四条传输密文与 Python **字节级相等**，且 Node 能解
Python 密文（双向）。另做过一次跨进程活互通（未入库）：Node
`NoiseTransport` 随机静态密钥 initiator ↔ Python noiseprotocol
responder 随机静态密钥，握手三段 + 双向传输消息互解成功。

测试：`npx tsx --test test/noise.test.ts`（13/13 绿，含自握手、
篡改/截断/小阶公钥拒绝、confidential 判定、NoiseChannel 多 chunk
分片重组、SOCKS5 本地假代理账密 dial）。tsc 单独验：
`npx tsc --noEmit --strict --target ES2022 --module NodeNext
--moduleResolution NodeNext --esModuleInterop --skipLibCheck
--types node src/noise/index.ts test/noise.test.ts` 通过。
协议路原有 59/59 未受影响。

## 需要统筹路处理（本路未改 package.json / tsconfig）

1. `tsconfig.json` 的 `include` 增加 `src/noise/**/*.ts`
   （现只含 `src/protocol/**` 与 `test/**`，noise 测试已在 test 内）。
2. `package.json` scripts 增加 `"test:noise": "tsx --test test/noise.test.ts"`，
   或并入统一 test 脚本。
3. **代理 WS 选型**（per-account SOCKS5 账号必需，二选一）：
   - A（推荐）：新增依赖 `ws@^8.18.0` + `socks-proxy-agent@^8.0.5`
     （版本为建议值，统筹路安装时核最新 8.x）。`new WebSocket(url,
     { agent: new SocksProxyAgent(proxyUrl), maxPayload: 2**24 })`
     实现 `WsDialer`，ping 保活（20s/60s）用 ws 的 ping/pong 事件
     自行定时，与 Python websockets 参数对应。HTTP 代理账号同理可用
     `https-proxy-agent`，或与 fetch 侧 `ProxyAgentFactory` 共用选型。
   - B（零依赖自研）：`socks5Dial` → `tls.connect({socket, servername})`
     → 手写 HTTP Upgrade + WS 帧编解码（客户端掩码、分片、ping/pong、
     close）。工作量与风险都高于 A，不推荐除非禁新增依赖。
   Noise 核心本身不需要任何新依赖。
4. 上层连接管理（每账号+scope 长连接、session 恢复、断线重连、
   重试改走默认网关）对照 `protocol_kernel._Conn/_connect/_get_conn`
   在 modules 层实现，复用本目录 `NoiseChannel` + `WsDialer` +
   `protocol/transport.ts` 的 `GatewayCreds.wsUrl()` / `proxyUrl()`。

## 未验项

- **真实账号联调未做**：未连 `wss://hatch.metaaivm.com/v1/noise`，
  msg2 payload 实际内容、服务端对静态密钥的任何校验、notary token
  与握手的交互均未实测（Python 版 2026-12-29 真实账号验收通过，
  本实现与其字节级对拍，但不等于真连通过）。
- 代理 WS dialer 未实现（骨架抛错）；`socks5Dial` 只验到本地假代理，
  未验真实 SOCKS5 代理与 TLS/WS upgrade 接力。
- `GlobalWebSocketDialer` 未连真实 wss 服务端验证（无 ping 保活，
  长连接空闲断连风险见上选型 A）。
- 长连接 nonce 耗尽（2^64-1）与 rekey 未与服务端对拍（Python 版
  同样未用 rekey，实际靠重连）。
