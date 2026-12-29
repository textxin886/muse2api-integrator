# kernels/ 内核清单

一内核一文件夹，只放 kernel.json 清单（名称/来源/版本/路径/更新方式），
不带内核本体。以后上传 git 仓库只带清单，用户在工作台「内核管理」页
点下载/更新，面板把内核拉到清单 path 指定位置。

- upstream-muse2api：git 内核，path=upstream，更新只 git pull --ff-only
- muse-cli：pip 内核，path=venv-cleanup，更新 pip install -U
- muse-media-skill：自有技能，本地随仓库
