/** Framework-free event interface shared by the host navigation and GW in one page. */
export function createEventChannel(path = '/api/analysis/v1/events') {
  const url = new URL(path, globalThis.location.href);
  if (url.origin !== globalThis.location.origin) throw new Error('分析事件必须使用同源接口');
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  const listeners = new Set(), statusListeners = new Set();
  let socket, retry, deadline, attempt = 0, status = 'closed', connected;
  const deliver = (listener, value) => { try { listener(value); } catch (error) { console.error('Analysis event listener failed', error); } };
  const setStatus = value => { status = value; for (const fn of statusListeners) deliver(fn, value); };
  const active = () => listeners.size + statusListeners.size > 0;
  const connect = () => {
    if (socket || !active()) return;
    clearTimeout(retry); setStatus(attempt ? 'reconnecting' : 'connecting');
    const current = new WebSocket(url); socket = current;
    deadline = setTimeout(() => current.close(), 10000);
    current.onmessage = message => {
      if (socket !== current) return;
      let event;
      try { event = JSON.parse(message.data); } catch { current.close(1002, 'Invalid event'); return; }
      if (event.type === 'connected') { clearTimeout(deadline); attempt = 0; connected = event; setStatus('open'); }
      for (const fn of listeners) deliver(fn, event);
    };
    current.onerror = () => { if (socket === current) setStatus('reconnecting'); };
    current.onclose = () => {
      if (socket !== current) return;
      clearTimeout(deadline); socket = null; connected = null;
      setStatus(active() ? 'reconnecting' : 'closed');
      if (active()) retry = setTimeout(connect, Math.min(500 * 2 ** attempt++, 10000));
    };
  };
  const release = () => {
    if (active()) return;
    clearTimeout(retry); clearTimeout(deadline);
    const prior = socket; socket = null; connected = null; attempt = 0;
    prior?.close(); setStatus('closed');
  };
  return {
    subscribe(listener) {
      listeners.add(listener);
      const current = connected;
      if (current) queueMicrotask(() => { if (listeners.has(listener) && connected === current) deliver(listener, current); });
      connect();
      return () => { listeners.delete(listener); release(); };
    },
    subscribeStatus(listener) {
      statusListeners.add(listener); deliver(listener, status); connect();
      return () => { statusListeners.delete(listener); release(); };
    }
  };
}
