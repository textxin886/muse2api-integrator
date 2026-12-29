// 若依风分页：total/sizes/prev/pager/next/jumper
export default { name:"RyPagination",
  props:{ total:{type:Number,default:0}, page:{type:Number,default:1}, pageSize:{type:Number,default:10} },
  emits:["update:page","update:pageSize"],
  watch:{
    // 筛选后 total 变小、当前页超出范围时自动回落到最后一页，不留空白页
    total(){ this.clamp(); },
    page(){ this.clamp(); },
  },
  methods:{
    clamp(){
      const max=Math.max(1,Math.ceil((this.total||0)/(this.pageSize||10)));
      if(this.page>max) this.$emit("update:page",max);
      else if(this.page<1) this.$emit("update:page",1);
    },
    onSize(v){ this.$emit("update:pageSize",v); this.$emit("update:page",1); },
  },
  template:`<div class="ry-pagination"><el-pagination
    :current-page="page" :page-size="pageSize" :page-sizes="[10,20,50,100]"
    :total="total" layout="total, sizes, prev, pager, next, jumper" background
    @update:current-page="$emit('update:page',$event)"
    @update:page-size="onSize" /></div>` };
