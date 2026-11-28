/**
 * IP literal parsing and blocked ranges (html.md §13.2, §16 ip-ranges.test.ts).
 */
import {
	isBlockedIPv4,
	isBlockedIPv6,
	isBlockedIpLiteral,
	isLoopbackIpLiteral,
	parseHostLiteral,
	parseIPv4,
	parseIPv6,
} from "../../src/core/html-import/ip-ranges";

describe("parseIPv4", () => {
	it("parses canonical dotted quads", () => {
		expect(parseIPv4("127.0.0.1")).toBe(0x7f000001);
		expect(parseIPv4("255.255.255.255")).toBe(0xffffffff);
		expect(parseIPv4("0.0.0.0")).toBe(0);
	});
	it.each(["127.1", "0177.0.0.1", "0x7f.0.0.1", "256.0.0.1", "1.2.3", "1.2.3.4.5", "", "a.b.c.d", "1.2.3.04"])(
		"rejects non-canonical %p",
		(s) => {
			expect(parseIPv4(s)).toBeNull();
		},
	);
});

describe("parseIPv6", () => {
	it("expands :: and keeps groups", () => {
		expect(parseIPv6("::1")).toEqual([0, 0, 0, 0, 0, 0, 0, 1]);
		expect(parseIPv6("[::1]")).toEqual([0, 0, 0, 0, 0, 0, 0, 1]);
		expect(parseIPv6("::")).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
		expect(parseIPv6("2001:db8::1")).toEqual([0x2001, 0xdb8, 0, 0, 0, 0, 0, 1]);
		expect(parseIPv6("1:2:3:4:5:6:7::")).toEqual([1, 2, 3, 4, 5, 6, 7, 0]);
	});
	it("handles an embedded IPv4 tail", () => {
		expect(parseIPv6("::ffff:127.0.0.1")).toEqual([0, 0, 0, 0, 0, 0xffff, 0x7f00, 1]);
		expect(parseIPv6("64:ff9b::169.254.169.254")).toEqual([0x64, 0xff9b, 0, 0, 0, 0, 0xa9fe, 0xa9fe]);
	});
	it.each(["1:2:3:4:5:6:7:8:9", ":::", "fe80::1%en0", "12345::", "1:2:3:4:5:6:7:8::", "127.0.0.1", "g::1"])(
		"rejects %p",
		(s) => {
			expect(parseIPv6(s)).toBeNull();
		},
	);
});

describe("parseHostLiteral", () => {
	it("tells IPv4, IPv6 and names apart", () => {
		expect(parseHostLiteral("10.0.0.1")).toEqual({ kind: "ipv4", value: 0x0a000001 });
		expect(parseHostLiteral("[fe80::1]")?.kind).toBe("ipv6");
		expect(parseHostLiteral("example.com")).toBeNull();
	});
});

describe("blocked ranges: boundaries", () => {
	const v4 = (s: string): boolean => isBlockedIPv4(parseIPv4(s) as number);
	it.each([
		["172.15.255.255", false],
		["172.16.0.0", true],
		["172.31.255.255", true],
		["172.32.0.0", false],
		["100.63.255.255", false],
		["100.64.0.0", true],
		["100.127.255.255", true],
		["100.128.0.0", false],
		["169.253.255.255", false],
		["169.254.0.0", true],
		["169.254.169.254", true],
		["198.17.255.255", false],
		["198.18.0.0", true],
		["198.19.255.255", true],
		["198.20.0.0", false],
		["192.0.0.1", true],
		["192.0.2.55", true],
		["192.88.99.1", true],
		["198.51.100.7", true],
		["203.0.113.9", true],
		["223.255.255.255", false],
		["224.0.0.1", true],
		["240.0.0.1", true],
		["255.255.255.255", true],
		["0.1.2.3", true],
		["10.255.255.255", true],
		["11.0.0.0", false],
		["127.255.255.255", true],
		["8.8.8.8", false],
		["1.1.1.1", false],
	])("%s blocked=%p", (ip, blocked) => {
		expect(v4(ip)).toBe(blocked);
	});

	const v6 = (s: string): boolean => isBlockedIPv6(parseIPv6(s) as number[]);
	it.each([
		["::", true],
		["::1", true],
		["fc00::1", true],
		["fdff:ffff::1", true],
		["fe80::1", true],
		["febf::1", true],
		["fec0::1", true],
		["ff02::1", true],
		["2001:db8::1", true],
		["2001:db9::1", false],
		["100::1", true],
		["100:0:0:1::1", false],
		["2606:4700::1111", false],
		["2001:4860:4860::8888", false],
		["::ffff:8.8.8.8", false],
		["::ffff:127.0.0.1", true],
		["::ffff:10.1.2.3", true],
		["64:ff9b::a9fe:a9fe", true],
		["64:ff9b::808:808", false],
		["64:ff9b:1::1", true],
		["2002:7f00:1::", true],
		["2002:808:808::", false],
		["::7f00:1", true],
		["::ffff:0:7f00:1", true],
	])("%s blocked=%p", (ip, blocked) => {
		expect(v6(ip)).toBe(blocked);
	});
});

describe("isBlockedIpLiteral / isLoopbackIpLiteral", () => {
	it("returns null for names", () => {
		expect(isBlockedIpLiteral("example.com")).toBeNull();
		expect(isBlockedIpLiteral("10.0.0.1")).toBe(true);
		expect(isBlockedIpLiteral("[::1]")).toBe(true);
	});
	it("detects loopback only", () => {
		expect(isLoopbackIpLiteral("127.0.0.1")).toBe(true);
		expect(isLoopbackIpLiteral("127.8.9.10")).toBe(true);
		expect(isLoopbackIpLiteral("[::1]")).toBe(true);
		expect(isLoopbackIpLiteral("::ffff:127.0.0.1")).toBe(true);
		expect(isLoopbackIpLiteral("10.0.0.1")).toBe(false);
		expect(isLoopbackIpLiteral("localhost")).toBe(false);
	});
});
