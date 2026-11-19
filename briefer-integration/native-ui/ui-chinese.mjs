// Translate display text at the existing build boundary. Upstream sources,
// identifiers, persisted document data and event handlers remain unchanged.
const labels = {
  'EllipsisDropdown.tsx': [
    ...Object.entries({Files:'文件',Schedules:'定时任务',Snapshots:'快照',Comments:'评论','Schema explorer':'数据结构浏览器','Reusable components':'可复用组件','Keyboard shortcuts':'键盘快捷键','Page settings':'页面设置'}).map(([en,zh])=>[`text="${en}"`,`text="${zh}"`]),
    ["'Shrink horizontally'","'收窄页面'"],["'Stretch horizontally'","'加宽页面'"],
    ['<Menu.Button className=', '<Menu.Button aria-label="更多操作" className='],
  ],
  'LiveButton.tsx': [
    ['title="Page never saved"','title="尚无保存版本"'],
    ['message="Save this page to see a saved version."','message="保存页面后即可查看已保存的版本。"'],
    ['Saved version','已保存版本'],
  ],
  'PrivateDocumentPage.tsx': [
    ["'Editing'","'编辑中'"],['>Viewing</span>','>查看中</span>'],
    ['<span>Edit</span>','<span>编辑</span>'],['<span>Save</span>','<span>保存</span>'],
    ['title="Click to save"','title="点击保存"'],
    ['message="This notebook has unsaved changes."','message="此笔记本有尚未保存到版本的更改。"'],
  ],
  'Dashboard/index.tsx': [
    ["'Editing'","'编辑中'"],['>Viewing</span>','>查看中</span>'],
    ['<span>Edit</span>','<span>编辑</span>'],['<span>Save</span>','<span>保存</span>'],
    ['title="Click to save"','title="点击保存"'],
    ['message="This dashboard has unsaved changes."','message="此仪表板有尚未保存到版本的更改。"'],
  ],
  'DashboarNotebookGroupButton.tsx': [
    ['<div className="flex items-center px-2 relative">','<div className="flex items-center px-2 relative" style={{flexShrink:0,whiteSpace:"nowrap"}}>'],
    ['<span>Notebook</span>','<span>笔记本</span>'],['<span>Dashboard</span>','<span>仪表板</span>'],
    ['title="This page has not been saved"','title="此页面尚未保存"'],
    ['message="Ask an editor to save this page to view the dashboard."','message="请先保存页面，再查看仪表板。"'],
  ],
  'v2Editor/PlusButton.tsx': [
    ['<span>Add block</span>','<span>添加单元格</span>'],
    ...Object.entries({Text:'文本',Query:'查询',Visualization:'可视化',Pivot:'透视表',Writeback:'数据回写',Input:'输入'}).map(([en,zh])=>[`text="${en}"`,`text="${zh}"`]),
    ["text: 'Text'","text: '文本'"],["text: 'Dropdown'","text: '下拉选项'"],["text: 'Date'","text: '日期'"],
  ],
  'RunAllV2.tsx': [
    ['/> Run all','/> 全部运行'],["? 'Stopping' : `Running (${current}/${total})`","? '正在停止' : `运行中（${current}/${total}）`"],
  ],
  'EnvBar.tsx': [
    ['>Environment variables</span>','>环境变量</span>'],['>Files</span>','>文件</span>'],
    ['>Loading</LoadingBadge>','>加载中</LoadingBadge>'],['>Starting</YellowBadge>','>启动中</YellowBadge>'],
    ['>Running</div>','>运行中</div>'],['>Stopped</GrayBadge>','>已停止</GrayBadge>'],
    ['>Stopping</YellowBadge>','>停止中</YellowBadge>'],['>Failing</RedBadge>','>运行异常</RedBadge>'],
    ['Restart environment','重启运行环境'],
  ],
};

export function localizeNotebookChrome(file,source){
  const name=file.replaceAll('\\','/').split('/components/')[1];
  const pairs=labels[name];
  if(!pairs)return source;
  for(const [from,to] of pairs){
    if(!source.includes(from))throw new Error(`Notebook translation boundary changed: ${name}: ${from}`);
    source=source.replaceAll(from,to);
  }
  return source;
}
