import test from 'node:test';
import assert from 'node:assert/strict';
import {alarmReportSchema,validateAlarmReport} from '../analysis-contracts/alarm-reports.mjs';
import {fileToolDefinitions} from '../graphic-analysis/dsh-adapter/file-tools.mjs';

test('layout is an optional two-value public contract; generation owns the default without mutating validation input',()=>{
  const args={fileId:'file_'+'a'.repeat(32),date:'2026-09-01',shift:'夜班'};
  assert.equal(alarmReportSchema.properties.layout.default,'template');
  assert.equal(validateAlarmReport(args),args);
  assert.ok(!Object.hasOwn(args,'layout'));
  for(const layout of ['template','standard'])assert.equal(validateAlarmReport({...args,layout}).layout,layout);
  for(const layout of ['original','',null,{},1])assert.throws(()=>validateAlarmReport({...args,layout}),{code:'INVALID_REPORT'});
  const generate=fileToolDefinitions.find(tool=>tool.name==='analysis_generate_alarm_report');
  assert.deepEqual(generate.parameters.layout.enum,['template','standard']);
  assert.notEqual(generate.parameters.layout.required,true);
  for(const name of ['fileId','date','shift'])assert.equal(generate.parameters[name].required,true);
});
