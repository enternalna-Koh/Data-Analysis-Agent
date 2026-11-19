import { toolkitSchemas } from '../../analysis-contracts/toolkit.mjs';
import { toDshSchema } from '../../analysis-contracts/schema.mjs';

const descriptions = {
  capabilities: ['analysis_capabilities','查询已安装分析接口的能力、限制和用法。默认返回简要目录；topic=charts/query/files 返回共享契约与示例。不读源码、不操作界面。'],
  'chart.validate': ['analysis_validate_chart','在保存前预检查图表创建或修改，验证字段、配置并实际计算最多 20 行结果。创建传 spec；修改传 chartId+changes。只读，不提交草稿、不占用 operationId、不增加版本；成功也不代表已保存或已显示。'],
  'chart.data': ['analysis_chart_data','按已保存图表的筛选、聚合、排序和图表数量限制读取计算结果，包含列名和翻页信息。需要 chartId 和最新 expectedRevision；有未保存编辑返回冲突。不是画面截图，也不包含透视布局/堆叠等渲染后的几何信息。'],
};
export const toolkitToolDefinitions = Object.entries(descriptions).map(([method,[name,description]]) => ({ method, name, description, parameters: toDshSchema(toolkitSchemas[method]).properties }));
