import {parentPort,workerData} from 'node:worker_threads';
import {generateAlarmWorkbookFiles} from './alarm-report.mjs';
try { parentPort.postMessage({ok:true,value:await generateAlarmWorkbookFiles(workerData)}); }
catch(error){parentPort.postMessage({ok:false,error:{code:error.code??'REPORT_GENERATION_FAILED',message:error.message,details:error.details??{}}});}
