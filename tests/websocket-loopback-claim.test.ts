/**
 * A bridge port is claimed on both loopback addresses.
 *
 * The server called listen(port, 'localhost'), which binds only the address
 * `localhost` resolves to first (::1 on a Mac). The same port number stayed
 * free on the other address and a second server could take it there: one
 * started with FIGMA_WS_HOST=127.0.0.1, or one that had re-bound on 127.0.0.1
 * because ::1 was unreachable. Seen live: two servers on 9224, and the plugin,
 * which connects to `localhost`, reaching only one of them.
 *
 * Every port here is outside 9223-9232, the range real servers use.
 */
import { get } from 'http';
import { createServer, type Server } from 'net';
import { WebSocket } from 'ws';
import { FigmaWebSocketServer, isAddressFamilyUnavailable } from '../src/core/websocket-server';

jest.setTimeout(30000);

const V4 = '127.0.0.1';
const V6 = '::1';
// Addresses no machine has: 192.0.2.0/24 and 2001:db8::/32 are reserved for documentation
const NO_SUCH_V4 = '192.0.2.1';
const NO_SUCH_V6 = '2001:db8::1';

const defaults = { probe: FigmaWebSocketServer.loopbackProbe, addresses: FigmaWebSocketServer.loopbackAddresses };
const servers: FigmaWebSocketServer[] = [];
const blockers: Server[] = [];
const sockets: WebSocket[] = [];

afterEach(async () => {
  FigmaWebSocketServer.loopbackProbe = defaults.probe;
  FigmaWebSocketServer.loopbackAddresses = defaults.addresses;
  for (const ws of sockets.splice(0)) ws.terminate();
  await Promise.all(servers.splice(0).map((s) => s.stop()));
  await Promise.all(blockers.splice(0).map((b) => new Promise((r) => b.close(() => r(null)))));
});

/** Whether host:port can be bound right now. */
function isFree(port: number, host: string): Promise<boolean> {
  return new Promise((resolve) => {
    const s = createServer();
    s.once('error', () => resolve(false));
    s.listen(port, host, () => s.close(() => resolve(true)));
  });
}

/** Another program holding one address of a port. */
function hold(port: number, host: string): Promise<Server> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once('error', reject);
    s.listen(port, host, () => {
      blockers.push(s);
      resolve(s);
    });
  });
}

let hasV6 = true;
beforeAll(async () => {
  hasV6 = await isFree(0, V6); // many CI containers have no IPv6 loopback
});

/** `count` consecutive port numbers free on both addresses. */
async function freePorts(count: number): Promise<number[]> {
  for (let attempt = 0; attempt < 100; attempt++) {
    const base = 20000 + Math.floor(Math.random() * 8000);
    const ports = Array.from({ length: count }, (_, i) => base + i);
    const free = await Promise.all(ports.flatMap((p) => [isFree(p, V4), hasV6 ? isFree(p, V6) : Promise.resolve(true)]));
    if (free.every(Boolean)) return ports;
  }
  throw new Error('no free port range found');
}
const freePort = async () => (await freePorts(1))[0];

function make(options: { port: number; host?: string }): FigmaWebSocketServer {
  const server = new FigmaWebSocketServer(options);
  servers.push(server);
  return server;
}

/** What src/local.ts does at startup: the first port in the range that binds. */
async function startInRange(ports: number[], host?: string): Promise<FigmaWebSocketServer> {
  for (const port of ports) {
    const server = new FigmaWebSocketServer({ port, host });
    try {
      await server.start();
      servers.push(server);
      return server;
    } catch (error: any) {
      if (error?.code === 'EADDRINUSE') continue;
      throw error;
    }
  }
  throw new Error(`no port left in ${ports[0]}-${ports[ports.length - 1]}`);
}

function health(host: string, port: number): Promise<any> {
  return new Promise((resolve, reject) => {
    get({ host, port, path: '/health', agent: false }, (res) => {
      let body = '';
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => resolve(JSON.parse(body)));
    }).on('error', reject);
  });
}

/** A stand-in plugin: connects, reads SERVER_HELLO, identifies its file. */
function plugin(url: string, fileKey: string): Promise<any> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    sockets.push(ws);
    ws.on('error', reject);
    ws.on('message', (raw) => {
      const message = JSON.parse(raw.toString());
      if (message.type !== 'SERVER_HELLO') return;
      ws.send(JSON.stringify({ type: 'FILE_INFO', data: { fileKey, fileName: fileKey, currentPage: 'Page 1' } }));
      resolve(message.data);
    });
  });
}

