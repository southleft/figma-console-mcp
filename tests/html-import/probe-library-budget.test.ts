import { probeLibraryBudgetMs } from "../../src/core/html-import/pipeline";

// The probe's team-library work must end before its bridge timeout, including when bounded()
// shortened that timeout late in a long import.
describe("probeLibraryBudgetMs", () => {
	it("is the library extra when the probe has its full timeout", () => {
		expect(probeLibraryBudgetMs(60_000, 120_000)).toBe(60_000);
		expect(probeLibraryBudgetMs(30_000, 75_000)).toBe(30_000);
	});
	it("shrinks with a shortened bridge timeout, leaving 5 s for the rest of the probe", () => {
		expect(probeLibraryBudgetMs(60_000, 20_000)).toBe(15_000);
	});
	it("never drops below 1 s", () => {
		expect(probeLibraryBudgetMs(60_000, 1_000)).toBe(1_000);
	});
});
