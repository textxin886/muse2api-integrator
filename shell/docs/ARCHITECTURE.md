# 架构：全自研单进程

原则：从协议内核到页面全部自己的。协议直连真会话，不开无头浏览器，
不依赖任何上游内核进程。致谢思路参考见 README。

## 分层

```
web/        工作台页面（控制台/群聊/画布/账号池）  只调 shell/api
api/        后端接口 + 协议直连内核 + /v1 映射 + 账号池管理
skills/     技能插槽（独立装卸）
launcher/   启动器（启停/更新/装依赖/装技能）
runtime/    内置 python
data/       密钥/账号/群聊/资产（不进 git，更新永不覆盖）
```

## 协议内核（api/protocol_kernel.py + api/muse_protocol.py）

- 每账号长连接 + 旁聊 session，真上下文；SOCKS5/HTTP 代理出口，断线重连
- 对话/生图/生视频走同一协议通道，媒体回流解析 + history 兜底
- /v1 接口在 shell 直映射协议内核，工具调用走提示词协议适配
- 账号池管理（导入/导出/验活/额度/保活/代理）在 api/accounts.py

## 技能插槽（skills/）

每个技能一个文件夹：skill.json（名称/版本/入口/依赖）+ SKILL.md + 代码。
启动器扫描 skills/*/skill.json 注册，装卸技能不碰 shell 主工程。

## 页面插槽（web/）

页面与后端只用 api/ 的接口通信，不带管理密钥到前端。
管理密钥只存在 .env 与 shell 进程里。
