# 架构：全自研 Node/Fastify

原则：从协议内核到页面全部自己的。协议直连真会话，不开无头浏览器，
不依赖任何外部内核进程。Python 已删除，工程内零 .py。

## 分层

```
backend-node/  Fastify 后端 + 协议直连内核 + /v1 映射 + 账号池管理
shell/web/     工作台页面（创作台/聊天/账号池）只调 /api/*
skills/        技能插槽（独立装卸）
launcher/      启动器（守护后端+画布/首跑生成密钥/重置密码）
packaging/     绿色包组装 + 画布 vendor 现装/检测
vendor/        无限画布现装产物（不进 git）
runtime/       内嵌 Node（绿色包形态，不进 git）
data/          密钥/账号/群聊/资产（不进 git，更新永不覆盖）
```

## 协议内核（backend-node/src/protocol + noise + executor）

- 每账号长连接 + 旁聊 session，真上下文；SOCKS5/HTTP 代理出口，断线重连
- 对话/生图/生视频走同一协议通道，媒体回流解析 + history 兜底
- /v1 接口直映射协议内核，工具调用走提示词协议适配
- 账号池管理（导入/导出/验活/额度/保活/代理）在后端 store/executor

## 无限画布

本体只绑 127.0.0.1:17372，由 launcher 守护拉起；工作台同源代理
/create 等根路径对外（https 无混合内容），渠道预置指自家 /v1。
旧画布已删除。

## 技能插槽（skills/）

每个技能一个文件夹：skill.json（名称/版本/入口/依赖）+ SKILL.md + 代码
（Node 脚本）。装卸技能不碰主工程。

## 页面

页面与后端只用 /api/* 接口通信，不带管理密钥到前端。
管理密钥只存在 .env 与后端进程里。
