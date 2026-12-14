/**
 * FigmaAPI.getImageFills (spec §5 item 5): GET /v1/files/:key/images, the same
 * request() path as getImages, and the token never reaches a log line.
 */

const mockLog = { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() };
jest.mock("../../src/core/logger", () => ({ createChildLogger: () => mockLog, logger: mockLog }));

import { FigmaAPI, requiredScopeFor } from "../../src/core/figma-api";

const TOKEN = "figd_TOPSECRET_image_fills";

afterEach(() => {
	jest.restoreAllMocks();
	jest.clearAllMocks();
});

describe("FigmaAPI.getImageFills", () => {
	it("calls GET /v1/files/:key/images with the token header and returns meta.images", async () => {
		const payload = { error: false, status: 200, meta: { images: { ["a".repeat(40)]: "https://s3/a" } } };
		const fetchSpy = jest.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify(payload), { status: 200 }));
		const api = new FigmaAPI({ accessToken: TOKEN });
		const res = await api.getImageFills("FILEKEY");
		expect(res).toEqual(payload);
		expect(fetchSpy).toHaveBeenCalledTimes(1);
		const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
		expect(url).toBe("https://api.figma.com/v1/files/FILEKEY/images");
		expect((init.headers as Record<string, string>)["X-Figma-Token"]).toBe(TOKEN);
		expect(mockLog.info).toHaveBeenCalledWith({ fileKey: "FILEKEY" }, "Fetching image fill URLs");
		const logged = JSON.stringify([mockLog.info.mock.calls, mockLog.debug.mock.calls, mockLog.error.mock.calls]);
		expect(logged).not.toContain("TOPSECRET");
	});

	it("errors keep the load-bearing status prefix and name the scope, without the token", async () => {
		jest.spyOn(globalThis, "fetch").mockResolvedValue(new Response("Forbidden", { status: 403 }));
		const err = await new FigmaAPI({ accessToken: TOKEN }).getImageFills("K").catch((e: Error) => e);
		expect((err as Error).message).toMatch(/^Figma API error \(403\): Forbidden — GET \/v1\/files\/K\/images needs the file_content:read scope/);
		expect((err as Error).message).not.toContain("TOPSECRET");
		expect(requiredScopeFor("GET", "https://api.figma.com/v1/files/K/images")).toBe("file_content:read");
	});
});

describe("FigmaAPI.getImages version", () => {
	it("passes version to GET /v1/images/:key only when given", async () => {
		const fetchSpy = jest.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(JSON.stringify({ images: { "1:2": "https://s3/x" } }), { status: 200 }));
		const api = new FigmaAPI({ accessToken: TOKEN });
		await api.getImages("K", ["1-2"], { format: "png", version: "2241913826" });
		await api.getImages("K", ["1:2"], { format: "png" });
		const urls = fetchSpy.mock.calls.map((c) => new URL(c[0] as string));
		expect(urls[0].pathname).toBe("/v1/images/K");
		expect(urls[0].searchParams.get("ids")).toBe("1:2");
		expect(urls[0].searchParams.get("version")).toBe("2241913826");
		expect(urls[1].searchParams.has("version")).toBe(false);
	});
});
