import { api } from "../api.js";

// 登录 / 首次设置通用管理密码。记住密码 = 30 天登录会话存本地 Cookie，
// 不在本地保存明文密码；不记住则关浏览器即失效。
export default {
  name: "LoginPage",
  props: { needSetup: Boolean },
  emits: ["authed"],
  data: () => ({
    pw: "", pw2: "", remember: (() => { try { return localStorage.getItem("wb_remember") !== "0"; } catch { return true; } })(),
    busy: false, err: "",
  }),
  methods: {
    async submit() {
      if (this.busy) return;  // 连按回车/连点不重复提交
      this.err = "";
      if (!this.pw) { this.err = "管理密码不能为空"; return; }
      if (this.needSetup && this.pw !== this.pw2) {
        this.err = "两次输入的密码不一致"; return;
      }
      this.busy = true;
      try {
        if (this.needSetup) await api.authSetup(this.pw, this.remember);
        else await api.authLogin(this.pw, this.remember);
        try { localStorage.setItem("wb_remember", this.remember ? "1" : "0"); } catch { /* 存不了不挡登录 */ }
        this.$emit("authed");
      } catch (e) { this.err = e.message || "登录失败"; }
      finally { this.busy = false; }
    },
  },
  template: `
  <div class="login-wrap">
    <div class="login-card">
      <div class="login-brand">
        <img src="assets/icons/logo.png" alt="" class="login-logo">
        <div>
          <div class="login-title">Muse 工作台</div>
        </div>
      </div>
      <h3>{{ needSetup ? '首次使用：设置通用管理密码' : '登录工作台' }}</h3>
      <p class="muted" v-if="needSetup">
        这个密码是工作台的通用管理密码：登录、查看管理密钥都用它。
        API 调用（/v1）不受影响，仍用管理密钥。设置后没密码进不了工作台，请记牢。</p>
      <el-form @submit.prevent="submit">
        <el-form-item>
          <el-input v-model="pw" type="password" show-password size="large"
            :autocomplete="needSetup ? 'new-password' : 'current-password'"
            :placeholder="needSetup ? '设置管理密码（自己定）' : '请输入管理密码'"
            @keyup.enter="submit" />
        </el-form-item>
        <el-form-item v-if="needSetup">
          <el-input v-model="pw2" type="password" show-password size="large" autocomplete="new-password"
            placeholder="再输入一次确认" @keyup.enter="submit" />
        </el-form-item>
        <div class="login-row">
          <el-checkbox v-model="remember">记住密码（30 天免登录）</el-checkbox>
        </div>
        <el-alert v-if="err" :title="err" type="error" show-icon :closable="false"
          style="margin-bottom:12px" />
        <el-button type="primary" size="large" style="width:100%"
          :loading="busy" @click="submit">
          {{ needSetup ? '设置密码并进入' : '登录' }}</el-button>
      </el-form>
    </div>
  </div>`,
};
