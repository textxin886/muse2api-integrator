// 若依风工具栏：左操作按钮插槽 + 右侧 right 插槽
export default { name:"RyToolbar",
  template:`<div class="ry-toolbar"><slot/><span class="ry-right"><slot name="right"/></span></div>` };
