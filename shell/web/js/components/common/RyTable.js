// 若依风表格容器：斑马纹/边框/表头底色由 .ry-table 统一，列由页面插槽定义
export default { name:"RyTable",
  props:{ data:{type:Array,default:()=>[]}, loading:Boolean, emptyText:{type:String,default:"暂无数据"} },
  emits:["selection-change"],
  computed:{ rows(){ return Array.isArray(this.data) ? this.data : []; } },
  template:`<div class="ry-table"><el-table :data="rows" v-loading="loading" stripe border
    :empty-text="emptyText" @selection-change="$emit('selection-change',$event)"><slot/></el-table></div>` };
