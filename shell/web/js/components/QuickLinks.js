export default {
  name: "QuickLinks",
  template: `
  <div class="wb-card">
    <h3><img class="wb-icon" src="assets/icons/rocket.png" alt=""> 快捷入口</h3>
    <div class="quick">
      <a href="canvas.html"><div class="qi"><img class="wb-icon" src="assets/icons/canvas.png" alt=""></div><div class="qt">节点画布</div>
        <div class="qd">提示词 → 首帧生图 → 视频 → 预览</div></a>
      <a href="/admin" target="_blank"><div class="qi"><img class="wb-icon" src="assets/icons/admin.png" alt=""></div><div class="qt">管理面板</div>
        <div class="qd">账号导入、代理、任务记录（上游原版）</div></a>
      <a href="/api/health" target="_blank"><div class="qi"><img class="wb-icon" src="assets/icons/health.png" alt=""></div><div class="qt">健康检查</div>
        <div class="qd">/api/health · shell 与上游状态</div></a>
      <a href="/api/cleanup/status" target="_blank"><div class="qi"><img class="wb-icon" src="assets/icons/receipt.png" alt=""></div><div class="qt">清理状态 API</div>
        <div class="qd">/api/cleanup/status|list|run</div></a>
    </div>
    <div class="muted" style="margin-top:12px">
      接口地址 <code>http://127.0.0.1:18610/v1</code> · OpenAI 兼容
      chat/completions、responses、生图、视频
    </div>
  </div>`,
};
