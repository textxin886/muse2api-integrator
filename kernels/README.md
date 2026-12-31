# kernels/ 内核清单

一内核一文件夹，只放 kernel.json 清单（名称/来源/类型/路径/更新方式），
不带内核本体。启动器扫描清单核对就绪状态（data/.kernels-ready.json）。

- 协议直连内核：自研随包（backend-node/src/protocol + noise），无外部内核
- muse-media-skill：自有技能，本地随仓库（skills/muse-media）
- muse-cli（pip 旁聊清理内核）已随 Python 删除，清单一并移除；
  旁聊清理待 Node 协议内核实现后恢复。
