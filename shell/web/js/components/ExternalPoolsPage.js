// 豆包 / Dola 入口（形态对齐 MuseFlow 面板）：账号备注本地保存 + 官方入口跳转。
// 咱们不做浏览器自动化账号池（协议直连路线），生成走自家账号池与画布。
export default {
  name: "ExternalPoolsPage",
  data: () => ({
    doubao: JSON.parse(localStorage.getItem("wb_doubao_accounts") || "[]"),
    dola: JSON.parse(localStorage.getItem("wb_dola_accounts") || "[]"),
    newDoubao: "", newDola: "",
  }),
  methods: {
    add(kind) {
      const v = (kind === "doubao" ? this.newDoubao : this.newDola).trim();
      if (!v) return;
      this[kind].push(v);
      if (kind === "doubao") this.newDoubao = ""; else this.newDola = "";
      localStorage.setItem(`wb_${kind}_accounts`, JSON.stringify(this[kind]));
    },
    del(kind, i) {
      this[kind].splice(i, 1);
      localStorage.setItem(`wb_${kind}_accounts`, JSON.stringify(this[kind]));
    },
    open(url) { window.open(url, "_blank"); },
  },
  template: `
  <div>
    <div class="wb-card">
      <h3>豆包 <span class="muted">账号入口</span></h3>
      <div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:10px">
        <el-tag v-for="(a,i) in doubao" :key="i" closable @close="del('doubao',i)">{{ a }}</el-tag>
        <span v-if="!doubao.length" class="muted">暂无账号备注</span>
      </div>
      <div style="display:flex;gap:8px">
        <el-input v-model="newDoubao" placeholder="账号备注（如 手机号尾号）" @keyup.enter="add('doubao')" />
        <el-button @click="add('doubao')">添加</el-button>
        <el-button type="primary" @click="open('https://www.doubao.com')">打开豆包</el-button>
      </div>
    </div>
    <div class="wb-card">
      <h3>Dola <span class="muted">账号入口</span></h3>
      <div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:10px">
        <el-tag v-for="(a,i) in dola" :key="i" closable @close="del('dola',i)">{{ a }}</el-tag>
        <span v-if="!dola.length" class="muted">暂无账号备注</span>
      </div>
      <div style="display:flex;gap:8px">
        <el-input v-model="newDola" placeholder="账号备注" @keyup.enter="add('dola')" />
        <el-button @click="add('dola')">添加</el-button>
        <el-button type="primary" @click="open('https://www.dola.com')">打开 Dola</el-button>
      </div>
      <p class="muted" style="margin-top:12px">发布入口：
        <a href="https://creator.douyin.com" target="_blank">抖音创作者</a> ·
        <a href="https://studio.youtube.com" target="_blank">YouTube Studio</a> ·
        <a href="https://www.tiktok.com/tiktokstudio" target="_blank">TikTok Studio</a>
      </p>
      <p class="muted">说明：咱们生成走协议直连账号池，不做豆包/Dola 浏览器自动化池；这里保留账号备注与入口形态。</p>
    </div>
  </div>`,
};
