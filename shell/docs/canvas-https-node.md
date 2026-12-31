# 无限画布 https 入口（Node/Fastify 版设计）

背景：主人 2026-12-31 实测 https://muse-api.yqtoolbox.cn/canvas-pro
提示混合内容拦截（https 页面内嵌 http 18611）。随后主人通知服务器
Python 部署已删除、后续改 Node.js，APK 暂不考虑。本文是 Fastify
版落地 https 画布入口的规格；Python 版参考实现已提交 06f2093
（同源根路径代理，本地真跑与测试通过），Fastify 版照此移植即可，
不要再走「独立端口 http 内嵌」路线。

## 已核实的服务器现状（2026-12-31 14:30 HKT 外网实测）

- https://muse-api.yqtoolbox.cn/ 仍 200，/api/health 仍返回
  shell ok / kernel protocol / accounts 1，/canvas-pro 仍 302 回首页，
  /create 404。也就是说外网看到的仍是旧 Python 服务在响应（文件
  是否已删、进程是否残留运行，需部署 Node 版时在服务器上确认；
  不要试图恢复 Python 服务）。
- 18610/18611 外网 https 均不通（安全组未放行或未监听 https），
  画布不能依赖这两个端口对外。
- 证书：CN/SAN 仅 muse-api.yqtoolbox.cn，有效期至 2027-03-29。
  子域名方案需新证书，不采用。
- www.yqtoolbox.cn、apis.yqtoolbox.cn 均 200，不得影响。

## 端口分工（Node 版）

- nginx 443（muse-api 站点，现有证书）→ Fastify 127.0.0.1:18610。
  nginx 配置无需为画布新增 location/端口，https 入口已存在。
- Fastify 同源代理画布：画布本体只绑 127.0.0.1:17372，
  永不直接对外；18611 独立端口仅保留作直达/MCP 备用，
  不要求安全组放行，用户入口不依赖它。
- 点开画布：/canvas-pro 入口页 iframe 同源内嵌 /create
  （画布创作台），https/http 均无混合内容。

## Fastify 需代理的画布根路径（与 Python 版 06f2093 一致）

上游 infinite-canvas 前端全是绝对路径，挂子路径必错位；以下根路径
与工作台自有路由不冲突（工作台页面 hash 路由、API 在 /api/<自有>）：

- 页面：/create、/canvas、/canvas/:id、/assets（资产页）、
  /prompts、/skills、/extensions/:id（GET/HEAD；/canvas/:id 另有
  POST /canvas/state|activate|result）。/canvas?embed=1 保留旧画布。
- API：/api/storage、/api/storage-inspection、/api/channels、
  /api/models、/api/plugins、/api/assets、/api/workspace-config、
  /api/network、/api/archive、/api/tools（全方法，含 SSE 流式与
  multipart 上传，须流式透传不缓冲）。
- 静态：/assets/*（文件；/assets/icons/* 是工作台图标，本地优先）、
  /icons/*、/plugins/*、/agents/*、/sponsors/*、
  /__plugin_modules__/*、/logo.svg、/config.js、/plugin-files-sw.js。
- WS：/events、/api/storage/events（Upgrade 透传，双向转发）。
- /mcp 归工作台 MCP，画布 MCP 走 18611 备用通道，不混。

## 鉴权与转发规则

- 每个代理连接先过工作台登录会话 cookie 或管理密钥
  （Bearer/x-api-key），未授权 401；全局 /api 守卫对画布 API
  前缀同样放行管理密钥（Python 版 auth.CANVAS_API_PREFIXES）。
- 转发时改写 Host/Origin 为 http://127.0.0.1:17372，
  Referer 同步改写；剥掉 Cookie/Authorization/x-api-key，
  不把工作台凭据漏给画布本体。
- HTML 响应注入自写暗色主题 CSS 变量 + 首页链接垫片
  （画布 logo href="/" 改跳 /create，避免 iframe 内加载工作台）；
  保留 basketikun MIT 版权声明（页脚与 vendor NOTICE）。
- 渠道预置不变：muse2api 渠道 baseUrl 指自家 /v1
  （127.0.0.1:18610/v1），模型 muse-spark/muse-image/muse-video，
  补缺不覆盖用户改动。

## 验收清单（Fastify 版部署时一并验）

1. https://muse-api.yqtoolbox.cn/canvas-pro 登录后点开即无限画布，
   无混合内容拦截提示、无新窗口 http 跳转。
2. /create、/canvas、/prompts、/assets 页面 200，/assets/*.js
   资源 200；无密钥/未登录 401，带会话或管理密钥可进。
3. /api/storage/projects、/api/channels 200；WS /events 与
   /api/storage/events 连接成功、无报错。
4. 工作台首页 200，www/apis 两站点仍 200。
5. 安全组无需新增放行端口（18611 不对外依赖）。
