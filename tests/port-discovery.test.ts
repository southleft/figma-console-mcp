/**
 * Tests for the port discovery module.
 * Covers: port range generation, port file lifecycle, PID validation,
 * stale file cleanup, zombie detection, heartbeat, and multi-instance discovery.
 */

import { existsSync, readFileSync, writeFileSync, unlinkSync, mkdtempSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { spawn } from 'child_process';
import { WebSocketServer as WSServer } from 'ws';
import {
  DEFAULT_WS_PORT,
  PORT_RANGE_SIZE,
  DEFAULT_PORT_RANGE_SIZE,
  MAX_PORT_RANGE_SIZE,
  parsePortRangeSize,
  formatPortRange,
  MAX_PORT_FILE_AGE_MS,
  HEARTBEAT_STALE_MS,
  HEARTBEAT_INTERVAL_MS,
  EVICTION_MIN_AGE_MS,
  TERMINATE_GRACE_MS,
  ORPHAN_MIN_AGE_MS,
  REAP_INTERVAL_MS,
  KILL_ELIGIBLE_EXTRA_STALE_MS,
  getPortRange,
  getPortFilePath,
  advertisePort,
  unadvertisePort,
  readPortFile,
  discoverActiveInstances,
  cleanupStalePortFiles,
  cleanupStalePortFilesAsync,
  cleanupOrphanedProcesses,
  cleanupOrphanedProcessesAsync,
  startPeriodicReaper,
  evictOldestInstance,
  formatPortsBusyMessage,
  refreshPortAdvertisement,
  noteToolCall,
  setAdvertisedMcpHttpUrl,
  isStaleInstance,
  PortFileData,
} from '../src/core/port-discovery.js';
import { FigmaWebSocketServer } from '../src/core/websocket-server.js';

// Use high port numbers for tests to avoid conflicts with real instances
const TEST_PORT_BASE = 29223;

describe('Port Discovery Module', () => {
  // Clean up test port files after each test
  afterEach(() => {
    for (let i = 0; i < PORT_RANGE_SIZE + 5; i++) {
      const filePath = getPortFilePath(TEST_PORT_BASE + i);
      try { if (existsSync(filePath)) unlinkSync(filePath); } catch { /* ignore */ }
    }
    // Also clean up default port files in case any test uses them
    for (let i = 0; i < PORT_RANGE_SIZE; i++) {
      const filePath = getPortFilePath(DEFAULT_WS_PORT + i);
      try { if (existsSync(filePath)) unlinkSync(filePath); } catch { /* ignore */ }
    }
  });

  describe('getPortRange', () => {
    it('should return a range starting from the default port', () => {
      const range = getPortRange();
      expect(range).toHaveLength(PORT_RANGE_SIZE);
      expect(range[0]).toBe(DEFAULT_WS_PORT);
      expect(range[range.length - 1]).toBe(DEFAULT_WS_PORT + PORT_RANGE_SIZE - 1);
    });

    it('should return a range starting from a custom port', () => {
      const range = getPortRange(TEST_PORT_BASE);
      expect(range).toHaveLength(PORT_RANGE_SIZE);
      expect(range[0]).toBe(TEST_PORT_BASE);
      expect(range[range.length - 1]).toBe(TEST_PORT_BASE + PORT_RANGE_SIZE - 1);
    });

    it('should return exactly PORT_RANGE_SIZE ports', () => {
      const range = getPortRange(5000);
      expect(range).toHaveLength(PORT_RANGE_SIZE);
      expect(range).toEqual(expect.arrayContaining([5000, 5001, 5002]));
    });
  });

  describe('FIGMA_WS_PORT_RANGE', () => {
    /** The size is read once at module load, so load a fresh copy with the variable set. */
    function loadWithRange(value: string | undefined): typeof import('../src/core/port-discovery.js') {
      const saved = process.env.FIGMA_WS_PORT_RANGE;
      if (value === undefined) delete process.env.FIGMA_WS_PORT_RANGE;
      else process.env.FIGMA_WS_PORT_RANGE = value;
      try {
        let mod: typeof import('../src/core/port-discovery.js') | undefined;
        jest.isolateModules(() => {
          mod = require('../src/core/port-discovery.js');
        });
        return mod!;
      } finally {
        if (saved === undefined) delete process.env.FIGMA_WS_PORT_RANGE;
        else process.env.FIGMA_WS_PORT_RANGE = saved;
      }
    }

    it('keeps the 10-port range when the variable is unset', () => {
      const mod = loadWithRange(undefined);
      expect(mod.PORT_RANGE_SIZE).toBe(10);
      expect(mod.getPortRange(9223)).toEqual([
        9223, 9224, 9225, 9226, 9227, 9228, 9229, 9230, 9231, 9232,
      ]);
    });

    it('sizes the range from the variable', () => {
      const mod = loadWithRange('40');
      expect(mod.PORT_RANGE_SIZE).toBe(40);
      const range = mod.getPortRange(9300);
      expect(range).toHaveLength(40);
      expect(range[0]).toBe(9300);
      expect(range[39]).toBe(9339);
    });

    it('lets the range be smaller than 10', () => {
      expect(loadWithRange('3').getPortRange(9300)).toEqual([9300, 9301, 9302]);
    });

    it('accepts surrounding whitespace', () => {
      expect(loadWithRange(' 12 ').PORT_RANGE_SIZE).toBe(12);
    });

    it.each(['', '0', '-3', 'abc', '2.5', '40ports', '101'])(
      'falls back to 10 ports for the invalid value %p',
      (value) => {
        expect(parsePortRangeSize(value)).toBe(DEFAULT_PORT_RANGE_SIZE);
        expect(loadWithRange(value).PORT_RANGE_SIZE).toBe(10);
      },
    );

    it('accepts the largest allowed size', () => {
      expect(parsePortRangeSize(String(MAX_PORT_RANGE_SIZE))).toBe(MAX_PORT_RANGE_SIZE);
    });

    it('writes the range as text for messages', () => {
      expect(formatPortRange(9223, 10)).toBe('9223-9232');
      expect(formatPortRange(9300, 40)).toBe('9300-9339');
      expect(loadWithRange('40').formatPortRange(9300)).toBe('9300-9339');
      expect(formatPortRange()).toBe(`9223-${9223 + PORT_RANGE_SIZE - 1}`);
    });

    it('formats the busy-ports message with the effective range', () => {
      const msg = formatPortsBusyMessage([], 9300, 40);
      expect(msg).toContain('all 40 ports (9300-9339)');
    });
  });

  describe('getPortFilePath', () => {
    it('should return a path in the temp directory', () => {
      const path = getPortFilePath(9223);
      expect(path).toContain(tmpdir());
      expect(path).toContain('figma-console-mcp-9223.json');
    });

    it('should include the port number in the filename', () => {
      const path = getPortFilePath(TEST_PORT_BASE);
      expect(path).toContain(`figma-console-mcp-${TEST_PORT_BASE}.json`);
    });
  });

  describe('advertisePort / readPortFile', () => {
    it('should write and read a port file with correct data', () => {
      advertisePort(TEST_PORT_BASE, 'localhost');

      const data = readPortFile(TEST_PORT_BASE);
      expect(data).not.toBeNull();
      expect(data!.port).toBe(TEST_PORT_BASE);
      expect(data!.pid).toBe(process.pid);
      expect(data!.host).toBe('localhost');
      expect(data!.startedAt).toBeTruthy();
    });

    it('should include lastSeen field in port file', () => {
      advertisePort(TEST_PORT_BASE, 'localhost');

      const data = readPortFile(TEST_PORT_BASE);
      expect(data).not.toBeNull();
      expect(data!.lastSeen).toBeTruthy();
      // lastSeen should be close to startedAt on initial write
      const started = new Date(data!.startedAt).getTime();
      const lastSeen = new Date(data!.lastSeen!).getTime();
      expect(Math.abs(lastSeen - started)).toBeLessThan(1000);
    });

    it('should return null for non-existent port file', () => {
      const data = readPortFile(TEST_PORT_BASE + 99);
      expect(data).toBeNull();
    });

    it('should use localhost as default host', () => {
      advertisePort(TEST_PORT_BASE);

      const data = readPortFile(TEST_PORT_BASE);
      expect(data!.host).toBe('localhost');
    });

    it('should detect stale port files (dead PID)', () => {
      // Write a port file with a PID that definitely doesn't exist
      const filePath = getPortFilePath(TEST_PORT_BASE);
      writeFileSync(filePath, JSON.stringify({
        port: TEST_PORT_BASE,
        pid: 999999999, // Almost certainly not running
        host: 'localhost',
        startedAt: new Date().toISOString(),
      }));

      const data = readPortFile(TEST_PORT_BASE);
      expect(data).toBeNull();

      // File should have been cleaned up
      expect(existsSync(filePath)).toBe(false);
    });

    it('should handle corrupt port files gracefully', () => {
      const filePath = getPortFilePath(TEST_PORT_BASE);
      writeFileSync(filePath, 'not valid json!!!');

      const data = readPortFile(TEST_PORT_BASE);
      expect(data).toBeNull();
    });
  });

  describe('unadvertisePort', () => {
    it('should remove the port file', () => {
      advertisePort(TEST_PORT_BASE);
      expect(existsSync(getPortFilePath(TEST_PORT_BASE))).toBe(true);

      unadvertisePort(TEST_PORT_BASE);
      expect(existsSync(getPortFilePath(TEST_PORT_BASE))).toBe(false);
    });

    it('should not throw when file does not exist', () => {
      expect(() => unadvertisePort(TEST_PORT_BASE + 99)).not.toThrow();
    });
  });

  describe('discoverActiveInstances', () => {
    it('should find advertised ports with live PIDs', () => {
      advertisePort(TEST_PORT_BASE, 'localhost');
      advertisePort(TEST_PORT_BASE + 1, 'localhost');

      const instances = discoverActiveInstances(TEST_PORT_BASE);
      expect(instances).toHaveLength(2);
      expect(instances[0].port).toBe(TEST_PORT_BASE);
      expect(instances[1].port).toBe(TEST_PORT_BASE + 1);
    });

    it('should skip stale port files', () => {
      // Write one live and one stale
      advertisePort(TEST_PORT_BASE, 'localhost');

      const staleFilePath = getPortFilePath(TEST_PORT_BASE + 1);
      writeFileSync(staleFilePath, JSON.stringify({
        port: TEST_PORT_BASE + 1,
        pid: 999999999,
        host: 'localhost',
        startedAt: new Date().toISOString(),
      }));

      const instances = discoverActiveInstances(TEST_PORT_BASE);
      expect(instances).toHaveLength(1);
      expect(instances[0].port).toBe(TEST_PORT_BASE);
    });

    it('should return empty array when no instances are running', () => {
      const instances = discoverActiveInstances(TEST_PORT_BASE);
      expect(instances).toHaveLength(0);
    });
  });

  describe('cleanupStalePortFiles', () => {
    it('should clean up files with dead PIDs', () => {
      const filePath = getPortFilePath(TEST_PORT_BASE);
      writeFileSync(filePath, JSON.stringify({
        port: TEST_PORT_BASE,
        pid: 999999999,
        host: 'localhost',
        startedAt: new Date().toISOString(),
      }));

      const cleaned = cleanupStalePortFiles();
      expect(cleaned).toBeGreaterThanOrEqual(1);
      expect(existsSync(filePath)).toBe(false);
    });

    it('should not remove files with live PIDs and fresh heartbeat', () => {
      advertisePort(TEST_PORT_BASE, 'localhost');

      const cleaned = cleanupStalePortFiles();
      // Our own port file should survive
      expect(existsSync(getPortFilePath(TEST_PORT_BASE))).toBe(true);
    });

    // Previously asserted that an unparseable file is deleted. That is the
    // behaviour that stranded healthy servers: a reader hitting a file
    // mid-rewrite sees partial JSON, indistinguishable from real corruption,
    // and deleting it leaves a live port-holder with no port file — exactly
    // what the orphan reaper terminates. Unreadable files are now left alone.
    it('should NOT delete an unparseable file (may be a mid-write read)', () => {
      const filePath = getPortFilePath(TEST_PORT_BASE);
      writeFileSync(filePath, 'corrupt data');

      cleanupStalePortFiles();
      expect(existsSync(filePath)).toBe(true);
    });

    it('should not terminate our own process even if stale', () => {
      // Write a port file for our own PID with old lastSeen
      const filePath = getPortFilePath(TEST_PORT_BASE);
      writeFileSync(filePath, JSON.stringify({
        port: TEST_PORT_BASE,
        pid: process.pid,
        host: 'localhost',
        startedAt: new Date(Date.now() - 10 * 60 * 60 * 1000).toISOString(),
        lastSeen: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
      }));

      // Should not clean up our own PID
      const cleaned = cleanupStalePortFiles();
      // The file should still exist — we never terminate ourselves
      expect(existsSync(filePath)).toBe(true);
    });
  });

  describe('cleanupStalePortFilesAsync', () => {
    it('should clean up files with dead PIDs', async () => {
      const filePath = getPortFilePath(TEST_PORT_BASE);
      writeFileSync(filePath, JSON.stringify({
        port: TEST_PORT_BASE,
        pid: 999999999,
        host: 'localhost',
        startedAt: new Date().toISOString(),
      }));

      const cleaned = await cleanupStalePortFilesAsync();
      expect(cleaned).toBeGreaterThanOrEqual(1);
      expect(existsSync(filePath)).toBe(false);
    });

    it('should not remove files with live PIDs and fresh heartbeat', async () => {
      advertisePort(TEST_PORT_BASE, 'localhost');

      await cleanupStalePortFilesAsync();
      expect(existsSync(getPortFilePath(TEST_PORT_BASE))).toBe(true);
    });

    it('should NOT delete an unparseable file (may be a mid-write read)', async () => {
      const filePath = getPortFilePath(TEST_PORT_BASE);
      writeFileSync(filePath, 'corrupt data');

      await cleanupStalePortFilesAsync();
      expect(existsSync(filePath)).toBe(true);
    });

    it('should not terminate our own process even if stale', async () => {
      const filePath = getPortFilePath(TEST_PORT_BASE);
      writeFileSync(filePath, JSON.stringify({
        port: TEST_PORT_BASE,
        pid: process.pid,
        host: 'localhost',
        startedAt: new Date(Date.now() - 10 * 60 * 60 * 1000).toISOString(),
        lastSeen: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
      }));

      await cleanupStalePortFilesAsync();
      // The file should still exist — we never terminate ourselves
      expect(existsSync(filePath)).toBe(true);
    });
  });

  describe('isStaleInstance', () => {
    it('should detect stale instance with expired heartbeat', () => {
      const data: PortFileData = {
        port: TEST_PORT_BASE,
        pid: process.pid,
        host: 'localhost',
        startedAt: new Date().toISOString(),
        lastSeen: new Date(Date.now() - HEARTBEAT_STALE_MS - 1000).toISOString(),
      };
      expect(isStaleInstance(data)).toBe(true);
    });

    it('should not flag instance with fresh heartbeat', () => {
      const data: PortFileData = {
        port: TEST_PORT_BASE,
        pid: process.pid,
        host: 'localhost',
        startedAt: new Date().toISOString(),
        lastSeen: new Date().toISOString(),
      };
      expect(isStaleInstance(data)).toBe(false);
    });

    it('should detect stale pre-v1.12 instance (no lastSeen) by age', () => {
      const data: PortFileData = {
        port: TEST_PORT_BASE,
        pid: process.pid,
        host: 'localhost',
        startedAt: new Date(Date.now() - MAX_PORT_FILE_AGE_MS - 1000).toISOString(),
      };
      expect(isStaleInstance(data)).toBe(true);
    });

    it('should not flag recent pre-v1.12 instance (no lastSeen)', () => {
      const data: PortFileData = {
        port: TEST_PORT_BASE,
        pid: process.pid,
        host: 'localhost',
        startedAt: new Date().toISOString(),
      };
      expect(isStaleInstance(data)).toBe(false);
    });

    it('should handle heartbeat just within threshold', () => {
      const data: PortFileData = {
        port: TEST_PORT_BASE,
        pid: process.pid,
        host: 'localhost',
        startedAt: new Date(Date.now() - 10 * 60 * 60 * 1000).toISOString(), // 10 hours old
        lastSeen: new Date(Date.now() - HEARTBEAT_STALE_MS + 30000).toISOString(), // 30s within threshold
      };
      expect(isStaleInstance(data)).toBe(false);
    });
  });

  describe('refreshPortAdvertisement', () => {
    it('should update lastSeen in the port file', () => {
      advertisePort(TEST_PORT_BASE, 'localhost');
      const before = readPortFile(TEST_PORT_BASE);
      const beforeLastSeen = before!.lastSeen;

      // Small delay to ensure timestamp differs
      const now = new Date(Date.now() + 1000);
      jest.spyOn(global, 'Date').mockImplementationOnce(() => now as any);

      refreshPortAdvertisement(TEST_PORT_BASE);

      jest.restoreAllMocks();

      const after = readPortFile(TEST_PORT_BASE);
      expect(after).not.toBeNull();
      expect(after!.lastSeen).toBeTruthy();
      // The port and PID should not change
      expect(after!.port).toBe(TEST_PORT_BASE);
      expect(after!.pid).toBe(process.pid);
      expect(after!.startedAt).toBe(before!.startedAt);
    });

    it('should not refresh port file owned by another PID', () => {
      // Write a port file owned by a different PID
      const filePath = getPortFilePath(TEST_PORT_BASE);
      const originalLastSeen = new Date(Date.now() - 60000).toISOString();
      writeFileSync(filePath, JSON.stringify({
        port: TEST_PORT_BASE,
        pid: process.pid + 1000, // Different PID
        host: 'localhost',
        startedAt: new Date().toISOString(),
        lastSeen: originalLastSeen,
      }));

      refreshPortAdvertisement(TEST_PORT_BASE);

      // lastSeen should not have changed
      const raw = readFileSync(filePath, 'utf-8');
      const data = JSON.parse(raw);
      expect(data.lastSeen).toBe(originalLastSeen);
    });

    it('should handle missing port file gracefully', () => {
      // Should not throw
      expect(() => refreshPortAdvertisement(TEST_PORT_BASE + 99)).not.toThrow();
    });
  });

  describe('Constants', () => {
    it('should have sensible heartbeat timing', () => {
      // Heartbeat interval should be well under the stale threshold
      expect(HEARTBEAT_INTERVAL_MS).toBeLessThan(HEARTBEAT_STALE_MS);
      // At least 5 missed heartbeats before declaring stale
      expect(HEARTBEAT_STALE_MS / HEARTBEAT_INTERVAL_MS).toBeGreaterThanOrEqual(5);
    });

    it('should have age ceiling well above heartbeat threshold', () => {
      expect(MAX_PORT_FILE_AGE_MS).toBeGreaterThan(HEARTBEAT_STALE_MS);
    });

    it('should export expected constant values', () => {
      expect(HEARTBEAT_INTERVAL_MS).toBe(30_000);
      expect(HEARTBEAT_STALE_MS).toBe(5 * 60 * 1000);
      expect(MAX_PORT_FILE_AGE_MS).toBe(4 * 60 * 60 * 1000);
    });

    it('should export reaper/termination constants with safe values', () => {
      expect(TERMINATE_GRACE_MS).toBeGreaterThan(0);
      // Orphan age guard must comfortably exceed the bind→advertise window.
      expect(ORPHAN_MIN_AGE_MS).toBeGreaterThanOrEqual(30_000);
      // Periodic reaper should run on a much longer cadence than the heartbeat.
      expect(REAP_INTERVAL_MS).toBeGreaterThan(HEARTBEAT_INTERVAL_MS);
    });
  });

  describe('evictOldestInstance', () => {
    it('should return false when no port files exist', () => {
      const result = evictOldestInstance(TEST_PORT_BASE);
      expect(result).toBe(false);
    });

    it('should return false when only our own PID is in port files', () => {
      // Write a port file for our own PID
      const filePath = getPortFilePath(TEST_PORT_BASE);
      writeFileSync(filePath, JSON.stringify({
        port: TEST_PORT_BASE,
        pid: process.pid,
        host: 'localhost',
        startedAt: new Date(Date.now() - 60 * 60 * 1000).toISOString(), // 1 hour old
        lastSeen: new Date().toISOString(),
      }));

      const result = evictOldestInstance(TEST_PORT_BASE);
      expect(result).toBe(false);
    });

    it('should return false when only dead PIDs exist in port files', () => {
      const filePath = getPortFilePath(TEST_PORT_BASE);
      writeFileSync(filePath, JSON.stringify({
        port: TEST_PORT_BASE,
        pid: 999999999, // Dead PID
        host: 'localhost',
        startedAt: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
        lastSeen: new Date().toISOString(),
      }));

      const result = evictOldestInstance(TEST_PORT_BASE);
      // Should return false (dead PID cleaned up, but no live process to evict)
      expect(result).toBe(false);
      // Port file should have been cleaned up
      expect(existsSync(filePath)).toBe(false);
    });

    it('should not evict instances younger than EVICTION_MIN_AGE_MS', () => {
      // Write a port file for a different PID that's very recent
      const filePath = getPortFilePath(TEST_PORT_BASE);
      writeFileSync(filePath, JSON.stringify({
        port: TEST_PORT_BASE,
        pid: process.pid + 1, // Different PID — but process.pid+1 likely doesn't exist
        host: 'localhost',
        startedAt: new Date().toISOString(), // Just started
        lastSeen: new Date().toISOString(),
      }));

      // Since pid+1 likely isn't alive, it will be cleaned up as dead
      // This test validates the age guard works for alive processes
      const result = evictOldestInstance(TEST_PORT_BASE);
      expect(result).toBe(false);
    });

    describe('least recently used (#69)', () => {
      const children: ReturnType<typeof spawn>[] = [];
      const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
      const MIN = 60 * 1000;

      /** A live process standing in for another MCP server, with its port file. */
      function fakeServer(offset: number, startedAgo: number, lastToolCallAgo?: number) {
        const child = spawn('sleep', ['30'], { stdio: 'ignore' });
        children.push(child);
        const data: PortFileData = {
          port: TEST_PORT_BASE + offset,
          pid: child.pid!,
          host: 'localhost',
          startedAt: ago(startedAgo),
          lastSeen: new Date().toISOString(),
          ...(lastToolCallAgo !== undefined ? { lastToolCall: ago(lastToolCallAgo) } : {}),
        };
        writeFileSync(getPortFilePath(data.port), JSON.stringify(data));
        return data.port;
      }

      afterEach(() => {
        for (const c of children.splice(0)) {
          try { c.kill('SIGKILL'); } catch { /* already gone */ }
        }
      });

      it('writes a tool call to our own port file right away', () => {
        const port = TEST_PORT_BASE + 4;
        advertisePort(port);
        try {
          expect(readPortFile(port)?.lastToolCall).toBeUndefined();
          noteToolCall();
          const written = readPortFile(port)?.lastToolCall;
          expect(written).toBeDefined();
          expect(Date.now() - new Date(written!).getTime()).toBeLessThan(5000);
        } finally {
          unadvertisePort(port);
        }
      });

      it('advertises the HTTP MCP endpoint, and drops it when cleared', () => {
        const port = TEST_PORT_BASE + 5;
        advertisePort(port);
        try {
          setAdvertisedMcpHttpUrl('http://127.0.0.1:3845/mcp');
          expect(readPortFile(port)?.mcpHttpUrl).toBe('http://127.0.0.1:3845/mcp');
          setAdvertisedMcpHttpUrl(undefined);
          expect(readPortFile(port)?.mcpHttpUrl).toBeUndefined();
        } finally {
          setAdvertisedMcpHttpUrl(undefined);
          unadvertisePort(port);
        }
      });

      it('evicts a server that never handled a tool call before an older one in use', () => {
        const inUse = fakeServer(0, 120 * MIN, 3 * MIN);
        const idle = fakeServer(1, 30 * MIN);

        expect(evictOldestInstance(TEST_PORT_BASE)).toBe(true);
        expect(existsSync(getPortFilePath(idle))).toBe(false);
        expect(existsSync(getPortFilePath(inUse))).toBe(true);
      });

      it('evicts the server whose last tool call is oldest', () => {
        const recent = fakeServer(0, 120 * MIN, 5 * MIN);
        const stale = fakeServer(1, 60 * MIN, 50 * MIN);

        expect(evictOldestInstance(TEST_PORT_BASE)).toBe(true);
        expect(existsSync(getPortFilePath(stale))).toBe(false);
        expect(existsSync(getPortFilePath(recent))).toBe(true);
      });

      it('never evicts a server that handled a tool call in the last two minutes', () => {
        const a = fakeServer(0, 120 * MIN, 30 * 1000);
        const b = fakeServer(1, 60 * MIN, 10 * 1000);

        expect(evictOldestInstance(TEST_PORT_BASE)).toBe(false);
        expect(existsSync(getPortFilePath(a))).toBe(true);
        expect(existsSync(getPortFilePath(b))).toBe(true);
      });
    });

    it('should have sensible eviction minimum age', () => {
      // Eviction min age should be at least 1 minute
      expect(EVICTION_MIN_AGE_MS).toBeGreaterThanOrEqual(60 * 1000);
      // But less than the heartbeat stale threshold
      expect(EVICTION_MIN_AGE_MS).toBeLessThanOrEqual(HEARTBEAT_STALE_MS);
    });
  });
});

describe('FigmaWebSocketServer address()', () => {
  let server: FigmaWebSocketServer;

  afterEach(async () => {
    if (server) {
      await server.stop();
    }
  });

  it('should return null before server starts', () => {
    server = new FigmaWebSocketServer({ port: TEST_PORT_BASE + 5 });
    expect(server.address()).toBeNull();
  });

  it('should return correct port after server starts', async () => {
    server = new FigmaWebSocketServer({ port: TEST_PORT_BASE + 5, host: 'localhost' });
    await server.start();

    const addr = server.address();
    expect(addr).not.toBeNull();
    expect(addr!.port).toBe(TEST_PORT_BASE + 5);
  });

  it('should return OS-assigned port when using port 0', async () => {
    server = new FigmaWebSocketServer({ port: 0, host: 'localhost' });
    await server.start();

    const addr = server.address();
    expect(addr).not.toBeNull();
    expect(addr!.port).toBeGreaterThan(0);
    expect(addr!.port).not.toBe(0);
  });
});

describe('Port Range Fallback Integration', () => {
  const servers: FigmaWebSocketServer[] = [];

  afterEach(async () => {
    // Stop all servers in reverse order
    for (const s of servers.reverse()) {
      try { await s.stop(); } catch { /* ignore */ }
    }
    servers.length = 0;

    // Clean up port files
    for (let i = 0; i < PORT_RANGE_SIZE; i++) {
      try { unadvertisePort(TEST_PORT_BASE + i); } catch { /* ignore */ }
    }
  });

  it('should bind to preferred port when available', async () => {
    const server = new FigmaWebSocketServer({ port: TEST_PORT_BASE + 6, host: 'localhost' });
    await server.start();
    servers.push(server);

    const addr = server.address();
    expect(addr!.port).toBe(TEST_PORT_BASE + 6);
  });

  it('should fail with EADDRINUSE when port is taken', async () => {
    // First server takes the port
    const server1 = new FigmaWebSocketServer({ port: TEST_PORT_BASE + 7, host: 'localhost' });
    await server1.start();
    servers.push(server1);

    // Second server should fail
    const server2 = new FigmaWebSocketServer({ port: TEST_PORT_BASE + 7, host: 'localhost' });
    await expect(server2.start()).rejects.toThrow();
  });

  it('should allow multiple servers on different ports in the range', async () => {
    const ports = [TEST_PORT_BASE + 8, TEST_PORT_BASE + 9, TEST_PORT_BASE + 10];

    for (const port of ports) {
      const server = new FigmaWebSocketServer({ port, host: 'localhost' });
      await server.start();
      servers.push(server);

      const addr = server.address();
      expect(addr!.port).toBe(port);
    }

    expect(servers).toHaveLength(3);
  });

  it('should simulate the port range fallback pattern', async () => {
    // Simulate what local.ts does: try ports in range until one works
    const preferredPort = TEST_PORT_BASE + 11;

    // Block the first two ports
    const blocker1 = new FigmaWebSocketServer({ port: preferredPort, host: 'localhost' });
    await blocker1.start();
    servers.push(blocker1);

    const blocker2 = new FigmaWebSocketServer({ port: preferredPort + 1, host: 'localhost' });
    await blocker2.start();
    servers.push(blocker2);

    // Now try the range — should land on preferredPort + 2
    const portsToTry = [preferredPort, preferredPort + 1, preferredPort + 2, preferredPort + 3];
    let boundPort: number | null = null;

    for (const port of portsToTry) {
      try {
        const server = new FigmaWebSocketServer({ port, host: 'localhost' });
        await server.start();
        servers.push(server);
        boundPort = server.address()!.port;
        break;
      } catch (err: any) {
        if (err.code === 'EADDRINUSE') continue;
        throw err;
      }
    }

    expect(boundPort).toBe(preferredPort + 2);
  });
});

describe('startPeriodicReaper', () => {
  it('returns an idempotent stop function', () => {
    const stop = startPeriodicReaper(TEST_PORT_BASE);
    expect(typeof stop).toBe('function');
    expect(() => { stop(); stop(); }).not.toThrow();
  });

  it('starts and stops without leaving a live handle', (done) => {
    // The interval is unref'd internally; this just confirms the lifecycle is clean.
    const stop = startPeriodicReaper(TEST_PORT_BASE);
    setImmediate(() => { stop(); done(); });
  });
});

describe('cleanupOrphanedProcesses — SIGKILL escalation (integration)', () => {
  const runIf = process.platform === 'win32' ? it.skip : it;

  const isAlive = (pid: number): boolean => {
    try { process.kill(pid, 0); return true; } catch { return false; }
  };
  const portListening = (port: number): Promise<boolean> => new Promise((resolve) => {
    const sock = require('net').connect({ port, host: '127.0.0.1' });
    sock.once('connect', () => { sock.destroy(); resolve(true); });
    sock.once('error', () => { resolve(false); });
  });
  const waitFor = async (pred: () => boolean | Promise<boolean>, timeoutMs: number): Promise<boolean> => {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      if (await pred()) return true;
      await new Promise((r) => setTimeout(r, 100));
    }
    return false;
  };

  // Spawn an orphan-shaped helper: binds a port in the range, has no port file,
  // and (optionally) ignores SIGTERM — the exact zombie shape seen in production.
  // Filename contains 'local.js' so the cleanup kill-predicate recognises it.
  const spawnOrphan = async (port: number, ignoreSigterm: boolean) => {
    const dir = mkdtempSync(join(tmpdir(), 'fcm-orphan-'));
    const file = join(dir, 'local.js');
    // Pin CommonJS: a stray package.json with "type": "module" anywhere above
    // the temp dir would otherwise make this require()-based script crash.
    writeFileSync(join(dir, 'package.json'), '{"type":"commonjs"}');
    writeFileSync(
      file,
      `const net = require('net');\n` +
      (ignoreSigterm ? `process.on('SIGTERM', () => {}); // ignore SIGTERM — the bug\n` : '') +
      `net.createServer().listen(${port}, '127.0.0.1');\n` +
      `setInterval(() => {}, 1000);\n`,
    );
    const child = spawn(process.execPath, [file], { stdio: 'ignore' });
    const exit: { code: number | null; signal: string | null } = { code: null, signal: null };
    child.on('exit', (code, signal) => { exit.code = code; exit.signal = signal; });
    const ok = await waitFor(() => portListening(port), 5000);
    return { child, dir, exit, listening: ok };
  };

  runIf('SIGKILL-escalates and reaps an orphan that ignores SIGTERM', async () => {
    const port = TEST_PORT_BASE + 7; // within getPortRange(TEST_PORT_BASE)
    const { child, dir, exit, listening } = await spawnOrphan(port, true);
    try {
      expect(listening).toBe(true);
      expect(existsSync(getPortFilePath(port))).toBe(false); // it's an orphan
      // Sanity: it really does survive a plain SIGTERM.
      process.kill(child.pid!, 'SIGTERM');
      await new Promise((r) => setTimeout(r, 300));
      expect(isAlive(child.pid!)).toBe(true);

      // Reap (age guard off — the child is brand new in this test).
      cleanupOrphanedProcesses(TEST_PORT_BASE, { minAgeMs: 0 });

      // Escalation must have force-killed it: exit signal is SIGKILL.
      // (We assert the kill outcome, not the returned count: a test-spawned child
      // becomes an unreaped zombie momentarily, unlike a real reparented orphan.)
      expect(await waitFor(() => exit.signal !== null, 3000)).toBe(true);
      expect(exit.signal).toBe('SIGKILL');
    } finally {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }, 20000);

  runIf('spares a brand-new orphan when the age guard is active', async () => {
    const port = TEST_PORT_BASE + 8;
    const { child, dir, listening } = await spawnOrphan(port, false);
    try {
      expect(listening).toBe(true);
      // Default guard (ORPHAN_MIN_AGE_MS) protects a process this young — it
      // could be a sibling mid-startup that hasn't advertised its port yet.
      cleanupOrphanedProcesses(TEST_PORT_BASE);
      await new Promise((r) => setTimeout(r, 300));
      expect(isAlive(child.pid!)).toBe(true);
    } finally {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }, 20000);

  runIf('async variant SIGKILL-escalates and reaps an orphan that ignores SIGTERM', async () => {
    const port = TEST_PORT_BASE + 9; // within getPortRange(TEST_PORT_BASE)
    const { child, dir, exit, listening } = await spawnOrphan(port, true);
    try {
      expect(listening).toBe(true);
      expect(existsSync(getPortFilePath(port))).toBe(false); // it's an orphan

      await cleanupOrphanedProcessesAsync(TEST_PORT_BASE, { minAgeMs: 0 });

      expect(await waitFor(() => exit.signal !== null, 3000)).toBe(true);
      expect(exit.signal).toBe('SIGKILL');
    } finally {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }, 20000);

  runIf('async variant spares a brand-new orphan when the age guard is active', async () => {
    const port = TEST_PORT_BASE + 6;
    const { child, dir, listening } = await spawnOrphan(port, false);
    try {
      expect(listening).toBe(true);
      await cleanupOrphanedProcessesAsync(TEST_PORT_BASE);
      await new Promise((r) => setTimeout(r, 300));
      expect(isAlive(child.pid!)).toBe(true);
    } finally {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }, 20000);
});

describe('cleanupStalePortFilesAsync — kill-safety gates (integration)', () => {
  const runIf = process.platform === 'win32' ? it.skip : it;

  const isAlive = (pid: number): boolean => {
    try { process.kill(pid, 0); return true; } catch { return false; }
  };
  const waitFor = async (pred: () => boolean, timeoutMs: number): Promise<boolean> => {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      if (pred()) return true;
      await new Promise((r) => setTimeout(r, 100));
    }
    return false;
  };

  // A live sibling-shaped child: real PID, but not this test process.
  const spawnKeepalive = () => spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });

  // lastSeen old enough to pass BOTH gates (stale + kill-eligibility margin)
  const killEligibleLastSeen = () =>
    new Date(Date.now() - HEARTBEAT_STALE_MS - KILL_ELIGIBLE_EXTRA_STALE_MS - 60_000).toISOString();

  const writeStaleFile = (port: number, pid: number, lastSeen: string) => {
    writeFileSync(getPortFilePath(port), JSON.stringify({
      port,
      pid,
      host: 'localhost',
      startedAt: new Date(Date.now() - 10 * 60 * 60 * 1000).toISOString(),
      lastSeen,
    }));
  };

  runIf('does NOT kill a kill-eligible instance whose health probe responds', async () => {
    const port = TEST_PORT_BASE + 2;
    const child = spawnKeepalive();
    const http = require('http');
    const server = http.createServer((_req: any, res: any) => { res.end('ok'); });
    await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
    try {
      writeStaleFile(port, child.pid!, killEligibleLastSeen());

      await cleanupStalePortFilesAsync();

      // Probe succeeded → instance treated as alive: no kill, file retained
      expect(isAlive(child.pid!)).toBe(true);
      expect(existsSync(getPortFilePath(port))).toBe(true);
    } finally {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      await new Promise<void>((resolve) => server.close(() => resolve()));
      try { unlinkSync(getPortFilePath(port)); } catch { /* ignore */ }
    }
  }, 20000);

  runIf('does NOT kill a stale instance still within the kill-eligibility margin', async () => {
    const port = TEST_PORT_BASE + 3;
    const child = spawnKeepalive();
    try {
      // Stale (past HEARTBEAT_STALE_MS) but NOT yet past the 2-heartbeat
      // grace — the post-laptop-sleep protection window.
      writeStaleFile(port, child.pid!, new Date(Date.now() - HEARTBEAT_STALE_MS - 10_000).toISOString());

      await cleanupStalePortFilesAsync();

      expect(isAlive(child.pid!)).toBe(true);
      expect(existsSync(getPortFilePath(port))).toBe(true);
    } finally {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      try { unlinkSync(getPortFilePath(port)); } catch { /* ignore */ }
    }
  }, 20000);

  runIf('kills a kill-eligible zombie whose health probe fails', async () => {
    const port = TEST_PORT_BASE + 4;
    const child = spawnKeepalive();
    try {
      // Nothing listens on the port → curl probe fails → confirmed zombie
      writeStaleFile(port, child.pid!, killEligibleLastSeen());

      const cleaned = await cleanupStalePortFilesAsync();

      expect(cleaned).toBeGreaterThanOrEqual(1);
      expect(existsSync(getPortFilePath(port))).toBe(false);
      expect(await waitFor(() => !isAlive(child.pid!), 3000)).toBe(true);
    } finally {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      try { unlinkSync(getPortFilePath(port)); } catch { /* ignore */ }
    }
  }, 20000);
});

// ============================================================================
// Reaper self-harm regression suite
//
// The reaper was terminating healthy MCP servers, producing "Server
// disconnected" across every MCP client. Three independent defects combined:
//
//   1. healthProbeArgs() probed http://127.0.0.1:{port}, but the WebSocket
//      server binds `localhost`, which Node resolves to the IPv6 loopback on
//      dual-stack macOS ([::1]). Nothing listens on IPv4, so the probe
//      returned connection-refused for HEALTHY servers — which the callers
//      map to `false` = "confirmed dead". Every kill-safety gate built on the
//      probe was inverted into a rubber stamp.
//   2. Port files were written with a non-atomic truncate-then-write, and a
//      reader landing in that window got a parse error that the cleanup paths
//      treated as "corrupt, delete it".
//   3. The orphan path killed port-holders with no port file without probing
//      them at all.
//
// Diagnosed 2026-07-29 from a live instance: PID alive, LISTENING on its port,
// no advertisement file, and `curl 127.0.0.1` failing while `curl localhost`
// succeeded on the very server handling the session.
// ============================================================================

describe('Reaper self-harm regressions', () => {
  describe('health probe addressing', () => {
    it('probes localhost, not a hardcoded IPv4 literal', () => {
      // Reads the source rather than the behaviour: the failure mode is that
      // the probe silently cannot reach an IPv6-bound server, which a unit
      // test on a machine that happens to bind IPv4 would not catch.
      const src = readFileSync(
        join(__dirname, '..', 'src', 'core', 'port-discovery.ts'),
        'utf-8',
      );
      const probeFn = src.slice(
        src.indexOf('function healthProbeArgs'),
        src.indexOf('function probeServerHealth'),
      );
      expect(probeFn).toContain('http://localhost:');
      expect(probeFn).not.toContain('http://127.0.0.1:');
    });
  });

  describe('atomic port file writes', () => {
    it('never leaves a partially-written file visible to readers', () => {
      const port = TEST_PORT_BASE + 21;
      const filePath = getPortFilePath(port);
      try {
        // Rewrite repeatedly while reading — with truncate-then-write this
        // interleaving is what produced parse failures in siblings.
        for (let i = 0; i < 60; i++) {
          advertisePort(port, 'localhost');
          const raw = readFileSync(filePath, 'utf-8');
          expect(() => JSON.parse(raw)).not.toThrow();
          expect(JSON.parse(raw).pid).toBe(process.pid);
        }
      } finally {
        try { unlinkSync(filePath); } catch { /* ignore */ }
      }
    });

    it('leaves no .tmp files behind', () => {
      const port = TEST_PORT_BASE + 22;
      const filePath = getPortFilePath(port);
      try {
        advertisePort(port, 'localhost');
        expect(existsSync(`${filePath}.${process.pid}.tmp`)).toBe(false);
      } finally {
        try { unlinkSync(filePath); } catch { /* ignore */ }
      }
    });
  });

  describe('self-healing heartbeat', () => {
    it('re-advertises when our own port file is deleted underneath us', () => {
      const port = TEST_PORT_BASE + 23;
      const filePath = getPortFilePath(port);
      try {
        advertisePort(port, 'localhost');
        unlinkSync(filePath); // simulate a sibling wrongly deleting it
        expect(existsSync(filePath)).toBe(false);

        refreshPortAdvertisement(port);

        // Without this, the process stays unadvertised forever and the orphan
        // reaper eventually terminates it.
        expect(existsSync(filePath)).toBe(true);
        expect(readPortFile(port)?.pid).toBe(process.pid);
      } finally {
        try { unlinkSync(filePath); } catch { /* ignore */ }
      }
    });

    it('does not resurrect a file for a port this process never advertised', () => {
      const port = TEST_PORT_BASE + 24;
      const filePath = getPortFilePath(port);
      try {
        expect(existsSync(filePath)).toBe(false);
        refreshPortAdvertisement(port);
        expect(existsSync(filePath)).toBe(false);
      } finally {
        try { unlinkSync(filePath); } catch { /* ignore */ }
      }
    });

    it('stops re-advertising after unadvertisePort (clean shutdown)', () => {
      const port = TEST_PORT_BASE + 25;
      const filePath = getPortFilePath(port);
      try {
        advertisePort(port, 'localhost');
        unadvertisePort(port);
        expect(existsSync(filePath)).toBe(false);

        // A heartbeat racing shutdown must not bring the file back.
        refreshPortAdvertisement(port);
        expect(existsSync(filePath)).toBe(false);
      } finally {
        try { unlinkSync(filePath); } catch { /* ignore */ }
      }
    });
  });

  describe('orphan path health probe', () => {
    it('probes before terminating a port-holder with no port file', () => {
      const src = readFileSync(
        join(__dirname, '..', 'src', 'core', 'port-discovery.ts'),
        'utf-8',
      );
      for (const marker of ['cleanupOrphanedProcesses', 'cleanupOrphanedProcessesAsync']) {
        const start = src.indexOf(`export ${marker.includes('Async') ? 'async ' : ''}function ${marker}(`);
        expect(start).toBeGreaterThan(-1);
        const body = src.slice(start, start + 4000);
        // The kill must be gated on a definitive probe failure.
        expect(body).toContain('probeServerHealth');
        expect(body).toContain("health !== false");
      }
    });
  });
});

describe('formatPortsBusyMessage (issue #155)', () => {
  const inst = (port: number, pid: number, extra: Partial<PortFileData> = {}): PortFileData => ({
    port,
    pid,
    host: 'localhost',
    startedAt: '2026-11-27T10:00:00.000Z',
    ...extra,
  });

  it('names the range and lists each holder sorted by port with pid and start time', () => {
    const msg = formatPortsBusyMessage(
      [inst(9225, 222, { lastToolCall: '2026-11-27T10:05:00.000Z' }), inst(9223, 111)],
      9223,
      10,
    );
    expect(msg).toContain('all 10 ports (9223-9232)');
    expect(msg).toContain('port 9223: pid 111, started 2026-11-27T10:00:00.000Z, no tool calls yet');
    expect(msg).toContain('port 9225: pid 222, started 2026-11-27T10:00:00.000Z, last tool call 2026-11-27T10:05:00.000Z');
    expect(msg.indexOf('port 9223')).toBeLessThan(msg.indexOf('port 9225'));
    expect(msg).toContain('restart this MCP server');
    expect(msg).toContain(`idle for more than ${EVICTION_MIN_AGE_MS / 60000} minutes`);
    // Must not fall back to the misleading "open the plugin" advice
    expect(msg).not.toContain('Open the Desktop Bridge plugin');
  });

  it('says other programs may hold the ports when no instance is advertised', () => {
    const msg = formatPortsBusyMessage([], 9300, 10);
    expect(msg).toContain('(9300-9309)');
    expect(msg).toContain('other programs may be holding them');
  });
});
