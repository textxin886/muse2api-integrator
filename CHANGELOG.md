# 更新日志

> 发版时在此文件顶部加新版本段落，GitHub Release 说明同步写「更新日志」一节（模板见 `.github/workflows/build.yml` 的 release body）。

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
