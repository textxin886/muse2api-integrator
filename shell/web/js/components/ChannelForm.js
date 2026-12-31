import ParamsForm from "./ParamsForm.js";

// API 渠道新建/编辑共用表单：模型可手填（allow-create），也可获取上游列表下拉/多选填入。
export default {
  name: "ChannelForm",
  components: { ParamsForm },
  props: {
    form: { type: Object, required: true },
    caps: { type: Array, required: true },
    fetchedModels: { type: Array, default: () => [] },
    fetchingModels: { type: Boolean, default: false },
    pickedModels: { type: Array, default: () => [] },
    saving: { type: Boolean, default: false },
    testing: { type: String, default: "" },
    testReady: { type: Boolean, default: false },
    testHint: { type: String, default: "" },
  },
  emits: ["add-key", "del-key", "add-model", "del-model", "fetch-models",
          "apply-picked", "cap-change", "update:pickedModels", "save", "test", "cancel"],
  template: `
  <div>
    <el-divider />
    <el-form label-width="200px">
      <el-form-item label="渠道名称">
        <el-input v-model="form.name" style="max-width:320px" /></el-form-item>
      <el-form-item label="Base URL">
        <el-input v-model="form.baseUrl" placeholder="https://…/v1" style="max-width:520px" /></el-form-item>
      <el-form-item label="Key 池">
        <div>
          <div v-for="(k,i) in form.keys" :key="i"
               style="display:flex;gap:8px;margin-bottom:6px;flex-wrap:wrap">
            <el-input v-model="k.name" placeholder="名称" style="width:110px" />
            <el-input v-model="k.apiKey" type="password" show-password
              :placeholder="k.has_key ? '已保存，留空不改' : 'API Key'" style="width:300px" />
            <el-switch v-model="k.enabled" />
            <el-input-number v-model="k.sort" :controls="false" style="width:70px" placeholder="顺序" />
            <el-input-number v-model="k.qpm" :controls="false" style="width:90px" placeholder="QPM" />
            <el-input-number v-model="k.concurrency" :controls="false" style="width:90px" placeholder="并发" />
            <el-button plain @click="$emit('del-key', i)">删</el-button>
          </div>
          <el-button size="small" plain @click="$emit('add-key')">添加 Key</el-button>
        </div>
      </el-form-item>
      <el-form-item label="模型">
        <div>
          <div v-for="(m,i) in form.models" :key="i">
          <div style="display:flex;gap:8px;margin-bottom:6px">
            <el-select v-model="m.id" filterable allow-create clearable
              placeholder="手填模型 id，或获取后下拉选择" style="width:300px">
              <el-option v-for="id in fetchedModels" :key="id" :value="id" :label="id" />
            </el-select>
            <el-select v-model="m.capability" style="width:110px" @change="$emit('cap-change', m)">
              <el-option v-for="[v,label] in caps" :key="v" :value="v" :label="label" />
            </el-select>
            <el-switch v-model="m.enabled" />
            <el-input-number v-model="m.order" :controls="false" style="width:70px" placeholder="顺序" />
            <el-button plain @click="$emit('del-model', i)">删</el-button>
          </div>
          <div style="margin:0 0 10px 8px"><ParamsForm :capability="m.capability" :form="m.pf" /></div>
          </div>
          <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
            <el-button size="small" plain @click="$emit('add-model')">添加模型</el-button>
            <el-button size="small" :loading="fetchingModels" @click="$emit('fetch-models')">获取模型</el-button>
            <span v-if="fetchedModels.length" class="muted">已获取 {{ fetchedModels.length }} 个，可在每行下拉选择，或多选批量填入</span>
          </div>
          <div v-if="fetchedModels.length" style="display:flex;gap:8px;margin-top:8px;flex-wrap:wrap">
            <el-select :model-value="pickedModels" multiple filterable collapse-tags
              placeholder="多选模型批量填入" style="width:420px"
              @update:model-value="$emit('update:pickedModels', $event)">
              <el-option v-for="id in fetchedModels" :key="id" :value="id" :label="id" />
            </el-select>
            <el-button size="small" type="primary" plain :disabled="!pickedModels.length"
              @click="$emit('apply-picked')">填入所选</el-button>
          </div>
        </div>
      </el-form-item>
      <el-form-item label="启用"><el-switch v-model="form.enabled" /></el-form-item>
    </el-form>
    <el-button type="primary" :loading="saving" @click="$emit('save')">
      {{ form.id ? "保存渠道" : "添加渠道" }}</el-button>
    <el-button :loading="testing!=='' && (testing==='form' || testing===form.id)"
               :disabled="!testReady" :title="testHint"
               @click="$emit('test')">测试连接</el-button>
    <span v-if="!testReady" class="muted" style="margin-left:8px">{{ testHint }}</span>
    <el-button @click="$emit('cancel')">取消</el-button>
  </div>`,
};
