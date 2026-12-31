# 本地 vendor 前端库（去 CDN）

工作台前端不再从 unpkg 等 CDN 加载任何脚本/样式，全部同源本地托管
（Fastify 静态托管 `shell/web` 根，`/vendor/...` 与画布同源代理路径
`/create`、`/canvas`、`/assets`、`/prompts`、`/skills`、`/extensions`
不冲突）。文件为官方 npm 包原样提取，未做任何修改；各目录内附上游
`LICENSE`（ECharts 另附 `NOTICE`）。

版本锁定口径：原 CDN 引用为 `vue@3`、`element-plus@2`、`echarts@5`、
`three@0.160.0`，2026-12-31 解析当时各大版本线最新具体版并锁定如下。

| 库 | 锁定版本 | 本地文件 | 上游包内路径 | 许可证 |
|---|---|---|---|---|
| Vue | 3.5.48 | `vue-3.5.48/vue.global.prod.js` | `dist/vue.global.prod.js` | MIT |
| Element Plus | 2.14.10 | `element-plus-2.14.10/index.css` | `dist/index.css` | MIT |
| Element Plus | 2.14.10 | `element-plus-2.14.10/dark/css-vars.css` | `theme-chalk/dark/css-vars.css` | MIT |
| Element Plus | 2.14.10 | `element-plus-2.14.10/index.full.min.js` | `dist/index.full.min.js` | MIT |
| ECharts | 5.6.0 | `echarts-5.6.0/echarts.min.js` | `dist/echarts.min.js` | Apache-2.0 |
| Three.js | 0.160.0 | `three-0.160.0/three.min.js` | `build/three.min.js` | MIT |

引用处：

- `../index.html`：Element Plus 两份 CSS + Vue/Element Plus JS（defer）。
- `../js/components/BigScreen.js`：ECharts/Three 大屏挂载时懒加载。

SHA-256（提取后原样文件）：

```
9cbaaaee9dbf12051365b6564302bf263ba9bb1779a00ec4947e70e4521fde8e  vue-3.5.48/vue.global.prod.js
9800b4ddab73d9b972ea27abdde6cf3f9bca6029a6d551076fb42bde8317f10b  element-plus-2.14.10/index.css
3789dc2c9eb1295a7477bce7dd277f51a26d79f01f37a443bc909cc1f9bd45ab  element-plus-2.14.10/index.full.min.js
43a493a32c52c28ada13e12a2921daab302f13c8f5f8f292c197366181314ce0  element-plus-2.14.10/dark/css-vars.css
bf4a223524e40b77c304bec67e1222cf551f14880cf42c69dc046558e11c07b1  echarts-5.6.0/echarts.min.js
170c6789f43217c96b3170f4b42fafe135de7f7cd48497a4218f9757ee1d49fa  three-0.160.0/three.min.js
```

备注：

- Element Plus `index.css` 无外部字体/图片引用（仅页内 SVG fragment）。
- `index.full.min.js` 尾部带 `sourceMappingURL=index.full.min.js.map`，
  未随包复制 .map；仅浏览器开 DevTools 时会请求并 404，不影响运行。
- 升级方法：`npm pack <pkg>@<新版本>` 后按上表路径替换文件、改目录名
  与引用处版本号、更新本文件哈希，并真起服务截图验收。
