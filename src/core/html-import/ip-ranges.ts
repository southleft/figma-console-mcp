/**
 * IP literal parsing and the special-purpose ranges Cloud Mode refuses to load (spec §13.2).
 *
 * Inputs are hostnames that already went through the WHATWG URL parser (which canonicalizes
 * 0x7f000001, 2130706433, 127.1 and 0177.0.0.1 to 127.0.0.1, and compresses IPv6) or DNS answers,
 * which are canonical too. So the parsers here are strict: anything non-canonical is "not a literal"
 * and the caller treats it as a name (which in Cloud means a DoH lookup that has to pass these
 * same checks).
 */

export type HostLiteral =
	| { kind: "ipv4"; value: number }
	| { kind: "ipv6"; groups: number[] };

/** Canonical dotted-quad decimal → uint32, else null. */
export function parseIPv4(text: string): number | null {
	const parts = text.split(".");
	if (parts.length !== 4) return null;
	let value = 0;
	for (const part of parts) {
		if (!/^(0|[1-9]\d{0,2})$/.test(part)) return null;
		const n = Number(part);
		if (n > 255) return null;
		value = value * 256 + n;
	}
	return value >>> 0;
}

/** IPv6 text (brackets optional, no zone id) → eight 16-bit groups, else null. */
export function parseIPv6(text: string): number[] | null {
	let s = text;
	if (s.startsWith("[") && s.endsWith("]")) s = s.slice(1, -1);
	if (s === "" || s.includes("%") || !s.includes(":")) return null;

	// An embedded IPv4 tail (::ffff:1.2.3.4) is rewritten as two hex groups (::ffff:102:304).
	const lastColon = s.lastIndexOf(":");
	const lastPart = s.slice(lastColon + 1);
	if (lastPart.includes(".")) {
		const v4 = parseIPv4(lastPart);
		if (v4 === null) return null;
		s = `${s.slice(0, lastColon + 1)}${(v4 >>> 16).toString(16)}:${(v4 & 0xffff).toString(16)}`;
	}

	const halves = s.split("::");
	if (halves.length > 2) return null;
	const parseGroups = (part: string): number[] | null => {
		if (part === "") return [];
		const out: number[] = [];
		for (const g of part.split(":")) {
			if (!/^[0-9a-fA-F]{1,4}$/.test(g)) return null;
			out.push(Number.parseInt(g, 16));
		}
		return out;
	};
	const head = parseGroups(halves[0] ?? "");
	if (head === null) return null;
	let groups: number[];
	if (halves.length === 2) {
		const rest = parseGroups(halves[1] ?? "");
		if (rest === null) return null;
		const missing = 8 - head.length - rest.length;
		if (missing < 1) return null;
		groups = [...head, ...new Array<number>(missing).fill(0), ...rest];
	} else {
		groups = head;
	}
	if (groups.length !== 8) return null;
	return groups;
}

/** A hostname as URL.hostname returns it (IPv6 in brackets) or a bare DNS answer. */
export function parseHostLiteral(host: string): HostLiteral | null {
	const v4 = parseIPv4(host);
	if (v4 !== null) return { kind: "ipv4", value: v4 };
	const v6 = parseIPv6(host);
	if (v6 !== null) return { kind: "ipv6", groups: v6 };
	return null;
}

const ip4 = (a: number, b: number, c: number, d: number): number =>
	((a << 24) | (b << 16) | (c << 8) | d) >>> 0;

/** [network, prefix length]: "this network", private, CGNAT, loopback, link-local, protocol
 *  assignments, documentation, 6to4 relay, benchmarking, multicast, reserved and broadcast. */
const BLOCKED_V4: ReadonlyArray<readonly [number, number]> = [
	[ip4(0, 0, 0, 0), 8],
	[ip4(10, 0, 0, 0), 8],
	[ip4(100, 64, 0, 0), 10],
	[ip4(127, 0, 0, 0), 8],
	[ip4(169, 254, 0, 0), 16],
	[ip4(172, 16, 0, 0), 12],
	[ip4(192, 0, 0, 0), 24],
	[ip4(192, 0, 2, 0), 24],
	[ip4(192, 88, 99, 0), 24],
	[ip4(192, 168, 0, 0), 16],
	[ip4(198, 18, 0, 0), 15],
	[ip4(198, 51, 100, 0), 24],
	[ip4(203, 0, 113, 0), 24],
	[ip4(224, 0, 0, 0), 4],
	[ip4(240, 0, 0, 0), 4],
	[ip4(255, 255, 255, 255), 32],
];

