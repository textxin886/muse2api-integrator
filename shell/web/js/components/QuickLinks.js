export default {
  name: "QuickLinks",
  data: () => ({ origin: location.origin }),
  template: `
  <div class="wb-card">
    <h3><img class="wb-icon" src="assets/icons/rocket.png" alt=""> 快捷入口</h3>
    <div class="quick">
      <a href="#/canvas"><div class="qi"><img class="wb-icon" src="assets/icons/canvas.png" alt=""></div><div class="qt">创作画布</div>
        <div class="qd">提示词 → 首帧生图 → 视频 → 预览</div></a>
      <a href="#/accounts"><div class="qi"><img class="wb-icon" src="assets/icons/accounts.png" alt=""></div><div class="qt">账号池</div>
        <div class="qd">上号、启停、保活与单号代理</div></a>
      <a href="/api/health" target="_blank"><div class="qi"><img class="wb-icon" src="assets/icons/health.png" alt=""></div><div class="qt">健康检查</div>
        <div class="qd">/api/health · shell 与内核状态</div></a>
      <a href="/api/cleanup/status" target="_blank"><div class="qi"><img class="wb-icon" src="assets/icons/receipt.png" alt=""></div><div class="qt">清理状态 API</div>
        <div class="qd">/api/cleanup/status</div></a>
    </div>
    <div class="muted" style="margin-top:12px">
      接口地址 <code>{{ origin }}/v1</code> · OpenAI 兼容
      chat/completions、responses、生图、视频
    </div>
  </div>`,
};
