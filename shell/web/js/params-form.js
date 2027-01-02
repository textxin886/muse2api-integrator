// 模型扩展参数表单：按能力结构化字段 + 高级自定义键值对。
// 保存仍落 params JSON 兼容后端；留空 = 不设该参数。
export const PARAM_FIELDS = {
  chat: [
    { key: "temperature", label: "温度", type: "number", min: 0, max: 2, step: 0.1, placeholder: "留空不设，如 0.7" },
    { key: "max_tokens", label: "最大输出", type: "number", min: 1, step: 1, placeholder: "留空不设，如 4096" },
    { key: "top_p", label: "Top P", type: "number", min: 0, max: 1, step: 0.05, placeholder: "留空不设，如 0.9" },
  ],
  image: [
    { key: "size", label: "尺寸", type: "select", placeholder: "留空不设",
      options: ["1024x1024", "1536x1024", "1024x1536", "2048x2048", "1792x1024", "1024x1792"] },
    { key: "quality", label: "质量", type: "select", placeholder: "留空不设",
      options: ["auto", "low", "medium", "high"] },
    { key: "ratio", label: "比例", type: "select", placeholder: "默认 9:16", options: ["9:16", "16:9", "1:1", "3:4", "4:3", "21:9"] },
    { key: "watermark", label: "水印", type: "select", placeholder: "默认不加", options: ["false", "true"] },
    { key: "n", label: "张数", type: "number", min: 1, max: 10, step: 1, placeholder: "留空不设，如 1" },
  ],
  video: [
    { key: "duration", label: "时长(秒)", type: "number", min: 1, max: 60, step: 1, placeholder: "留空不设，如 5" },
    { key: "resolution", label: "分辨率", type: "select", placeholder: "留空不设",
      options: ["480p", "720p", "1080p", "2k", "4k"] },
    { key: "ratio", label: "比例", type: "select", placeholder: "留空不设",
      options: ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"] },
  ],
};

export function fieldsOf(capability) {
  return PARAM_FIELDS[capability] || [];
}

function valueText(v) {
  if (typeof v === "string") return v;
  return JSON.stringify(v);
}

// 旧 params 回填：已知字段进表单，其余进高级自定义行。
export function paramsToForm(capability, params) {
  const src = params && typeof params === "object" && !Array.isArray(params) ? params : {};
  const fields = {};
  const known = new Set();
  for (const f of fieldsOf(capability)) {
    known.add(f.key);
    const v = src[f.key];
    fields[f.key] = v === undefined || v === null || v === "" ? null : v;
  }
  const custom = Object.entries(src)
    .filter(([k]) => !known.has(k))
    .map(([key, v]) => ({ key, value: valueText(v) }));
  return { fields, custom };
}

function parseCustomValue(text) {
  const t = String(text).trim();
  if (t === "") return "";
  if (/^-?\d+(\.\d+)?$/.test(t)) return Number(t);
  if (t === "true") return true;
  if (t === "false") return false;
  if (t === "null") return null;
  if (t.startsWith("{") || t.startsWith("[")) {
    try { return JSON.parse(t); } catch { return t; }
  }
  return t;
}

// 表单 -> params JSON：留空字段不写入；自定义行空行忽略，键重复报错。
export function formToParams(capability, form) {
  const out = {};
  const f = form?.fields || {};
  for (const def of fieldsOf(capability)) {
    const v = f[def.key];
    if (v === undefined || v === null || v === "") continue;
    out[def.key] = def.type === "number" ? Number(v) : v;
    if (def.type === "number" && !Number.isFinite(out[def.key])) {
      throw new Error(`${def.label}须为数字`);
    }
  }
  for (const row of form?.custom || []) {
    const key = String(row.key || "").trim();
    const val = String(row.value ?? "").trim();
    if (!key && !val) continue;
    if (!key) throw new Error("自定义参数须填键名");
    if (key in out) throw new Error(`自定义参数「${key}」与上方字段重复`);
    out[key] = parseCustomValue(val);
  }
  return out;
}
