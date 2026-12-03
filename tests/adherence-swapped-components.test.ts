/**
 * figma_audit_adherence: components swapped into another instance's slots.
 *
 * The walk counts a placed instance and moves on: what is inside belongs to
 * the component. But a slot is filled by swapping one of the instances nested
 * in it. On a real screen (a member list: each row a List Item with an Avatar
 * and a Badge swapped in) the audit reported 33 instances, no Badge, and Avatar
 * once. componentsUsed is also the only input to the libraryFileKeys check, so
 * a component from another library swapped into a slot passed.
 *
 * Also here: the tally was keyed by name (two components with one name became
 * one entry), and lists cut to five ids or ten layers did not say so.
 *
 * These run the real plugin-side audit script (buildAuditCode) against an
 * in-memory document whose instance ids behave like Figma's.
 */
import { registerAdherenceTools } from "../src/core/adherence-tools";
import { buildAuditCode } from "../src/core/adherence/audit-code";
import { type N, bound, byName, fakeFigma, instantiate, mk, raw, runPluginScript, swap } from "./helpers/figma-doc";

const V = { text: "VariableID:1:1", danger: "VariableID:1:2" };
const variables: Record<string, string> = { [V.text]: "semantic/color/text/default", [V.danger]: "semantic/color/text/danger" };

function library() {
	const comp = (id: string, name: string, extra: Record<string, any> = {}, children: N[] = []) => mk("COMPONENT", name, { id, key: `key-${id}`, ...extra }, children);
	const setOf = (id: string, name: string, variants: N[]) => mk("COMPONENT_SET", name, { id, key: `set-${id}` }, variants);

	const placeholder = comp("20:1", "Icon/Placeholder");
	const check = comp("21:1", "Icon/Check");
	const avatarMd = comp("22:1", "Size=md");
	const avatar = setOf("22:0", "Avatar", [avatarMd, comp("22:2", "Size=lg")]);
	const badgeInfo = comp("23:1", "Tone=info");
	const badgeNeutral = comp("23:2", "Tone=neutral");
	const badge = setOf("23:0", "Badge", [badgeInfo, badgeNeutral]);
	// A chip with its own nested icon
	const chip = comp("24:1", "Chip", {}, [instantiate(placeholder, "24:2", "icon")]);
	// List Item: two slot frames, each holding a swappable instance
	const listItem = comp("30:1", "List Item", {}, [
		mk("FRAME", "item-slot-before", { id: "30:2" }, [instantiate(placeholder, "30:3", "icon")]),
		mk("TEXT", "label", { id: "30:4", fills: [bound(V.text)], textStyleId: "S:body", characters: "Label" }),
		mk("FRAME", "item-slot-after", { id: "30:5" }, [instantiate(placeholder, "30:6", "icon")]),
	]);
	// Button: a public wrapper around a private set
	const formDefault = comp("40:1", "Variant=primary, State=default", {}, [instantiate(placeholder, "40:2", "icon")]);
	const formHover = comp("40:3", "Variant=primary, State=hover", {}, [instantiate(placeholder, "40:4", "icon")]);
	setOf("40:0", ".Button", [formDefault, formHover]);
	const button = comp("41:1", "Button", {}, [instantiate(formDefault, "41:2", "Form")]);
	// Two library components that are both called Tag: one from the allowed library, one from another
	const allowedTag = comp("90:1", "Tag", { key: "ALLOWED-TAG", remote: true });
	const foreignTag = comp("91:1", "Tag", { key: "FOREIGN-TAG", remote: true });

	const page = mk("PAGE", "Components", { id: "0:9", loadAsync: async () => {} }, [placeholder, check, avatar, badge, chip, listItem, formDefault.parent, button, allowedTag, foreignTag]);
	return { page, placeholder, check, avatarMd, avatar, badgeInfo, badgeNeutral, badge, chip, listItem, formDefault, formHover, button, allowedTag, foreignTag };
}
type Lib = ReturnType<typeof library>;

