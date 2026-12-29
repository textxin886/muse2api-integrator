import RySearch from "./RySearch.js";
import RyToolbar from "./RyToolbar.js";
import RyTable from "./RyTable.js";
import RyPagination from "./RyPagination.js";
export { RySearch, RyToolbar, RyTable, RyPagination };
// 页面分页混入：page/pageSize + pagedOf(list)
export const paginationMixin = {
  data: () => ({ page: 1, pageSize: 10 }),
  methods: { pagedOf(list){
    const arr=Array.isArray(list)?list:[];
    const size=this.pageSize||10;
    const page=Math.min(Math.max(1,this.page||1),
      Math.max(1,Math.ceil(arr.length/size)));
    const s=(page-1)*size; return arr.slice(s,s+size); } },
};
