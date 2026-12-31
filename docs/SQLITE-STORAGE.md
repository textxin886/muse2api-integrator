# SQLite 本地存储（混合方案）

主人定版：任务/媒体索引/台账/登录会话入 SQLite，配置类继续文件。

- 引擎：Node 内置 `node:sqlite`（需 Node >= 22.5，服务器 v24.22.2），
  零新依赖；绿色包/exe 内嵌同一 Node 运行时可用，无原生模块编译问题。
- 库文件：`data/muse2api.db`，WAL 模式（另有 -wal/-shm），事务写入。
- 表：`tasks`（kind 分 tasks/gen_jobs/group_tasks/video_tasks 四类，
  整行 JSON 保字段不丢）、`media_index`（文件本体仍在 data/media）、
  `ledger`、`auth_sessions`（只存令牌 SHA256）、`meta`（迁移标记）。
- 首次启动自动导入旧 JSON：tasks.json、gen_jobs.json、
  group_tasks.json、video_tasks.json、ledger.json、
  auth-sessions.json（过期会话不导入）；旧文件保留不删作备份，
  meta 标记后重复启动不重复导入、已删数据不回滚。
- 不入库：.env、external-channels.json、accounts.json 等账号凭据、
  chats/groups、画布本体（infinite-canvas）自身存储。
- 接口行为不变：/api/tasks、/api/ledger、/api/media、登录会话、
  生成/群/视频任务落盘恢复口径同迁移前。
- 备份：停服后拷 data/muse2api.db（连 -wal 一起或先 checkpoint）。
