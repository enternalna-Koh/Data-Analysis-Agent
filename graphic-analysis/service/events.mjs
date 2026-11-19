/** Event-only transport. Authentication and upgrade registration belong to DSH. */
export function createEventAdapter({ service, reject, WebSocketServer }) {
  const server = new WebSocketServer({ noServer: true, maxPayload: 1024, perMessageDeflate: false });
  const alive = new Set();
  const send = (socket, event) => {
    if (socket.readyState !== 1) return;
    // Slow readers reconnect and reload state rather than accumulate messages forever.
    if (socket.bufferedAmount > 1024 * 1024) { socket.terminate(); return; }
    socket.send(JSON.stringify(event));
  };
  const unsubscribe = service.subscribe(event => { for (const socket of server.clients) send(socket, event); });
  server.on('connection', socket => {
    alive.add(socket);
    socket.on('pong', () => alive.add(socket));
    socket.on('close', () => alive.delete(socket));
    socket.on('error', () => socket.terminate());
    socket.on('message', () => socket.close(1008, 'Events are read-only; use the authenticated RPC endpoint.'));
    send(socket, { type: 'connected', barriers: [...service.barriers].map(([projectId, b]) => ({ projectId, barrierId: b.id })) });
    for (const [projectId, barrier] of service.barriers) send(socket, { type: 'prepare', projectId, barrierId: barrier.id, viewIds: [...barrier.pending] });
  });
  const heartbeat = setInterval(() => {
    for (const socket of server.clients) {
      if (!alive.delete(socket)) socket.terminate();
      else socket.ping();
    }
  }, 15000);
  heartbeat.unref?.();
  return {
    upgrade(req, socket, head) {
      const status = reject(req);
      if (status) {
        socket.end(`HTTP/1.1 ${status} ${status === 401 ? 'Unauthorized' : 'Forbidden'}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
        return;
      }
      server.handleUpgrade(req, socket, head, ws => server.emit('connection', ws, req));
    },
    dispose() {
      clearInterval(heartbeat); unsubscribe();
      for (const socket of server.clients) socket.terminate();
      alive.clear(); server.close();
    }
  };
}
