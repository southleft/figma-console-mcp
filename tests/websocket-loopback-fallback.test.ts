/**
 * The bridge binds `localhost`, which Node can resolve to the IPv6 loopback
 * only. When ::1 doesn't accept connections on a machine, the server must
 * re-bind on 127.0.0.1 instead of sitting unreachable.
 */
import { createServer, type Server } from 'net';
import { lookup } from 'dns/promises';
import { FigmaWebSocketServer, canConnect } from '../src/core/websocket-server';

const realProbe = FigmaWebSocketServer.loopbackProbe;
const servers: FigmaWebSocketServer[] = [];
const blockers: Server[] = [];

afterEach(async () => {
  FigmaWebSocketServer.loopbackProbe = realProbe;
  for (const s of servers.splice(0)) await s.stop();
  for (const b of blockers.splice(0)) await new Promise((r) => b.close(() => r(null)));
});

/** Whether `localhost` binds to ::1 here (macOS usually; many Linux CI boxes don't). */
async function localhostIsIPv6(): Promise<boolean> {
  const first = await lookup('localhost');
  return first.family === 6;
}

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => {
      const port = (s.address() as any).port;
      s.close(() => resolve(port));
    });
  });
}

describe('canConnect', () => {
  it('is true for a listening port and false for a closed one', async () => {
    const s = createServer();
    await new Promise((r) => s.listen(0, '127.0.0.1', () => r(null)));
    blockers.push(s);
    const port = (s.address() as any).port;
    expect(await canConnect('127.0.0.1', port, 1000)).toBe(true);
    expect(await canConnect('127.0.0.1', await freePort(), 1000)).toBe(false);
  });
});

describe('loopback fallback', () => {
  it('re-binds on 127.0.0.1 when ::1 is unreachable', async () => {
    if (!(await localhostIsIPv6())) return; // nothing to fall back from on this host
    FigmaWebSocketServer.loopbackProbe = async () => false;
    const port = await freePort();
    const server = new FigmaWebSocketServer({ port });
    servers.push(server);
    await server.start();
    expect(server.address()?.address).toBe('127.0.0.1');
    expect(server.loopbackFallback).toBe('127.0.0.1');
    expect(await canConnect('127.0.0.1', port, 1000)).toBe(true);
  });

  it('keeps ::1 when it is reachable', async () => {
    if (!(await localhostIsIPv6())) return;
    FigmaWebSocketServer.loopbackProbe = async () => true;
    const server = new FigmaWebSocketServer({ port: await freePort() });
    servers.push(server);
    await server.start();
    expect(server.address()?.address).toBe('::1');
    expect(server.loopbackFallback).toBeNull();
  });

  it('fails with EADDRINUSE when another process holds 127.0.0.1 on that port, so the caller tries the next port', async () => {
    if (!(await localhostIsIPv6())) return;
    FigmaWebSocketServer.loopbackProbe = async () => false;
    const port = await freePort();
    const blocker = createServer();
    await new Promise((r) => blocker.listen(port, '127.0.0.1', () => r(null)));
    blockers.push(blocker);
    const server = new FigmaWebSocketServer({ port });
    await expect(server.start()).rejects.toMatchObject({ code: 'EADDRINUSE' });
  });

  it("treats host 'localhost' (what local.ts passes) as the default and still checks", async () => {
    if (!(await localhostIsIPv6())) return;
    FigmaWebSocketServer.loopbackProbe = async () => false;
    const server = new FigmaWebSocketServer({ port: await freePort(), host: 'localhost' });
    servers.push(server);
    await server.start();
    expect(server.address()?.address).toBe('127.0.0.1');
  });

  it('never probes when a host is set explicitly', async () => {
    const probe = jest.fn(async () => false);
    FigmaWebSocketServer.loopbackProbe = probe;
    const server = new FigmaWebSocketServer({ port: await freePort(), host: '127.0.0.1' });
    servers.push(server);
    await server.start();
    expect(probe).not.toHaveBeenCalled();
    expect(server.address()?.address).toBe('127.0.0.1');
  });
});
