import React, {useMemo} from 'react';
import {getViewEncodingFields} from '../../../graphic-walker/packages/graphic-walker/src/store/storeStateLib';
import {specToWorkflow} from '../../../graphic-walker/packages/graphic-walker/src/utils/workflow';
import {dataQuery} from '../../../graphic-walker/packages/graphic-walker/src/computation';
import {fold2} from '../../../graphic-walker/packages/graphic-walker/src/lib/op/fold';
import {notebookTableColumns} from './notebook-pivot.mjs';
import {NotebookTableBrowser} from './notebook-table-browser';
import {createTablePageLoader,browserFieldType} from './table-browser.mjs';

/** Saved raw tables use the same GW workflow without constructing a pivot matrix. */
export function NotebookRawTable({chart,fields,computation,height,appearance,onRender,onError}:any){
  const visible=useMemo(()=>getViewEncodingFields(chart.encodings,chart.config.geoms[0]),[chart]);
  const columns=useMemo(()=>notebookTableColumns(visible,false,undefined,chart.layout.notebookTable?.columnOrder??fields.map((f:any)=>f.fid)).map((column:any)=>({...column,type:browserFieldType(visible.find(f=>f.fid===column.key))})),[visible,chart,fields]);
  const bounded=chart.config.limit>0||chart.config.folds?.length;
  const loadPage=useMemo(()=>{
    const query=specToWorkflow(chart),allFields=[...chart.encodings.dimensions,...chart.encodings.measures];
    return createTablePageLoader({columns,computation,workflow:query.workflow,
      ...(bounded?{loadComplete:()=>dataQuery(computation,query.workflow,query.limit).then(rows=>fold2(rows,false,allFields,visible.filter(f=>f.analyticType==='measure'),visible.filter(f=>f.analyticType==='dimension'),chart.config.folds))}:{})});
  },[chart,visible,columns,computation,bounded]);
  return <div style={{height:'100%',minHeight:0,overflow:'auto'}} data-testid="notebook-raw-table">
    <NotebookTableBrowser columns={columns} loadPage={loadPage} height={height} appearance={appearance} label="当前输入快照 · 明细视图" onRender={onRender} onError={onError}
      note={chart.config.limit>0?`图表已限定最多 ${chart.config.limit} 行；分页、筛选和排序仅作用于该结果集合。`:'浏览固定输入快照；此处筛选和排序不会修改已保存图表。'}/>
  </div>;
}
