# 更新日志

> 发版时在此文件顶部加新版本段落，GitHub Release 说明同步写「更新日志」一节（模板见 `.github/workflows/build.yml` 的 release body）。

## v0.1.7
- 通用管理密码：首次设置拦截工作台与 /admin（不限格式，可记住登录），忘记只能本机重置；/v1 API 不受影响
- 节点画布多工作区、多首帧连视频，节点拖动/背景平移/滚轮缩放修复
- 账号池：单独/全局代理（无单独代理自动走全局）、总额度、账号导出/导入
- 本体一键更新修复：程序内下载覆盖，保留 data/.env/config.json/账号，exe 下次启动自动换新版，失败自动回滚
- 上号器优化：白色卡片主题、DPI 自适应、测试连接/打开工作台/取消登录、API Key 显示隐藏
- 接口文档切换高度增长修复；生成队列改表单；技能并入内核管理；界面文案清理
- README 优化：更新说明、致谢

## v0.1.6
- 更新弹窗去掉附件直链，只留更新内容与「去 GitHub 下载」
- 全站时间统一东八区显示（`shell/web/js/utils/time.js` 全局格式化函数）
- Release 说明加更新日志模板

## v0.1.5
- 上号器进 Windows 绿色包根目录，Release 不再单独发上号器 zip
- 首次运行自动下载全部内核与技能（upstream / muse-cli / skills，失败重试）

## v0.1.4
- Docker 版：Dockerfile / docker-compose / GHCR 镜像
- 本体更新检测、白色大屏、查看/重置管理密钥

## v0.1.3
- 首个带附件的 Release：Win/Linux 绿色包 + 上号器