function inV4Range(value: number, net: number, prefix: number): boolean {
	if (prefix === 0) return true;
	const mask = prefix === 32 ? 0xffffffff : ~((1 << (32 - prefix)) - 1) >>> 0;
	return (value & mask) >>> 0 === (net & mask) >>> 0;
}

export function isBlockedIPv4(value: number): boolean {
	return BLOCKED_V4.some(([net, prefix]) =>
		inV4Range(value >>> 0, net, prefix),
	);
}

function v4FromGroups(hi: number, lo: number): number {
	return ((hi << 16) | lo) >>> 0;
}

function allZero(groups: number[], from: number, to: number): boolean {
	for (let i = from; i < to; i++) if (groups[i] !== 0) return false;
	return true;
}

export function isBlockedIPv6(groups: number[]): boolean {
	if (groups.length !== 8) return true;
	const g = (i: number): number => groups[i] as number;

	// ::/128 unspecified and ::1 loopback.
	if (allZero(groups, 0, 7) && (g(7) === 0 || g(7) === 1)) return true;
	if ((g(0) & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
	if ((g(0) & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
	if ((g(0) & 0xffc0) === 0xfec0) return true; // fec0::/10 site-local (deprecated)
	if ((g(0) & 0xff00) === 0xff00) return true; // ff00::/8 multicast
	if (g(0) === 0x2001 && g(1) === 0x0db8) return true; // 2001:db8::/32 documentation
	if (g(0) === 0x0100 && allZero(groups, 1, 4)) return true; // 100::/64 discard-only

	// Ranges that embed an IPv4 address are judged by that address, so ::ffff:8.8.8.8 stays
	// allowed while ::ffff:127.0.0.1 is blocked.
	if (allZero(groups, 0, 5) && g(5) === 0xffff)
		return isBlockedIPv4(v4FromGroups(g(6), g(7))); // ::ffff:0:0/96 mapped
	if (allZero(groups, 0, 4) && g(4) === 0xffff && g(5) === 0)
		return isBlockedIPv4(v4FromGroups(g(6), g(7))); // ::ffff:0:0:0/96 SIIT
	if (allZero(groups, 0, 6)) return isBlockedIPv4(v4FromGroups(g(6), g(7))); // ::/96 IPv4-compatible (deprecated)
	if (g(0) === 0x0064 && g(1) === 0xff9b && allZero(groups, 2, 6))
		return isBlockedIPv4(v4FromGroups(g(6), g(7))); // 64:ff9b::/96 NAT64
	if (g(0) === 0x0064 && g(1) === 0xff9b && g(2) === 0x0001) return true; // 64:ff9b:1::/48 local-use NAT64
	if (g(0) === 0x2002) return isBlockedIPv4(v4FromGroups(g(1), g(2))); // 2002::/16 6to4
	return false;
}

/** true/false for an IP literal, null when `host` isn't one. */
export function isBlockedIpLiteral(host: string): boolean | null {
	const lit = parseHostLiteral(host);
	if (!lit) return null;
	return lit.kind === "ipv4"
		? isBlockedIPv4(lit.value)
		: isBlockedIPv6(lit.groups);
}

/** 127/8, ::1, and IPv4-mapped loopback. */
export function isLoopbackIpLiteral(host: string): boolean {
	const lit = parseHostLiteral(host);
	if (!lit) return false;
	if (lit.kind === "ipv4") return lit.value >>> 24 === 127;
	const g = lit.groups;
	if (allZero(g, 0, 7) && g[7] === 1) return true;
	if (allZero(g, 0, 5) && g[5] === 0xffff)
		return (g[6] as number) >>> 8 === 127;
	return false;
}
