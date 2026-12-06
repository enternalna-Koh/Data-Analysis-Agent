import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createConnection, createServer } from 'node:net';
import { networkInterfaces } from 'node:os';

export function dockerIngress(routeTable, interfaces) {
  const route = routeTable.split('\n').find(line => /^\S+\s+00000000\s+[0-9a-f]{8}\s/i.test(line));
  const [device, , gatewayHex] = route?.trim().split(/\s+/) ?? [];
  const address = interfaces[device]?.find(iface => iface.family === 'IPv4' && !iface.internal)?.address;
  if (!address || gatewayHex === '00000000') throw new Error('Docker IPv4 bridge address and gateway are required');
  return { address, gateway: Array.from(Buffer.from(gatewayHex, 'hex')).reverse().join('.') };
}

if (import.meta.main) {
  const port = 3081;
  const { address, gateway } = dockerIngress(readFileSync('/proc/net/route', 'utf8'), networkInterfaces());
  // DSH must stay on loopback. Accept only the Docker host gateway, not other app containers.
  const server = createServer(socket => {
    if (socket.remoteAddress !== gateway) return socket.destroy();
    const upstream = createConnection(port, '127.0.0.1');
    socket.on('error', () => upstream.destroy());
    upstream.on('error', () => socket.destroy());
    socket.on('close', () => upstream.destroy());
    upstream.on('close', () => socket.destroy());
    socket.pipe(upstream).pipe(socket);
  });
  const listening = once(server, 'listening');
  server.listen(port, address);
  await listening;

  const dsh = spawn(process.execPath, process.argv.slice(2), { stdio: 'inherit' });
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => dsh.kill(signal));
  const [code] = await once(dsh, 'exit');
  process.exit(code ?? 1);
}