async function audit(root: N, lib: Lib, maxNodes = 5000) {
	const code = buildAuditCode({ nodeId: root.id, maxNodes, componentNames: [] });
	const out = await runPluginScript(code, fakeFigma({ roots: [root, lib.page], variables, styles: { "S:body": "typography/body/md" } }));
	if (!out || out.error) throw new Error(out?.error ?? "audit returned nothing");
	return out;
}
const screenOf = (...children: N[]) => mk("FRAME", "Screen", { id: "1:1" }, children);
const entry = (out: any, name: string) => out.componentsUsed.filter((u: any) => u.name === name);
const slot = (row: N, which: "before" | "after") => byName(byName(row, `item-slot-${which}`), "icon");

/** A member row: Avatar swapped into the leading slot, a Badge into the trailing one. */
function memberRow(lib: Lib, id: string, badge: N = lib.badgeNeutral): N {
	const row = instantiate(lib.listItem, id);
	swap(slot(row, "before"), lib.avatarMd);
	swap(slot(row, "after"), badge);
	return row;
}

describe("audit: components swapped into a placed instance", () => {
	it("REPORTED: a member list's swapped-in Avatar and Badge are listed, with a swappedIn count", async () => {
		const lib = library();
		const rows = [1, 2, 3, 4, 5].map((i) => memberRow(lib, `100:${i}`, i === 1 ? lib.badgeInfo : lib.badgeNeutral));
		const out = await audit(screenOf(instantiate(lib.avatarMd, "99:1"), ...rows), lib);

		expect(entry(out, "Avatar")).toEqual([
			{ name: "Avatar", key: "key-22:1", setKey: "set-22:0", source: "local", count: 1, swappedIn: 5, nodeIds: ["99:1", "I100:1;30:3", "I100:2;30:3", "I100:3;30:3", "I100:4;30:3"], moreNodeIds: 1 },
		]);
		expect(entry(out, "Badge")).toEqual([
			{ name: "Badge", key: "key-23:1", setKey: "set-23:0", source: "local", count: 0, swappedIn: 5, nodeIds: ["I100:1;30:6", "I100:2;30:6", "I100:3;30:6", "I100:4;30:6", "I100:5;30:6"] },
		]);
		expect(out.stats.swappedIn).toBe(10);
	});

	it("leaves the instance count where it was: a swapped-in component is not a placed instance", async () => {
		// The count is unchanged. The score is not always: see the frame named after a component, below.
		const lib = library();
		const out = await audit(screenOf(instantiate(lib.avatarMd, "99:1"), memberRow(lib, "100:1"), memberRow(lib, "100:2")), lib);
		expect(out.stats.instances).toBe(3);
		expect(out.stats.localInstances).toBe(3);
		expect(out.componentsUsed.reduce((sum: number, u: any) => sum + u.count, 0)).toBe(3);
	});

	it("REPORTED: lists everything swapped into the second test's member screen, and not its disabled button", async () => {
		// That audit missed more than the Avatar and Badge: the icon button in each row
		// (".Button icon" ×5), the icon swapped into each of those (Icon/MoreHorizontal ×5) and
		// the icons swapped into two buttons (Icon/Plus, Icon/Check). The same screen has a
		// button set to State=disabled, which also points at another main component than its
		// definition does: a variant of the same set, so not a swap.
		const lib = library();
		const add = (n: N) => {
			lib.page.children.push(n);
			n.parent = lib.page;
			return n;
		};
		const more = add(mk("COMPONENT", "Icon/MoreHorizontal", { id: "25:1", key: "key-25:1" }));
		const plus = add(mk("COMPONENT", "Icon/Plus", { id: "26:1", key: "key-26:1" }));
		const iconButton = add(mk("COMPONENT", ".Button icon", { id: "27:1", key: "key-27:1" }, [instantiate(lib.placeholder, "27:2", "icon")]));
		const disabled = mk("COMPONENT", "Variant=primary, State=disabled", { id: "40:5", key: "key-40:5" }, [instantiate(lib.placeholder, "40:6", "icon")]);
		const formSet = lib.formDefault.parent;
		formSet.children.push(disabled);
		disabled.parent = formSet;

		const rows = [1, 2, 3, 4, 5].map((i) => {
			const row = instantiate(lib.listItem, `100:${i}`);
			swap(slot(row, "before"), lib.avatarMd);
			const trailing = slot(row, "after");
			swap(trailing, iconButton);
			swap(byName(trailing, "icon"), more);
			return row;
		});
		const invite = instantiate(lib.button, "101:1");
		swap(byName(byName(invite, "Form"), "icon"), plus);
		const save = instantiate(lib.button, "101:2");
		swap(byName(byName(save, "Form"), "icon"), lib.check);
		const off = instantiate(lib.button, "101:3");
		swap(byName(off, "Form"), disabled);

		const out = await audit(screenOf(...rows, invite, save, off), lib);
		expect(out.componentsUsed.map((u: any) => `${u.name}: ${u.count} placed, ${u.swappedIn ?? 0} swapped in`)).toEqual([
			"List Item: 5 placed, 0 swapped in",
			"Button: 3 placed, 0 swapped in",
			"Avatar: 0 placed, 5 swapped in",
			".Button icon: 0 placed, 5 swapped in",
			"Icon/MoreHorizontal: 0 placed, 5 swapped in",
			"Icon/Plus: 0 placed, 1 swapped in",
			"Icon/Check: 0 placed, 1 swapped in",
		]);
		expect(out.stats.swappedIn).toBe(17);
		expect(out.stats.instances).toBe(8);
		// The disabled button's set (.Button) and its untouched icon are not in the list.
		expect(entry(out, ".Button")).toEqual([]);
		expect(entry(out, "Icon/Placeholder")).toEqual([]);
	});

	it("does not list the instances a component is built from", async () => {
		const lib = library();
		const out = await audit(screenOf(instantiate(lib.listItem, "100:1"), instantiate(lib.button, "101:1")), lib);
		expect(out.componentsUsed.map((u: any) => u.name).sort()).toEqual(["Button", "List Item"]);
		expect(out.stats.swappedIn).toBe(0);
	});

	it("another variant of the same component is not a swap", async () => {
		const lib = library();
		const button = instantiate(lib.button, "101:1");
		swap(byName(button, "Form"), lib.formHover); // State=hover: the variant's layers get new ids
		const out = await audit(screenOf(button), lib);
		expect(out.componentsUsed.map((u: any) => u.name)).toEqual(["Button"]);
		expect(out.stats.swappedIn).toBe(0);
	});

	it("finds a swap made inside a swapped-in component, and not that component's own parts", async () => {
		const lib = library();
		const row = instantiate(lib.listItem, "100:1");
		const chip = slot(row, "after");
		swap(chip, lib.chip); // Chip brings its own nested icon…
		const out1 = await audit(screenOf(row), lib);
		expect(out1.componentsUsed.map((u: any) => [u.name, u.count, u.swappedIn ?? 0])).toEqual([["List Item", 1, 0], ["Chip", 0, 1]]);

		swap(byName(chip, "icon"), lib.check); // …which is then swapped for a check
		const out2 = await audit(screenOf(row), lib);
		expect(entry(out2, "Icon/Check")).toMatchObject([{ count: 0, swappedIn: 1, nodeIds: ["I100:1;30:6;24:2"] }]);
		expect(entry(out2, "Icon/Placeholder")).toEqual([]);
	});

	it("follows a variant change on the way down to a swap below it", async () => {
		const lib = library();
		const button = instantiate(lib.button, "101:1");
		const form = byName(button, "Form");
		swap(form, lib.formHover);
		swap(byName(form, "icon"), lib.check);
		const out = await audit(screenOf(button), lib);
		expect(entry(out, "Icon/Check")).toMatchObject([{ swappedIn: 1, nodeIds: ["I101:1;41:2;40:4"] }]);
		expect(out.stats.swappedIn).toBe(1);
	});

	it("skips a swapped instance that is hidden, or sits in a hidden layer", async () => {
		const lib = library();
		const a = memberRow(lib, "100:1");
		slot(a, "before").visible = false;
		byName(a, "item-slot-after").visible = false;
		const out = await audit(screenOf(a), lib);
		expect(out.componentsUsed.map((u: any) => u.name)).toEqual(["List Item"]);
	});

	it("a frame named after a component it holds only as swapped-in instances is not called hand-built", async () => {
		const lib = library();
		const group = mk("FRAME", "Avatar list", { id: "60:1" }, [memberRow(lib, "100:1"), memberRow(lib, "100:2")]);
		const code = buildAuditCode({ nodeId: "1:1", maxNodes: 5000, componentNames: [], vocabulary: { avatar: { components: ["Avatar"] } } });
		const out = await runPluginScript(code, fakeFigma({ roots: [screenOf(group), lib.page], variables }));
		expect(out.findings.filter((f: any) => f.rule === "looks-hand-built")).toEqual([]);
		expect(out.stats.suspects).toBe(0);
	});

	it("so a score can move: that frame counted against componentCoverage before", async () => {
		// The swapped-in instances are not counted as instances, but they are what a frame
		// "holds". With the Avatars unseen, "Avatar list" was a hand-built suspect: one
		// invention beside two instances, componentCoverage 0.667 and a score of 67. The same
		// screen now scores 100. A score only moves this way, up; the allowed-libraries check
		// is where a swapped-in component can newly fail an audit.
		const lib = library();
		const screen = screenOf(mk("FRAME", "Avatar list", { id: "60:1" }, [memberRow(lib, "100:1"), memberRow(lib, "100:2")]));
		const catalog = [{ name: "Avatar", key: "set-22:0", nodeId: "22:0", type: "COMPONENT_SET", source: "local" }];
		const r = await tool(lib, screen, [], catalog)();
		expect(r.stats).toMatchObject({ instances: 2, suspects: 0, swappedIn: 4 });
		expect(r.componentCoverage).toBe(1);
		expect(r.score).toBe(100);
		// The same frame holding rows without an Avatar is still a suspect, at the old numbers.
		const bare = screenOf(mk("FRAME", "Avatar list", { id: "60:1" }, [instantiate(lib.listItem, "100:1"), instantiate(lib.listItem, "100:2")]));
		const before = await tool(lib, bare, [], catalog)();
		expect(before.stats).toMatchObject({ instances: 2, suspects: 1, swappedIn: 0 });
		expect(before.componentCoverage).toBe(0.667);
		expect(before.score).toBe(67);
	});

	it("counts the nested instances it looks at against maxNodes, and says when it stopped", async () => {
		const lib = library();
		const rows = Array.from({ length: 30 }, (_, i) => memberRow(lib, `100:${i + 1}`));
		const out = await audit(screenOf(...rows), lib, 50); // 31 nodes walked + 2 nested per row > 50
		expect(out.stats.truncated).toBe(true);
		expect(out.stats.nestedChecked).toBeGreaterThan(0);
		const full = await audit(screenOf(...rows), lib);
		expect(full.stats.truncated).toBe(false);
		expect("nestedChecked" in full.stats).toBe(false);
		expect(full.stats.swappedIn).toBe(60);
	});

	it("an instance added to a native slot counts too; the slot's own default content does not", async () => {
		const lib = library();
		// Panel: a native slot holding a default placeholder icon
		const panel = mk("COMPONENT", "Panel", { id: "50:1", key: "key-50:1" }, [mk("SLOT", "Content", { id: "50:2" }, [instantiate(lib.placeholder, "50:3", "icon")])]);
		lib.page.children.push(panel);
		panel.parent = lib.page;

		const untouched = instantiate(panel, "100:1");
		expect((await audit(screenOf(untouched), lib)).componentsUsed.map((u: any) => u.name)).toEqual(["Panel"]);

		// Appended content is a new node: it has no counterpart in the component.
		const filled = instantiate(panel, "100:2");
		const content = byName(filled, "Content");
		const added = instantiate(lib.chip, "500:1");
		content.children.push(added);
		added.parent = content;
		const out = await audit(screenOf(filled), lib);
		expect(out.componentsUsed.map((u: any) => [u.name, u.count, u.swappedIn ?? 0])).toEqual([["Panel", 1, 0], ["Chip", 0, 1]]);
		expect(entry(out, "Chip")[0].nodeIds).toEqual(["500:1"]);
	});

	it("an instance with no counterpart that is not in a slot is left alone", async () => {
		const lib = library();
		const row = instantiate(lib.listItem, "100:1");
		const stray = instantiate(lib.chip, "500:1");
		const frame = byName(row, "item-slot-after"); // a plain frame, not a SLOT layer
		frame.children.push(stray);
		stray.parent = frame;
		expect((await audit(screenOf(row), lib)).componentsUsed.map((u: any) => u.name)).toEqual(["List Item"]);
	});
});

