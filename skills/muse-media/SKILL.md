# muse-media：muse2api 对话 / 生图 / 生视频 / 额度

## 何时用

需要用主人自建 muse2api 服务（账号池转 OpenAI 兼容 API）做对话、文生图、文生视频，或查询账号池剩余额度时。纯文本对话也可直接把服务当 OpenAI 兼容端点接（base_url 为服务地址 + `/v1`，模型 `muse-spark`），但生图生视频和查额度用本技能脚本最省事。

## 配置

环境变量，不写进代码、不外传：

- `MUSE2API_BASE`：服务地址，默认 `http://127.0.0.1:18610`
- `MUSE2API_KEY`：管理/API 密钥，必填。管理权与调用权同钥，拿到等于整池账号，勿外传、勿写进日志或仓库。

```bash
export MUSE2API_KEY=<密钥>
# 可选：export MUSE2API_BASE=http://127.0.0.1:18610
```

## 命令用法

脚本纯 Python 标准库，无需安装依赖：

```bash
# 查额度：账号总数/可用数、每号周已用%、重置日、额外额度、24h 视频数、冷却状态（JSON）
python3 scripts/muse_media.py quota

# 对话（模型 muse-spark，纯文本输出）
python3 scripts/muse_media.py chat "用三句话介绍 FastAPI"

# 文生图（模型 muse-image；--size 画幅 16:9/9:16/1:1 等；--out 下载保存）
python3 scripts/muse_media.py image "一只猫坐在窗台上，阳光" --size 16:9 --out cat.webp

# 文生视频（模型 muse-video-2.0；时长 4-30 秒超出自动收紧；创建任务后自动轮询并下载）
python3 scripts/muse_media.py video "金色枫叶在微风中飘落" --duration 10 --ratio 16:9 --out leaf.mp4
```

## 返回格式

- `quota`：JSON。`accounts_total` / `accounts_usable`，`accounts[]` 含 `label`、`plan`、`weekly_used_pct`（周额度已用百分比）、`weekly_reset`、`extra_left`（如 `1B tokens left`）、`extra_expires`（`never` 为永不过期）、`video_24h_count`、`video_cooldown_until`。额度是账号记录里的缓存快照（验活/刷额度时更新），不是实时值；字段为 null 表示还没刷过。
- `chat`：纯文本回复。接口 `usage` 恒为 0（网页端不返回 token 数），计量按请求数或额度百分比。
- `image`：无 `--out` 时打印图片 URL（服务 `/v1/media/...`）；有 `--out` 时下载并打印 JSON `{url, saved, bytes}`。
- `video`：进度打到 stderr；成功后打印视频 URL 或 `{url, saved, bytes}`。任务异步：`POST /v1/videos` 建任务、`GET /v1/videos/{id}` 轮询，脚本已封装，不要重复创建任务。

## 额度说明

- 每号两池：周额度（免费版社区口径约 100M tokens/周，官方未公布；按百分比显示，周重置不结转）+ 额外额度（邀请/购买，永不过期、绑账号不可转让）。
- 视频有独立的 24h / 过去 7 天条数上限，额外额度再大也会被拦；命中上限该号视频通道自动冷却（普通 30 分钟–6 小时，周限额冷却 7 天），生图对话不受影响，池内有其他健康号会自动换号。
- 生图生视频前先跑 `quota` 看可用号数与冷却状态；全池冷却时视频接口返回 HTTP 503。

## 失败处理

- 视频冷却 / 503 无可用渠道：等冷却结束或加账号，不要密集重试。
- 页面加载超时（生图 502、视频进度卡住后 failed）：媒体链偶发，多与代理速度或 muse.ai 页面状态有关；隔几分钟重试一次即可，不要并发轰炸。视频单任务最长轮询默认 1200 秒。
- 401/403：密钥不对或账号会话失效（需在管理面板重新导入 cookie），重试无用，先报主人。
- 连接失败：服务或安全组问题，检查 `MUSE2API_BASE` 与服务 healthz。

## 注意事项

- 并发 1：服务器内存紧、账号池单并发，调用方必须串行排队，生图约 1–3 分钟、视频约 5–15 分钟。
- 密钥勿外传；当前服务为 http 明文，密钥和 cookie 过网不加密，长期对外应绑域名上 HTTPS 或加前置密钥。
- 参考图生视频/图生图等高级用法见上游 `integrator/upstream/README.md`（`images` 数组、`@Image1` 写法、video_mode edit/extend），本脚本只封装基础链。
