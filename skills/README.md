# 技能插槽

一技能一文件夹，装卸不碰 shell 主工程：

```
skills/
  my-skill/
    skill.json   # 清单：name/version/description/entry/dependencies/slots
    SKILL.md     # 技能说明（给人/AI 看）
    main.py      # 入口代码
```

- 模板见 `_template/`，复制改名即可。
- shell 的 `GET /api/skills` 自动扫描 `skills/*/skill.json` 注册
  （下划线开头的目录跳过）。
- `slots` 声明技能挂在哪个接口上：chat / media / ledger 等。
- `dependencies` 声明 pip 依赖，启动器装技能时一并安装。
- 技能只能调 shell/api 或 adapter 接口，不直连 upstream、不带密钥。
