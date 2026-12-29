// 若依风分页：total/sizes/prev/pager/next/jumper
export default { name:"RyPagination",
  props:{ total:{type:Number,default:0}, page:{type:Number,default:1}, pageSize:{type:Number,default:10} },
  emits:["update:page","update:pageSize"],
  template:`<div class="ry-pagination"><el-pagination
    :current-page="page" :page-size="pageSize" :page-sizes="[10,20,50,100]"
    :total="total" layout="total, sizes, prev, pager, next, jumper" background
    @update:current-page="$emit('update:page',$event)"
    @update:page-size="$emit('update:pageSize',$event)" /></div>` };
