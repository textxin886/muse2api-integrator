import { api } from "../api.js";

// 独立代理页（#/proxy）：全局代理查看/设置/清空 + 各账号代理来源一览。
// 单号代理的编辑仍在账号池（已有弹窗），本页只做全局与总览，避免两处维护同一表单。
// 接口：GET/PUT /api/proxy（保存前服务端真连验证，不通不保存）、GET /api/accounts。
export default {
  name: "ProxyPage",
  props: { accounts: { type: Array, default: () => [] } },
  emits: ["refresh", "go"],
  data: () => ({ proxy: null, loading: false, saving: false, form: "", loadErr: false }),
  computed: {
    counts() {
      const c = { individual: 0, global: 0, none: 0 };
      this.accounts.forEach(a => {
        if (c[a.proxy_source] != null) c[a.proxy_source]++; else c.none++;
      });
      return c;
    },
  },
  mounted() { this.load(); },
  methods: {
    async load() {
      this.loading = true;
      try { this.proxy = await api.proxyGet(); this.loadErr = false; }
      catch { this.proxy = null; this.loadErr = true; }
      finally { this.loading = false; }
    },
    async save() {
      const val = this.form.trim();
      if (!val) { ElementPlus.ElMessage.warning("先填代理地址，或用「清空全局代理」"); return; }
      this.saving = true;
      try {
        const r = await api.proxyPut(val);
        this.proxy = r; this.form = "";
        const ms = r.proxy_test?.latency_ms;
        ElementPlus.ElMessage.success(
          `全局代理验证可用${ms != null ? "（" + ms + "ms）" : ""}，已保存；` +
          `没设单独代理的 ${r.synced ?? 0} 个账号自动跟随`);
        this.$emit("refresh");
      } catch (e) { ElementPlus.ElMessage.error(e.message || String(e)); }
      finally { this.saving = false; }
    },
    async clear() {
      try {
        await ElementPlus.ElMessageBox.confirm(
          "清空全局代理？没设单独代理的账号将改为直连，单独代理账号不受影响",
          "确认清空");
      } catch { return; }
      this.saving = true;
      try {
        this.proxy = await api.proxyPut("");
        ElementPlus.ElMessage.success("全局代理已清空");
        this.$emit("refresh");
      } catch (e) { ElementPlus.ElMessage.error(e.message || String(e)); }
      finally { this.saving = false; }
    },
    sourceTag(a) {
      return a.proxy_source === "individual" ? ["单独代理", "success"]
        : a.proxy_source === "global" ? ["跟随全局", "primary"]
        : ["直连", "info"];
    },
  },
  template: `
  <div class="proxy-page">
    <div class="wb-grid">
      <section class="wb-card col-6">
        <h3>全局代理
          <span class="more">
            <el-button size="small" :loading="loading" @click="load">刷新</el-button>
          </span>
        </h3>
        <div class="kv"><span>当前状态</span>
          <span v-if="proxy">
            <el-tag :type="proxy.has_global ? 'success' : 'info'" size="small">
              {{ proxy.has_global ? '已设置' : '未设置（直连）' }}</el-tag>
            <span v-if="proxy.global_masked" class="muted" style="margin-left:8px">
              {{ proxy.global_masked }}</span>
          </span>
          <span v-else class="muted">{{ loadErr ? '读取失败，点右上「刷新」重试' : '读取中…' }}</span>
        </div>
        <div class="kv"><span>账号分布</span>
          <span class="muted">单独 {{ counts.individual }} · 跟随全局 {{ counts.global }}
            · 直连 {{ counts.none }}（共 {{ accounts.length }}）</span></div>
        <p class="muted" style="margin:12px 0 8px">
          保存前服务端会真连验证，验证不通不会保存、旧全局不变。
          没设单独代理的账号自动跟随全局，设了单独代理的不受影响。</p>
        <div class="row">
          <el-input v-model="form" clearable style="flex:1;min-width:220px"
            placeholder="socks5h://user:pass@host:port 或 http://host:port"
            @keyup.enter="save" />
          <el-button type="primary" :loading="saving" @click="save">验证并保存</el-button>
          <el-button v-if="proxy?.has_global" type="warning" plain
            :loading="saving" @click="clear">清空全局代理</el-button>
        </div>
      </section>

      <section class="wb-card col-6">
        <h3>各账号代理来源
          <span class="more">
            <el-button size="small" @click="$emit('go','accounts')">
              去账号池改单号代理</el-button>
          </span>
        </h3>
        <div v-for="a in accounts" :key="a.id" class="kv">
          <span><span class="dot" :class="a.ok ? 'ok' : (a.ok === false ? 'bad' : 'warn')"></span>
            {{ a.label || a.id }}</span>
          <span>
            <el-tag :type="sourceTag(a)[1]" size="small">{{ sourceTag(a)[0] }}</el-tag>
            <span v-if="a.proxy_masked" class="muted" style="margin-left:8px">
              {{ a.proxy_masked }}</span>
          </span>
        </div>
        <div v-if="!accounts.length" class="muted">暂无账号，去账号池上号后再看代理分布</div>
      </section>
    </div>
  </div>`,
};