describe("audit: one entry per component, not per name", () => {
	it("two library components with one name are two entries, each with its own key", async () => {
		// They used to share one entry that carried the key of whichever came first.
		const lib = library();
		const out = await audit(screenOf(instantiate(lib.allowedTag, "99:1"), instantiate(lib.foreignTag, "99:2"), instantiate(lib.allowedTag, "99:3")), lib);
		expect(entry(out, "Tag")).toEqual([
			{ name: "Tag", key: "ALLOWED-TAG", setKey: null, source: "library", count: 2, nodeIds: ["99:1", "99:3"] },
			{ name: "Tag", key: "FOREIGN-TAG", setKey: null, source: "library", count: 1, nodeIds: ["99:2"] },
		]);
	});

	it("variants of one set still share an entry", async () => {
		const lib = library();
		const out = await audit(screenOf(instantiate(lib.badgeInfo, "99:1"), instantiate(lib.badgeNeutral, "99:2")), lib);
		expect(entry(out, "Badge")).toHaveLength(1);
		expect(entry(out, "Badge")[0].count).toBe(2);
	});
});

describe("audit: a cut list says it is cut", () => {
	it("componentsUsed: moreNodeIds on entries with more than five instances, and only there", async () => {
		const lib = library();
		const seven = Array.from({ length: 7 }, (_, i) => instantiate(lib.button, `101:${i + 1}`));
		const three = Array.from({ length: 3 }, (_, i) => instantiate(lib.listItem, `102:${i + 1}`));
		const out = await audit(screenOf(...seven, ...three), lib);
		const [button] = entry(out, "Button");
		expect(button).toMatchObject({ count: 7, moreNodeIds: 2 });
		expect(button.nodeIds).toHaveLength(5);
		const [item] = entry(out, "List Item");
		expect(item.nodeIds).toHaveLength(3);
		expect("moreNodeIds" in item).toBe(false);
	});

	it("style-override: moreLayers when more than ten layers were restyled", async () => {
		const lib = library();
		const labels = Array.from({ length: 12 }, (_, i) => mk("TEXT", `cell ${i + 1}`, { id: `70:${i + 2}`, fills: [bound(V.text)], textStyleId: "S:body", characters: "x" }));
		const table = mk("COMPONENT", "Table", { id: "70:1", key: "key-70:1" }, labels);
		lib.page.children.push(table);
		table.parent = lib.page;
		const placed = instantiate(table, "100:1");
		placed.overrides = placed.children.map((c: N) => {
			c.fills = [raw("#FF0000")];
			return { id: c.id, overriddenFields: ["fills"] };
		});
		const [finding] = (await audit(screenOf(placed), lib)).findings.filter((f: any) => f.rule === "style-override");
		expect(finding).toMatchObject({ overriddenLayers: 12, moreLayers: 2 });
		expect(finding.layers).toHaveLength(10);

		const two = instantiate(table, "100:2");
		two.overrides = two.children.slice(0, 2).map((c: N) => {
			c.fills = [raw("#FF0000")];
			return { id: c.id, overriddenFields: ["fills"] };
		});
		const [small] = (await audit(screenOf(two), lib)).findings.filter((f: any) => f.rule === "style-override");
		expect(small.overriddenLayers).toBe(2);
		expect("moreLayers" in small).toBe(false);
	});
});

