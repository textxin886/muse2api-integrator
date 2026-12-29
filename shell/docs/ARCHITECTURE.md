# 架构：插槽与封装

原则：上游是发动机，我们是整车。页面、群聊、台账、技能全是我们的，
上游只通过适配层被调用，换上游/升级上游不动我们的代码。

## 分层

```
web/        我们的页面（群聊/单聊/指挥舱/台账）  只调 shell/api
api/        我们的后端接口（对页面）             只调 adapter 接口
adapter/    适配层接口定义 + 上游实现            唯一碰 upstream 的地方
upstream/   czg muse2api 原版（只读，git 更新）
skills/     技能插槽（独立装卸）
launcher/   启动器（启停/更新/装依赖/装技能）
runtime/    内置 python/chromium/ffmpeg
data/       密钥/账号/台账/资产（不进 git）
```

## 适配层接口（adapter/interfaces.py）

- AccountPool：list_accounts / bind_proxy / test_account / refresh_quota / import_account
- Chat：chat(messages, stream) —— 群成员/单聊统一走这
- Media：generate_image / generate_video / poll_task
- Health：healthz / version

实现：adapter/upstream_muse2api.py 调 upstream 的 OpenAI 兼容接口 + 管理接口。
以后换 www222fff 或自研引擎，只写新实现，api/web 不动。

已知限制：上游不能指定具体账号，接口预留 account_id 参数，上游不支持时忽略；
将来 fork 加指定账号，只改适配层实现。

## 技能插槽（skills/）

每个技能一个文件夹：skill.json（名称/版本/入口/依赖）+ SKILL.md + 代码。
启动器扫描 skills/*/skill.json 注册，装卸技能不碰 shell 主工程。
模板见 skills/_template/。

## 页面插槽（web/）

页面与后端只用 api/ 的接口通信，不直连 upstream、不带管理密钥到前端。
管理密钥只存在 data/.env 与 adapter 进程里。
