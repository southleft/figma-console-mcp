/**
 * Which server process answered.
 *
 * Up to ten servers run on one machine, one per MCP client window, and they
 * can be different builds: a released package beside a development checkout.
 * No tool answer said which process or build it came from. figma_get_status
 * named the other servers' pids and never its own.
 */

import { realpathSync, statSync } from "fs";

export interface ServerIdentity {
	/** Package version. */
	version: string;
	pid: number;
	/** When this process started. */
	startedAt: string;
	/** The script this process runs, symlinks resolved: dist/local.js of some install or checkout. */
	entry: string | null;
	/** When that file was written: the build time of a checkout, the install time of a package. */
	builtAt: string | null;
	/** Where the plugin bridge listens, e.g. "127.0.0.1:9224, [::1]:9224". Null while no port is bound. */
	address: string | null;
}

interface ListenAddress {
	address: string;
	port: number;
}

/** The entry file and when it was written. */
export function describeEntry(
	path: string | undefined,
): Pick<ServerIdentity, "entry" | "builtAt"> {
	if (!path) return { entry: null, builtAt: null };
	try {
		const entry = realpathSync(path);
		return { entry, builtAt: statSync(entry).mtime.toISOString() };
	} catch {
		return { entry: path, builtAt: null };
	}
}

// Read once, when the process loads this module. A build made while the server
// runs changes the file on disk, not the code already loaded.
const ENTRY = describeEntry(process.argv[1]);
const STARTED_AT = new Date(
	Date.now() - Math.round(process.uptime() * 1000),
).toISOString();

/** "127.0.0.1:9224", "[::1]:9224". */
export function formatListenAddress(addr: ListenAddress): string {
	return addr.address.includes(":")
		? `[${addr.address}]:${addr.port}`
		: `${addr.address}:${addr.port}`;
}

export function serverIdentity(
	version: string,
	listening: Array<ListenAddress | null | undefined> = [],
): ServerIdentity {
	const addresses = listening
		.filter((a): a is ListenAddress => !!a)
		.map(formatListenAddress);
	return {
		version,
		pid: process.pid,
		startedAt: STARTED_AT,
		...ENTRY,
		address: addresses.length > 0 ? addresses.join(", ") : null,
	};
}

/** One line for figma_diagnose. */
export function describeServerIdentity(id: ServerIdentity): string {
	const parts = [`pid ${id.pid}`, `started ${id.startedAt}`];
	parts.push(id.address ? `bridge on ${id.address}` : "no bridge port bound");
	if (id.entry) {
		parts.push(
			`running ${id.entry}${id.builtAt ? ` (written ${id.builtAt})` : ""}`,
		);
	}
	return `Process: ${parts.join(", ")}`;
}
