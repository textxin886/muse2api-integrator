# 技能插槽

一技能一文件夹，装卸不碰主工程：

```
skills/
  my-skill/
    skill.json   # 清单：name/version/description/entry/dependencies/slots
    SKILL.md     # 技能说明（给人/AI 看）
    scripts/     # 入口代码（Node 脚本）
```

- 模板见 `_template/`，复制改名即可。
- `slots` 声明技能挂在哪个接口上：chat / media / ledger 等。
- `dependencies` 声明 npm 依赖（无依赖填 []）。
- 技能只能调工作台 /api 或 /v1 接口，不带密钥进代码。