const until = async (pred: () => boolean, timeoutMs = 3000) => {
  const end = Date.now() + timeoutMs;
  while (!pred() && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
  return pred();
};

const hosts = (server: FigmaWebSocketServer) => server.addresses().map((a) => a.address);
const bothLoopbacks = () => (hasV6 ? [V4, V6] : [V4]);

describe('the default host claims the port on both loopback addresses', () => {
  it('listens on 127.0.0.1 and on ::1, with the same number', async () => {
    const port = await freePort();
    const server = make({ port });
    await server.start();

    expect(server.addresses().map((a) => [a.address, a.port])).toEqual(bothLoopbacks().map((h) => [h, port]));
    expect(server.address()).toMatchObject({ address: V4, port });
    for (const host of bothLoopbacks()) expect((await health(host, port)).status).toBe('ok');
  });

  it("does the same for host 'localhost', which is what local.ts passes", async () => {
    const port = await freePort();
    const server = make({ port, host: 'localhost' });
    await server.start();
    expect(hosts(server)).toEqual(bothLoopbacks());
  });

  it('is one server behind both: plugins reaching either address land in the same place', async () => {
    const port = await freePort();
    const server = make({ port });
    await server.start();

    const viaV4 = await plugin(`ws://${V4}:${port}`, 'file-over-ipv4');
    const viaV6 = hasV6 ? await plugin(`ws://[${V6}]:${port}`, 'file-over-ipv6') : null;

    const expected = hasV6 ? ['file-over-ipv4', 'file-over-ipv6'] : ['file-over-ipv4'];
    expect(await until(() => server.getConnectedFiles().length === expected.length)).toBe(true);
    expect(server.getConnectedFiles().map((f) => f.fileKey).sort()).toEqual(expected);
    expect(viaV4).toMatchObject({ port, pid: process.pid });
    if (viaV6) expect(viaV6).toMatchObject({ port, pid: process.pid });
  });

  it('picks one number for both addresses when the system assigns the port', async () => {
    const server = make({ port: 0 });
    await server.start();
    const ports = new Set(server.addresses().map((a) => a.port));
    expect(ports.size).toBe(1);
    expect([...ports][0]).toBeGreaterThan(0);
    expect(hosts(server)).toEqual(bothLoopbacks());
  });

  it('frees both addresses when it stops', async () => {
    const port = await freePort();
    const server = make({ port });
    await server.start();
    await server.stop();

    expect(server.addresses()).toEqual([]);
    expect(await isFree(port, V4)).toBe(true);
    if (hasV6) expect(await isFree(port, V6)).toBe(true);
  });

  it('an explicit host is bound as given, on that address only', async () => {
    const port = await freePort();
    const server = make({ port, host: V4 });
    await server.start();
    expect(hosts(server)).toEqual([V4]);
    if (hasV6) expect(await isFree(port, V6)).toBe(true);
  });
});

describe('two servers never share a port number', () => {
  it('the default server cannot start where another server holds 127.0.0.1, and leaves ::1 alone', async () => {
    // start order 1: a server with FIGMA_WS_HOST=127.0.0.1 is already there
    const port = await freePort();
    await make({ port, host: V4 }).start();

    const second = make({ port });
    await expect(second.start()).rejects.toMatchObject({ code: 'EADDRINUSE' });

    expect(second.isStarted()).toBe(false);
    expect(second.address()).toBeNull();
    if (hasV6) expect(await isFree(port, V6)).toBe(true);
  });

  it('a server with FIGMA_WS_HOST=127.0.0.1 cannot start where the default server is', async () => {
    // start order 2: the default server is already there. It used to hold ::1
    // only (on a Mac), and this second server started on the same number.
    const port = await freePort();
    await make({ port }).start();

    await expect(make({ port, host: V4 }).start()).rejects.toMatchObject({ code: 'EADDRINUSE' });
    if (hasV6) await expect(make({ port, host: V6 }).start()).rejects.toMatchObject({ code: 'EADDRINUSE' });
  });

  it('gives 127.0.0.1 back when ::1 is taken, so the port is all or nothing', async () => {
    if (!hasV6) return;
    // What a server up to 2.5.1 holds on a Mac: `localhost`, which is ::1 alone
    const port = await freePort();
    await hold(port, V6);

    const server = make({ port });
    await expect(server.start()).rejects.toMatchObject({ code: 'EADDRINUSE' });

    expect(server.isStarted()).toBe(false);
    expect(await isFree(port, V4)).toBe(true);
  });

  it('either start order ends on two numbers', async () => {
    const ports = await freePorts(6);

    const explicitFirst = await startInRange(ports.slice(0, 3), V4);
    const thenDefault = await startInRange(ports.slice(0, 3));
    expect(explicitFirst.address()!.port).toBe(ports[0]);
    expect(thenDefault.address()!.port).toBe(ports[1]);

    const defaultFirst = await startInRange(ports.slice(3));
    const thenExplicit = await startInRange(ports.slice(3), V4);
    expect(defaultFirst.address()!.port).toBe(ports[3]);
    expect(thenExplicit.address()!.port).toBe(ports[4]);
  });

  it('ten servers started in the same moment each get their own number, on both addresses', async () => {
    for (let round = 0; round < 3; round++) {
      const ports = await freePorts(12);

      const started = await Promise.all(Array.from({ length: 10 }, () => startInRange(ports)));

      const numbers = started.map((s) => s.address()!.port);
      expect(new Set(numbers).size).toBe(10);
      for (const server of started) {
        expect(hosts(server)).toEqual(bothLoopbacks());
        expect(new Set(server.addresses().map((a) => a.port)).size).toBe(1);
      }
      await Promise.all(servers.splice(0).map((s) => s.stop()));
    }
  });

  it('started together with servers pinned to one address, a default server still has its number to itself', async () => {
    const ports = await freePorts(12);
    const pinned = hasV6 ? [V4, V4, V6, V6] : [V4, V4];
    const kinds: Array<string | undefined> = [undefined, undefined, undefined, undefined, undefined, ...pinned];

    const started = await Promise.all(kinds.map((host) => startInRange(ports, host)));

    const numberOf = (s: FigmaWebSocketServer) => s.address()!.port;
    started.slice(0, 5).forEach((server) => {
      expect(hosts(server)).toEqual(bothLoopbacks());
      expect(started.filter((other) => numberOf(other) === numberOf(server))).toEqual([server]);
    });
    // Two servers pinned to the SAME address never share a number either
    for (const host of new Set(pinned)) {
      const onHost = started.filter((s) => s.address()!.address === host && s.addresses().length === 1);
      expect(new Set(onHost.map(numberOf)).size).toBe(onHost.length);
    }
  });
});

describe('a machine without one of the two addresses', () => {
  it('serves on IPv4 alone when there is no IPv6 loopback', async () => {
    const probe = jest.fn(async () => true);
    FigmaWebSocketServer.loopbackProbe = probe;
    FigmaWebSocketServer.loopbackAddresses = [V4, NO_SUCH_V6];
    const port = await freePort();

    const server = make({ port });
    await server.start();

    expect(hosts(server)).toEqual([V4]);
    expect((await health(V4, port)).status).toBe('ok');
    // Not the "::1 refuses connections" case: there is nothing to restart the Mac for
    expect(server.loopbackFallback).toBeNull();
    expect(probe).not.toHaveBeenCalled();
  });

  it('still fails with EADDRINUSE there when the port is taken, so the caller moves on', async () => {
    FigmaWebSocketServer.loopbackAddresses = [V4, NO_SUCH_V6];
    const port = await freePort();
    await hold(port, V4);
    await expect(make({ port }).start()).rejects.toMatchObject({ code: 'EADDRINUSE' });
  });

  it('serves on IPv6 alone when there is no IPv4 loopback', async () => {
    if (!hasV6) return;
    FigmaWebSocketServer.loopbackAddresses = [NO_SUCH_V4, V6];
    const port = await freePort();
    const server = make({ port });
    await server.start();
    expect(hosts(server)).toEqual([V6]);
  });

  it('fails with the bind error, not EADDRINUSE, when neither address exists', async () => {
    FigmaWebSocketServer.loopbackAddresses = [NO_SUCH_V4, NO_SUCH_V6];
    const server = make({ port: await freePort() });
    const error: any = await server.start().then(() => null, (e) => e);
    expect(isAddressFamilyUnavailable(error)).toBe(true);
    expect(server.isStarted()).toBe(false);
  });

  it('tells "no such address" from every other bind error', () => {
    expect(isAddressFamilyUnavailable({ code: 'EADDRNOTAVAIL' })).toBe(true);
    expect(isAddressFamilyUnavailable({ code: 'EAFNOSUPPORT' })).toBe(true);
    expect(isAddressFamilyUnavailable({ code: 'EADDRINUSE' })).toBe(false);
    expect(isAddressFamilyUnavailable({ code: 'EACCES' })).toBe(false);
    expect(isAddressFamilyUnavailable(undefined)).toBe(false);
  });
});

describe('::1 bound but refusing connections', () => {
  // A Mac out of local ports after a long uptime. A server used to leave ::1
  // for 127.0.0.1, and a server that found ::1 working took the same number.
  it('serves on 127.0.0.1, says so, and keeps the number claimed on ::1', async () => {
    if (!hasV6) return;
    FigmaWebSocketServer.loopbackProbe = async () => false;
    const port = await freePort();
    const server = make({ port });
    await server.start();

    expect(server.loopbackFallback).toBe(V4);
    expect(server.address()!.address).toBe(V4);
    expect((await health(V4, port)).status).toBe('ok');
    expect(hosts(server)).toEqual([V4, V6]);
    await expect(make({ port, host: V6 }).start()).rejects.toMatchObject({ code: 'EADDRINUSE' });
  });

  it('a default server that finds ::1 working ends on another number', async () => {
    if (!hasV6) return;
    const ports = await freePorts(4);
    FigmaWebSocketServer.loopbackProbe = async () => false;
    const first = await startInRange(ports);
    FigmaWebSocketServer.loopbackProbe = defaults.probe;
    const second = await startInRange(ports);

    expect(first.address()!.port).toBe(ports[0]);
    expect(second.address()!.port).toBe(ports[1]);
    expect(second.loopbackFallback).toBeNull();
  });

  it('a plugin that connects while ::1 is being checked is served, and told the port', async () => {
    if (!hasV6) return;
    let hello: any = null;
    FigmaWebSocketServer.loopbackProbe = async (_host, port) => {
      hello = await plugin(`ws://${V4}:${port}`, 'early-file');
      return true;
    };
    const port = await freePort();
    const server = make({ port });
    await server.start();

    expect(hello).toMatchObject({ port, pid: process.pid });
    expect(await until(() => server.getConnectedFiles().length === 1)).toBe(true);
  });

  it('a start that fails after binding leaves nothing listening', async () => {
    if (!hasV6) return;
    FigmaWebSocketServer.loopbackProbe = async (_host, port) => {
      await plugin(`ws://${V4}:${port}`, 'early-file');
      throw new Error('probe broke');
    };
    const port = await freePort();
    const server = make({ port });
    await expect(server.start()).rejects.toThrow('probe broke');

    expect(server.isStarted()).toBe(false);
    expect(server.addresses()).toEqual([]);
    expect(await isFree(port, V4)).toBe(true);
    expect(await isFree(port, V6)).toBe(true);
  });
});

describe('before the port is fully claimed', () => {
  it('accepts no plugin: a server that may still give the port up has nobody connected to it', async () => {
    const port = await freePort();
    const server = make({ port });
    await server.start();
    // The state start() is in between its first bind and its last
    (server as any)._acceptingUpgrades = false;

    const refused = await new Promise<boolean>((resolve) => {
      const ws = new WebSocket(`ws://${V4}:${port}`);
      sockets.push(ws);
      ws.on('open', () => resolve(false));
      ws.on('error', () => resolve(true));
    });

    expect(refused).toBe(true);
    expect(server.getConnectedFiles()).toEqual([]);
    // /health still answers: a sibling's reaper asking "are you alive" gets a yes
    expect((await health(V4, port)).status).toBe('ok');
  });
});

describe("an explicit loopback host next to a server on the other loopback address", () => {
	it("treats the number as taken when another server answers on the other address", async () => {
		const { createServer } = await import("net");
		const other = createServer();
		const port: number = await new Promise((resolve, reject) => {
			other.once("error", reject);
			other.listen(0, "::1", () => resolve((other.address() as any).port));
		}).catch(() => 0 as number);
		if (!port) return; // no IPv6 loopback on this machine
		const server = new FigmaWebSocketServer({ port, host: "127.0.0.1" });
		try {
			await expect(server.start()).rejects.toMatchObject({ code: "EADDRINUSE" });
		} finally {
			await server.stop().catch(() => {});
			await new Promise((r) => other.close(() => r(null)));
		}
	});
});
