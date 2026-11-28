/**
 * image-fit.ts (html.md §6.5): CSS background-size/position/repeat and object-fit → Figma
 * scaleMode, imageTransform and scalingFactor.
 */
import {
	backgroundLayerSize,
	cropTransform,
	layerValue,
	objectFitToImage,
	resolveBackgroundFit,
} from "../../src/core/html-import/image-fit";
import type { BackgroundFit } from "../../src/core/html-import/types";

const node = { w: 200, h: 100 };
const full = { x: 0, y: 0, w: 200, h: 100 };
const layer = (over: Partial<BackgroundFit>): BackgroundFit => ({
	size: "auto",
	position: "0% 0%",
	repeat: "repeat",
	area: full,
	node,
	...over,
});

describe("resolveBackgroundFit", () => {
	it("cover → FILL and contain → FIT (no natural size needed)", () => {
		expect(
			resolveBackgroundFit(layer({ size: "cover", position: "50% 50%" })),
		).toEqual({ scaleMode: "FILL" });
		expect(
			resolveBackgroundFit(
				layer({ size: "contain", position: "50% 50%", repeat: "no-repeat" }),
			),
		).toEqual({ scaleMode: "FIT" });
	});

	it("auto + repeat → TILE at the natural size; an explicit size scales the tile", () => {
		expect(resolveBackgroundFit(layer({}), [20, 20])).toEqual({
			scaleMode: "TILE",
			scalingFactor: 1,
		});
		expect(
			resolveBackgroundFit(layer({ size: "10px 10px" }), [20, 20]),
		).toEqual({
			scaleMode: "TILE",
			scalingFactor: 0.5,
		});
		expect(resolveBackgroundFit(layer({ size: "40px" }), [20, 10])).toEqual({
			scaleMode: "TILE",
			scalingFactor: 2,
		});
	});

	it("an explicit size without repeat that covers the node → CROP with the computed transform", () => {
		const r = resolveBackgroundFit(
			layer({ size: "400px 200px", position: "100% 0%", repeat: "no-repeat" }),
			[400, 200],
		);
		expect(r.scaleMode).toBe("CROP");
		// Shows the right half: node u ∈ [0, 1] → image x ∈ [0.5, 1].
		expect(r.imageTransform).toEqual(
			cropTransform(200, 100, -200, 0, 400, 200),
		);
		expect(r.imageTransform).toEqual([
			[0.5, 0, 0.5],
			[0, 0.5, 0],
		]);
	});

	it("a small no-repeat image that leaves the node uncovered gets its own rect", () => {
		const r = resolveBackgroundFit(
			layer({
				size: "16px 16px",
				position: "calc(100% - 8px) 50%",
				repeat: "no-repeat",
			}),
		);
		expect(r.rect).toEqual({ x: 176, y: 42, w: 16, h: 16 });
	});

	it("an explicit tile size without the natural size stays pending too", () => {
		expect(resolveBackgroundFit(layer({ size: "40px 40px" }))).toEqual({
			scaleMode: "TILE",
			scalingFactor: 1,
			needsNatural: true,
		});
		expect(
			resolveBackgroundFit(layer({ size: "40px 40px" }), [1440, 1920])
				.scalingFactor,
		).toBeCloseTo(40 / 1440, 5);
	});

	it("without the natural size an `auto` layer stays pending", () => {
		expect(resolveBackgroundFit(layer({}))).toEqual({
			scaleMode: "TILE",
			scalingFactor: 1,
			needsNatural: true,
		});
		expect(resolveBackgroundFit(layer({ repeat: "no-repeat" }))).toMatchObject({
			needsNatural: true,
		});
	});

	it("the positioning area (background-origin) offsets the image", () => {
		const r = resolveBackgroundFit(
			layer({
				size: "20px 20px",
				repeat: "no-repeat",
				area: { x: 10, y: 10, w: 180, h: 80 },
			}),
		);
		expect(r.rect).toEqual({ x: 10, y: 10, w: 20, h: 20 });
	});
});

describe("helpers", () => {
	it("backgroundLayerSize: cover/contain need the natural size; one auto keeps the ratio", () => {
		expect(
			backgroundLayerSize("cover", { w: 200, h: 100 }, [100, 100]),
		).toEqual({ w: 200, h: 200 });
		expect(
			backgroundLayerSize("contain", { w: 200, h: 100 }, [100, 100]),
		).toEqual({ w: 100, h: 100 });
		expect(
			backgroundLayerSize("cover", { w: 200, h: 100 }, undefined),
		).toBeNull();
		expect(
			backgroundLayerSize("auto 50px", { w: 200, h: 100 }, [40, 20]),
		).toEqual({ w: 100, h: 50 });
		expect(
			backgroundLayerSize("50% 50%", { w: 200, h: 100 }, undefined),
		).toEqual({ w: 100, h: 50 });
	});

	it("layerValue repeats a short list like CSS", () => {
		expect(layerValue("cover, auto", 1, "x")).toBe("auto");
		expect(layerValue("no-repeat", 3, "x")).toBe("no-repeat");
		expect(layerValue(undefined, 0, "auto")).toBe("auto");
	});

	it("objectFitToImage without a natural size falls back to FILL / FIT", () => {
		expect(objectFitToImage("cover", "0% 0%", undefined, node).scaleMode).toBe(
			"FILL",
		);
		expect(
			objectFitToImage(undefined, undefined, undefined, node).scaleMode,
		).toBe("FILL");
		expect(
			objectFitToImage("scale-down", undefined, undefined, node).scaleMode,
		).toBe("FIT");
	});
});
