import { api } from "../api.js";

export default {
  name: "SkillList",
  data: () => ({ skills: [], loading: true, err: "" }),
  async mounted() {
    try { this.skills = (await api.skills()).skills || []; }
    catch (e) { this.err = e.message; }
    finally { this.loading = false; }
  },
  template: `
  <div class="wb-card">
    <h3><img class="wb-icon" src="assets/icons/skills.png" alt=""> 技能列表 <span class="more">skills/ 插槽</span></h3>
    <div v-loading="loading">
      <el-empty v-if="!loading && !skills.length" :description="err || '暂无技能'" :image-size="60" />
      <div v-for="s in skills" :key="s.name" class="kv" style="align-items:flex-start">
        <span><b>{{ s.name }}</b> <span class="muted">v{{ s.version || '?' }}</span>
          <div class="muted">{{ s.description || '' }}</div></span>
        <span>
          <el-tag v-for="slot in (s.slots||[])" :key="slot" size="small" style="margin-left:4px">{{ slot }}</el-tag>
        </span>
      </div>
    </div>
  </div>`,
};
