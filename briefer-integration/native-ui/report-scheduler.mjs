// Yjs can emit many updates while a large document is mounted. Report the
// latest view state, not one HTTP request for every intermediate event.
export function createReportScheduler(send) {
  let requested=0,running=null;
  return function report(){
    requested++;
    if(!running)running=(async()=>{
      // Assign running before send can complete or throw synchronously.
      await Promise.resolve();
      try{
        let sent;
        do{sent=requested;await send();}while(sent!==requested);
      }finally{running=null;}
    })();
    return running;
  };
}
