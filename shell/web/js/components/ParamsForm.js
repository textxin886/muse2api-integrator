import { fieldsOf } from "../params-form.js";

// 扩展参数表单（北晨风格）：结构化字段 + 高级自定义键值对，留空不设。
export default {
  name: "ParamsForm",
  props: {
    capability: { type: String, default: "chat" },
    form: { type: Object, required: true },
    disabled: { type: Boolean, default: false },
  },
  computed: {
    defs() { return fieldsOf(this.capability); },
  },
  methods: {
    addCustom() { this.form.custom.push({ key: "", value: "" }); },
    delCustom(i) { this.form.custom.splice(i, 1); },
  },
  template: `
  <div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap">
    <span v-for="d in defs" :key="d.key" style="display:inline-flex;gap:6px;align-items:center">
      <span class="muted">{{ d.label }}</span>
      <el-input-number v-if="d.type==='number'" v-model="form.fields[d.key]" size="small"
        :controls="false" :min="d.min" :max="d.max" :step="d.step" clearable
        :placeholder="d.placeholder" :disabled="disabled" style="width:150px" />
      <el-select v-else v-model="form.fields[d.key]" size="small" clearable filterable allow-create
        default-first-option :placeholder="d.placeholder" :disabled="disabled" style="width:150px">
        <el-option v-for="o in d.options" :key="o" :value="o" :label="o" />
      </el-select>
    </span>
    <span v-for="(row,i) in form.custom" :key="i" style="display:inline-flex;gap:6px;align-items:center">
      <el-input v-model="row.key" size="small" placeholder="自定义键" :disabled="disabled" style="width:130px" />
      <el-input v-model="row.value" size="small" placeholder="值" :disabled="disabled" style="width:150px" />
      <el-button size="small" plain :disabled="disabled" @click="delCustom(i)">删</el-button>
    </span>
    <el-button size="small" plain :disabled="disabled" @click="addCustom">+ 自定义参数</el-button>
  </div>`,
};
