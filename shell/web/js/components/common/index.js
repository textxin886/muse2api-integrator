import RySearch from "./RySearch.js";
import RyToolbar from "./RyToolbar.js";
import RyTable from "./RyTable.js";
import RyPagination from "./RyPagination.js";
export { RySearch, RyToolbar, RyTable, RyPagination };
// 页面分页混入：page/pageSize + pagedOf(list)
export const paginationMixin = {
  data: () => ({ page: 1, pageSize: 10 }),
  methods: { pagedOf(list){ const s=(this.page-1)*this.pageSize; return list.slice(s,s+this.pageSize); } },
};
