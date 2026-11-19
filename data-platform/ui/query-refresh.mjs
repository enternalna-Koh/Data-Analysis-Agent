// One scheduled query per settled result. The caller owns running/error state.
export function scheduleQueryRefresh({seconds,run,visibility=document,setTimer=setTimeout,clearTimer=clearTimeout}) {
  let timer,disposed=false;
  const schedule=()=>{
    clearTimer(timer);
    if(!disposed&&seconds>0&&visibility.visibilityState==='visible')timer=setTimer(()=>{
      if(!disposed&&visibility.visibilityState==='visible')run();
    },seconds*1000);
  };
  schedule();visibility.addEventListener('visibilitychange',schedule);
  return()=>{disposed=true;clearTimer(timer);visibility.removeEventListener('visibilitychange',schedule);};
}
