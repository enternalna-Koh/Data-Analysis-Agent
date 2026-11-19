/** One authenticated event socket per browser page; RPC stays ordinary HTTP. */
export function createBrieferEvents({service,reject,WebSocketServer}) {
  const server=new WebSocketServer({noServer:true,maxPayload:1024,perMessageDeflate:false}),alive=new Set();
  const send=(socket,event)=>{if(socket.readyState!==1)return;if(socket.bufferedAmount>1024*1024){socket.terminate();return;}socket.send(JSON.stringify(event));};
  const unsubscribe=service.subscribe(event=>{for(const socket of server.clients)send(socket,event);});
  server.on('connection',socket=>{
    alive.add(socket);socket.on('pong',()=>alive.add(socket));socket.on('close',()=>alive.delete(socket));socket.on('error',()=>socket.terminate());socket.on('message',()=>socket.close(1008,'Use RPC for requests'));
    send(socket,{type:'connected',barriers:[...service.barriers.values()].map(b=>({barrierId:b.id,projectId:b.projectId,documentId:b.documentId,viewIds:[...b.pending]}))});
    for(const b of service.barriers.values())send(socket,{type:'prepare',projectId:b.projectId,documentId:b.documentId,barrierId:b.id,viewIds:[...b.pending]});
  });
  const timer=setInterval(()=>{for(const socket of server.clients)if(!alive.delete(socket))socket.terminate();else socket.ping();},15000);timer.unref?.();
  return {
    upgrade(req,socket,head){const status=reject(req);if(status){socket.end(`HTTP/1.1 ${status} Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);return;}server.handleUpgrade(req,socket,head,ws=>server.emit('connection',ws,req));},
    dispose(){clearInterval(timer);unsubscribe();for(const socket of server.clients)socket.terminate();server.close();alive.clear();}
  };
}