// ---------------------------------------------------------------------------
// Through the tool: the allowed-libraries check, and what the result says
// ---------------------------------------------------------------------------

type Handler = (args: any, ctx?: any) => Promise<any>;
function tool(lib: Lib, screen: N, libraryKeys: string[], localCatalog: any[] = []) {
	const tools: Record<string, Handler> = {};
	const server = { getClientCapabilities: () => undefined, registerTool: (n: string, _c: any, h: Handler) => (tools[n] = h) };
	const figma = fakeFigma({ roots: [screen, lib.page], variables });
	const conn = {
		executeCodeViaUI: async (code: string) => {
			if (code.includes('findAllWithCriteria({ types: ["COMPONENT_SET", "COMPONENT"] })')) return { success: true, result: [] };
			return { success: true, result: await runPluginScript(code, figma) };
		},
	};
	// The allowed library publishes exactly these keys.
	const api = {
		getComponents: async () => ({ meta: { components: libraryKeys.map((key, i) => ({ key, name: `c${i}`, node_id: `9:${i}` })) } }),
		getComponentSets: async () => ({ meta: { component_sets: [] } }),
	};
	registerAdherenceTools(server as any, { getDesktopConnector: async () => conn, getLocalCatalog: async () => localCatalog, getFigmaAPI: async () => api });
	return async (args: any = {}) => JSON.parse((await tools.figma_audit_adherence({ nodeId: screen.id, ...args })).content[0].text);
}

describe("figma_audit_adherence: swapped-in components and the allowed libraries", () => {
	it("an off-library component swapped into a slot fails the check (it used to pass unseen)", async () => {
		const lib = library();
		const row = instantiate(lib.listItem, "100:1");
		swap(slot(row, "after"), lib.foreignTag);
		const r = await tool(lib, screenOf(row), ["key-30:1"])({ libraryFileKeys: ["LIB"] });
		expect(r.counts.byRule["off-system-component"]).toBe(1);
		const [finding] = r.findings.filter((f: any) => f.rule === "off-system-component");
		expect(finding).toMatchObject({ name: "Tag", nodeId: "I100:1;30:6", severity: "error" });
		expect(finding.message).toBe('"Tag" (1× inside another instance) isn\'t from the allowed libraries.');
		expect(r.pass).toBe(false);
	});

	it("an allowed component no longer vouches for an off-library one with the same name", async () => {
		const lib = library();
		const screen = screenOf(instantiate(lib.allowedTag, "99:1"), instantiate(lib.foreignTag, "99:2"));
		const r = await tool(lib, screen, ["ALLOWED-TAG"])({ libraryFileKeys: ["LIB"] });
		const offSystem = r.findings.filter((f: any) => f.rule === "off-system-component");
		expect(offSystem.map((f: any) => f.nodeId)).toEqual(["99:2"]);
		expect(r.componentsUsed.map((u: any) => [u.key, u.inAllowedLibraries])).toEqual([["ALLOWED-TAG", true], ["FOREIGN-TAG", false]]);
	});

	it("nor does an off-library one placed first get the allowed one flagged", async () => {
		const lib = library();
		const screen = screenOf(instantiate(lib.foreignTag, "99:1"), instantiate(lib.allowedTag, "99:2"), instantiate(lib.allowedTag, "99:3"));
		const r = await tool(lib, screen, ["ALLOWED-TAG"])({ libraryFileKeys: ["LIB"] });
		const [finding, ...rest] = r.findings.filter((f: any) => f.rule === "off-system-component");
		expect(rest).toEqual([]);
		expect(finding.nodeIds).toEqual(["99:1"]);
		expect(finding.message).toBe('"Tag" (1×) isn\'t from the allowed libraries.');
	});

	it("the off-system finding says when it lists only the first five ids", async () => {
		const lib = library();
		const six = Array.from({ length: 6 }, (_, i) => instantiate(lib.foreignTag, `99:${i + 1}`));
		const r = await tool(lib, screenOf(...six), ["key-30:1"])({ libraryFileKeys: ["LIB"] });
		const [finding] = r.findings.filter((f: any) => f.rule === "off-system-component");
		expect(finding.message).toBe('"Tag" (6×) isn\'t from the allowed libraries. The first 5 ids are listed.');
		expect(finding.nodeIds).toHaveLength(5);
		expect(finding.moreNodeIds).toBe(1);
	});

	it("the scoring text says what componentsUsed counts and that layout is not checked", async () => {
		const lib = library();
		const r = await tool(lib, screenOf(memberRow(lib, "100:1")), [])();
		expect(r.scoring).toContain("swappedIn those put inside another instance by a swap or a slot: not counted as instances, though a frame named after a component counts them as holding it.");
		expect(r.scoring).toContain("Layout (wrapping, overlap, clipping) is not checked: look at a screenshot.");
		expect(r.score).toBe(100);
	});
});
