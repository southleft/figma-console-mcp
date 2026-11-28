/**
 * Figma data for Code Connect (spec §4.8): component contexts for generate and
 * lint, instance captures for the map tool and the renderer, and component
 * inventories for audit, from either the Desktop Bridge (any plan, published or
 * not) or the REST API (when the file isn't open in Figma).
 *
 * Everything that comes back from the plugin or REST is treated as untrusted
 * JSON: it is re-read field by field with type checks and size caps, so a
 * strange document can't put unexpected shapes into the rest of the pipeline.
 */

import { CcError, type CcErrorCode } from "./errors.js";
import {
	buildContextScript,
	buildInventoryScript,
	buildKeyLookupScript,
	buildMapScript,
	SCRIPT_TIMEOUTS,
} from "./figma-scripts.js";
import { normalizeNodeId, parseFigmaNodeUrl } from "./figma-url.js";
import { LIMITS } from "./limits.js";
import {
	type LibraryResolution,
	type MainRef,
	resolveLibraryLocations,
} from "./resolve-library.js";
import type {
	CapturedInstance,
	DrivenField,
	FigmaComponentContext,
	FigmaDescendant,
	FigmaProp,
	FigmaPropType,
} from "./types.js";

// ---------------------------------------------------------------------------
// Ports to the rest of the server (structural, so tests can pass fakes)
// ---------------------------------------------------------------------------

export interface BridgeConnector {
	executeCodeViaUI(
		code: string,
		timeoutMs?: number,
		fileKey?: string,
	): Promise<unknown>;
}

export interface CcFigmaApi {
	getNodes(
		fileKey: string,
		nodeIds: string[],
		options?: { depth?: number },
	): Promise<unknown>;
	getComponentByKey(key: string): Promise<unknown>;
	getComponentSetByKey(key: string): Promise<unknown>;
	getComponents(fileKey: string): Promise<unknown>;
	getComponentSets(fileKey: string): Promise<unknown>;
}

export interface ConnectedFile {
	fileKey: string | null;
	fileName?: string;
	isActive?: boolean;
}

export interface FigmaDeps {
	getDesktopConnector?: () => Promise<BridgeConnector>;
	getFigmaAPI?: () => Promise<CcFigmaApi>;
	/** Local Mode: files with an open Desktop Bridge. Absent in Cloud Mode. */
	getConnectedFiles?: () => ConnectedFile[];
	/** Cloud Mode: error hints name the paired plugin and the OAuth sign-in, not FIGMA_ACCESS_TOKEN. */
	isRemoteMode?: boolean;
}

export type FigmaSource = "auto" | "bridge" | "rest";

// ---------------------------------------------------------------------------
// Untrusted JSON readers
// ---------------------------------------------------------------------------

type Obj = Record<string, unknown>;

function obj(v: unknown): Obj | undefined {
	return v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : undefined;
}
function arr(v: unknown): unknown[] {
	return Array.isArray(v) ? v : [];
}
function str(v: unknown, max = 512): string | undefined {
	return typeof v === "string" ? v.slice(0, max) : undefined;
}
function bool(v: unknown): boolean {
	return v === true;
}
const PROP_TYPES = new Set<FigmaPropType>([
	"VARIANT",
	"BOOLEAN",
	"TEXT",
	"INSTANCE_SWAP",
	"SLOT",
]);
const DRIVEN_FIELDS = new Set<DrivenField>([
	"visible",
	"characters",
	"mainComponent",
	"slotContentId",
]);
function propType(v: unknown): FigmaPropType | undefined {
	return typeof v === "string" && PROP_TYPES.has(v as FigmaPropType)
		? (v as FigmaPropType)
		: undefined;
}
function propValue(v: unknown): string | boolean {
	if (typeof v === "boolean") return v;
	if (typeof v === "string") return v.slice(0, 4096);
	if (typeof v === "number") return String(v);
	return "";
}
/** Mirrors the CLI: property names are used without their "#12:3" suffix. */
export function basePropName(name: string): string {
	return String(name).replace(/#[0-9]+:[0-9]+$/, "");
}
function strList(v: unknown, maxItems: number, maxLen = 256): string[] {
	const out: string[] = [];
	for (const x of arr(v)) {
		if (out.length >= maxItems) break;
		if (typeof x === "string") out.push(x.slice(0, maxLen));
	}
	return out;
}

function readFigmaProp(v: unknown): FigmaProp | undefined {
	const o = obj(v);
	if (!o) return undefined;
	const name = str(o.name);
	const type = propType(o.type);
	if (!name || !type) return undefined;
	const p: FigmaProp = {
		name,
		base: str(o.base) ?? basePropName(name),
		type,
		defaultValue: propValue(o.defaultValue),
	};
	if (type === "VARIANT" && Array.isArray(o.options))
		p.options = strList(o.options, 500);
	const pv = arr(o.preferredValues)
		.map(obj)
		.filter((x): x is Obj => !!x)
		.slice(0, 50)
		.map((x) => ({
			type: (x.type === "COMPONENT_SET" ? "COMPONENT_SET" : "COMPONENT") as
				| "COMPONENT"
				| "COMPONENT_SET",
			key: str(x.key, 128) ?? "",
		}));
	if (pv.length) p.preferredValues = pv;
	const desc = str(o.description, 200);
	if (desc) p.description = desc;
	const drives = arr(o.drives)
		.map(obj)
		.filter((x): x is Obj => !!x)
		.slice(0, 20)
		.flatMap((x) => {
			const field = x.field;
			if (
				typeof field !== "string" ||
				!DRIVEN_FIELDS.has(field as DrivenField)
			)
				return [];
			return [
				{
					field: field as DrivenField,
					layerPath: strList(x.layerPath, 64),
					layerType: str(x.layerType, 32) ?? "OTHER",
				},
			];
		});
	if (drives.length) p.drives = drives;
	return p;
}

function readBoundTo(v: unknown): Partial<Record<DrivenField, string>> {
	const out: Partial<Record<DrivenField, string>> = {};
	const o = obj(v);
	if (!o) return out;
	for (const f of DRIVEN_FIELDS) {
		const s = str(o[f]);
		if (s) out[f] = basePropName(s);
	}
	return out;
}

const DESC_TYPES = new Set(["INSTANCE", "TEXT", "SLOT", "FRAME", "GROUP"]);

function readDescendant(v: unknown): FigmaDescendant | undefined {
	const o = obj(v);
	if (!o) return undefined;
	const name = str(o.name);
	if (name === undefined) return undefined;
	const t = str(o.type, 32) ?? "OTHER";
	const d: FigmaDescendant = {
		path: strList(o.path, 64),
		name,
		depth: typeof o.depth === "number" ? o.depth : 1,
		type: (DESC_TYPES.has(t) ? t : "OTHER") as FigmaDescendant["type"],
	};
	const bound = readBoundTo(o.boundTo);
	if (Object.keys(bound).length) d.boundTo = bound;
	const mc = obj(o.mainComponent);
	if (mc && typeof mc.id === "string") {
		d.mainComponent = {
			id: mc.id.slice(0, 128),
			name: str(mc.name) ?? "",
			key: str(mc.key, 128) ?? "",
			remote: bool(mc.remote),
		};
		const setId = str(mc.setId, 128);
		if (setId) d.mainComponent.setId = setId;
		const setName = str(mc.setName);
		if (setName !== undefined) d.mainComponent.setName = setName;
		const setKey = str(mc.setKey, 128);
		if (setKey !== undefined) d.mainComponent.setKey = setKey;
	}
	if (bool(o.isExposedInstance)) d.isExposedInstance = true;
	const chars = str(o.characters, 80);
	if (chars !== undefined) d.characters = chars;
	const exposed = arr(o.exposedProps)
		.map(readFigmaProp)
		.filter((p): p is FigmaProp => !!p);
	if (exposed.length) d.exposedProps = exposed;
	return d;
}

function readPublishStatus(v: unknown): FigmaComponentContext["publishStatus"] {
	return v === "UNPUBLISHED" || v === "CURRENT" || v === "CHANGED"
		? v
		: "unknown";
}

function readContext(
	v: unknown,
	fileKey: string | null,
	fileName: string | undefined,
	resolvedFrom: FigmaComponentContext["resolvedFrom"],
	source: "bridge" | "rest",
): FigmaComponentContext | undefined {
	const o = obj(v);
	if (!o || typeof o.nodeId !== "string") return undefined;
	const type = o.type === "COMPONENT_SET" ? "COMPONENT_SET" : "COMPONENT";
	const ctx: FigmaComponentContext = {
		fileKey,
		nodeId: o.nodeId.slice(0, 128),
		type,
		name: str(o.name) ?? "",
		key: str(o.key, 128) ?? "",
		remote: bool(o.remote),
		publishStatus: readPublishStatus(o.publishStatus),
		properties: arr(o.properties)
			.map(readFigmaProp)
			.filter((p): p is FigmaProp => !!p)
			.slice(0, 500),
		variantCount: typeof o.variantCount === "number" ? o.variantCount : 1,
		descendants: arr(o.descendants)
			.map(readDescendant)
			.filter((d): d is FigmaDescendant => !!d)
			.slice(0, LIMITS.contextMaxDescendants),
		descendantsTruncated: bool(o.descendantsTruncated),
		layerNames: strList(o.layerNames, LIMITS.contextMaxLayerNames),
		resolvedFrom,
		source,
	};
	if (fileName !== undefined) ctx.fileName = fileName;
	const desc = str(o.description, 500);
	if (desc) ctx.description = desc;
	if (bool(o.layerNamesTruncated)) ctx.layerNamesTruncated = true;
	const dv = obj(o.defaultVariant);
	if (dv && typeof dv.id === "string") {
		const values: Record<string, string> = {};
		const vo = obj(dv.values);
		if (vo)
			for (const [k, val] of Object.entries(vo))
				if (typeof val === "string") values[k.slice(0, 256)] = val.slice(0, 256);
		ctx.defaultVariant = { id: dv.id, name: str(dv.name) ?? "", values };
	}
	const partial = str(o.partial, 500);
	if (partial) ctx.partial = partial;
	return ctx;
}

// ---------------------------------------------------------------------------
// Bridge calls
// ---------------------------------------------------------------------------

/**
 * Run a plugin script and unwrap the `{ success, result, error }` envelope. A
 * script-level `{ error }` inside a successful envelope is a CC_SCRIPT_ERROR.
 */
export async function runBridgeScript(
	connector: BridgeConnector,
	code: string,
	timeoutMs: number,
	fileKey?: string,
): Promise<unknown> {
	let r: unknown;
	try {
		r = await connector.executeCodeViaUI(code, timeoutMs, fileKey);
	} catch (e) {
		throw new CcError(
			"CC_BRIDGE_FAILED",
			(e instanceof Error ? e.message : String(e)).slice(0, 500),
		);
	}
	const env = obj(r);
	if (!env || env.success !== true) {
		throw new CcError(
			"CC_BRIDGE_FAILED",
			str(env?.error, 500) ?? "The Desktop Bridge didn't return a result.",
		);
	}
	const data = env.result;
	const d = obj(data);
	if (d && "error" in d && d.error) {
		throw new CcError("CC_SCRIPT_ERROR", String(d.error).slice(0, 500));
	}
	return data;
}

function throwIfAborted(signal?: AbortSignal): void {
	if (signal?.aborted) {
		throw new CcError("CC_CLI_CANCELLED", "The operation was cancelled.");
	}
}

// ---------------------------------------------------------------------------
// Context results
// ---------------------------------------------------------------------------

export interface ContextTargetResult {
	/** Requested node id (colon form), or null for "the selection". */
	requested: string | null;
	ok: boolean;
	error?: { code: CcErrorCode; message: string };
	context?: FigmaComponentContext;
	node?: { id: string; type: string; name: string };
	main?: { id: string; key: string; remote: boolean; name: string } | null;
	setKey?: string | null;
	/** A remote main without a parent: may be a variant, resolve through the library. */
	maybeVariant?: boolean;
	/** Where the `// url=` should point. */
	library?: {
		fileKey: string;
		nodeId: string;
		by: "same-file" | "connected-library" | "rest" | "url";
	};
}

export interface FigmaContextBatch {
	source: "bridge" | "rest";
	fileKey: string | null;
	fileName?: string;
	results: ContextTargetResult[];
}

function errorCode(v: unknown, fallback: CcErrorCode): CcErrorCode {
	return v === "CC_NODE_NOT_FOUND" || v === "CC_NODE_NOT_COMPONENT"
		? v
		: fallback;
}

function readFrom(v: unknown): FigmaComponentContext["resolvedFrom"] {
	return v === "set" || v === "variant" || v === "instance" ? v : "component";
}

export function readContextBatch(
	raw: unknown,
	source: "bridge" | "rest",
): FigmaContextBatch {
	const o = obj(raw) ?? {};
	const fileKey = str(o.fileKey, 128) ?? null;
	const fileName = str(o.fileName);
	const results: ContextTargetResult[] = [];
	for (const item of arr(o.results)) {
		const r = obj(item);
		if (!r) continue;
		const requested = str(r.requested, 128) ?? null;
		const node = obj(r.node);
		const res: ContextTargetResult = { requested, ok: false };
		if (node && typeof node.id === "string") {
			res.node = {
				id: node.id,
				type: str(node.type, 32) ?? "",
				name: str(node.name) ?? "",
			};
		}
		if (r.ok !== true) {
			res.error = {
				code: errorCode(r.code, "CC_NODE_NOT_FOUND"),
				message: str(r.error, 500) ?? "The node couldn't be read.",
			};
			results.push(res);
			continue;
		}
		const ctx = readContext(
			r.component,
			fileKey,
			fileName,
			readFrom(r.resolvedFrom),
			source,
		);
		if (!ctx) {
			res.error = {
				code: "CC_SCRIPT_ERROR",
				message: "The plugin returned an unreadable component description.",
			};
			results.push(res);
			continue;
		}
		res.ok = true;
		res.context = ctx;
		const m = obj(r.main);
		res.main =
			m && typeof m.id === "string"
				? {
						id: m.id,
						key: str(m.key, 128) ?? "",
						remote: bool(m.remote),
						name: str(m.name) ?? "",
					}
				: null;
		res.setKey = str(r.setKey, 128) ?? null;
		if (bool(r.maybeVariant)) res.maybeVariant = true;
		results.push(res);
	}
	return { source, fileKey, fileName, results };
}

/** Component contexts for up to 25 ids (null = selection) through the bridge. */
export async function bridgeContext(
	connector: BridgeConnector,
	ids: Array<string | null>,
	opts: {
		fileKey?: string;
		wantPublishStatus?: boolean;
		publishTimeoutMs?: number;
	} = {},
): Promise<FigmaContextBatch> {
	if (ids.length > LIMITS.generateTargets) {
		throw new CcError(
			"CC_INPUT_TOO_LARGE",
			`At most ${LIMITS.generateTargets} components per call.`,
		);
	}
	const code = buildContextScript({
		ids,
		wantPublishStatus: opts.wantPublishStatus,
		publishTimeoutMs: opts.publishTimeoutMs,
	});
	const raw = await runBridgeScript(
		connector,
		code,
		SCRIPT_TIMEOUTS.context(ids.length),
		opts.fileKey,
	);
	return readContextBatch(raw, "bridge");
}

// ---------------------------------------------------------------------------
// REST context provider
// ---------------------------------------------------------------------------

interface RestEntry {
	document: Obj;
	components: Obj;
	componentSets: Obj;
}

function restError(e: unknown, what: string): CcError {
	const status = (e as { status?: unknown })?.status;
	const message = e instanceof Error ? e.message : String(e);
	if (status === 403 || /\(403\)/.test(message)) {
		return new CcError(
			"CC_REST_FORBIDDEN",
			`Reading ${what} over REST was refused (403).`,
			"The token needs file_content:read (and library_assets:read for library lookups), or open the file in Figma with the Desktop Bridge.",
		);
	}
	if (status === 404 || /\(404\)/.test(message)) {
		return new CcError(
			"CC_NODE_NOT_FOUND",
			`${what} wasn't found over REST (404). Check the file key, or that the token's account can open the file.`,
		);
	}
	// REST was available and failed, so the token isn't the remedy (and Cloud has
	// none to set): a hint that holds in both modes.
	return new CcError(
		"CC_NOT_CONNECTED",
		`Reading ${what} over REST failed: ${message.slice(0, 300)}`,
		"Try again, or open the file in Figma with the Desktop Bridge plugin to read it from there.",
	);
}

async function fetchNodes(
	api: CcFigmaApi,
	fileKey: string,
	ids: string[],
	depth?: number,
): Promise<{ name?: string; entries: Map<string, RestEntry | null> }> {
	const entries = new Map<string, RestEntry | null>();
	let name: string | undefined;
	for (let i = 0; i < ids.length; i += 50) {
		const chunk = ids.slice(i, i + 50);
		let resp: unknown;
		try {
			resp = await api.getNodes(
				fileKey,
				chunk,
				depth === undefined ? undefined : { depth },
			);
		} catch (e) {
			throw restError(e, `file ${fileKey}`);
		}
		const r = obj(resp) ?? {};
		name = name ?? str(r.name);
		const nodes = obj(r.nodes) ?? {};
		for (const id of chunk) {
			const n = obj(nodes[id]);
			const doc = obj(n?.document);
			entries.set(
				id,
				n && doc
					? {
							document: doc,
							components: obj(n.components) ?? {},
							componentSets: obj(n.componentSets) ?? {},
						}
					: null,
			);
		}
	}
	return { name, entries };
}

function restChildren(n: Obj): Obj[] {
	return arr(n.children)
		.map(obj)
		.filter((c): c is Obj => !!c);
}

function restRefs(n: Obj): Partial<Record<DrivenField, string>> {
	const out: Partial<Record<DrivenField, string>> = {};
	const r = obj(n.componentPropertyReferences);
	if (!r) return out;
	for (const f of DRIVEN_FIELDS) {
		const s = str(r[f]);
		if (s) out[f] = s;
	}
	return out;
}

function restPropsFromDefs(defs: Obj): FigmaProp[] {
	const props: FigmaProp[] = [];
	for (const [name, raw] of Object.entries(defs)) {
		const d = obj(raw);
		const type = propType(d?.type);
		if (!d || !type) continue;
		const p: FigmaProp = {
			name,
			base: basePropName(name),
			type,
			defaultValue: propValue(d.defaultValue),
		};
		if (type === "VARIANT") p.options = strList(d.variantOptions, 500);
		const pv = arr(d.preferredValues)
			.map(obj)
			.filter((x): x is Obj => !!x)
			.slice(0, 50)
			.map((x) => ({
				type: (x.type === "COMPONENT_SET" ? "COMPONENT_SET" : "COMPONENT") as
					| "COMPONENT"
					| "COMPONENT_SET",
				key: str(x.key, 128) ?? "",
			}));
		if (pv.length) p.preferredValues = pv;
		props.push(p);
	}
	return props;
}

function restInstanceProps(n: Obj): Record<
	string,
	{ type: FigmaPropType; value: string | boolean }
> {
	const out: Record<string, { type: FigmaPropType; value: string | boolean }> =
		{};
	const cp = obj(n.componentProperties);
	if (!cp) return out;
	for (const [k, raw] of Object.entries(cp)) {
		const v = obj(raw);
		const type = propType(v?.type);
		if (!v || !type) continue;
		out[basePropName(k)] = { type, value: propValue(v.value) };
	}
	return out;
}

/** "Size=Large, State=Default" → { Size: "Large", State: "Default" } */
export function parseVariantName(name: string): Record<string, string> {
	const out: Record<string, string> = {};
	for (const part of name.split(",")) {
		const eq = part.indexOf("=");
		if (eq <= 0) continue;
		out[part.slice(0, eq).trim()] = part.slice(eq + 1).trim();
	}
	return out;
}

/** The variant Figma shows first: top-most, then left-most (REST has no defaultVariant). */
function restDefaultVariant(set: Obj): Obj | undefined {
	const variants = restChildren(set).filter((c) => c.type === "COMPONENT");
	let best: Obj | undefined;
	let bestKey: [number, number] = [Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY];
	for (const v of variants) {
		const box = obj(v.absoluteBoundingBox);
		const y = typeof box?.y === "number" ? box.y : 0;
		const x = typeof box?.x === "number" ? box.x : 0;
		if (!best || y < bestKey[0] || (y === bestKey[0] && x < bestKey[1])) {
			best = v;
			bestKey = [y, x];
		}
	}
	return best;
}

function restMainInfo(
	componentId: string,
	entry: RestEntry,
): FigmaDescendant["mainComponent"] | undefined {
	const meta = obj(entry.components[componentId]);
	if (!meta) return undefined;
	const info: NonNullable<FigmaDescendant["mainComponent"]> = {
		id: componentId,
		name: str(meta.name) ?? "",
		key: str(meta.key, 128) ?? "",
		remote: bool(meta.remote),
	};
	const setId = str(meta.componentSetId, 128);
	if (setId) {
		info.setId = setId;
		const set = obj(entry.componentSets[setId]);
		info.setName = str(set?.name) ?? "";
		info.setKey = str(set?.key, 128) ?? "";
	}
	return info;
}

function contextFromRestDoc(
	top: Obj,
	entry: RestEntry,
	fileKey: string,
	fileName: string | undefined,
	resolvedFrom: FigmaComponentContext["resolvedFrom"],
): FigmaComponentContext {
	const id = str(top.id, 128) ?? "";
	const isSet = top.type === "COMPONENT_SET";
	const properties = restPropsFromDefs(obj(top.componentPropertyDefinitions) ?? {});
	const byName = new Map(properties.map((p) => [p.name, p]));
	const sample = isSet ? (restDefaultVariant(top) ?? top) : top;
	const descendants: FigmaDescendant[] = [];
	let truncated = false;
	let visited = 0;
	const queue: Array<{ node: Obj; path: string[]; depth: number }> =
		restChildren(sample).map((c) => ({ node: c, path: [], depth: 1 }));
	for (let head = 0; head < queue.length; head++) {
		const { node: n, path, depth } = queue[head];
		if (++visited > LIMITS.contextMaxVisit) {
			truncated = true;
			break;
		}
		const t = str(n.type, 32) ?? "OTHER";
		const name = str(n.name) ?? "";
		const refs = restRefs(n);
		if (t === "SLOT" && !refs.slotContentId) {
			const sp = properties.find((p) => p.type === "SLOT" && p.base === name);
			if (sp) refs.slotContentId = sp.name;
		}
		const fields = Object.keys(refs) as DrivenField[];
		const layerPath = [...path, name];
		for (const f of fields) {
			const full = refs[f] as string;
			const p =
				byName.get(full) ??
				properties.find((x) => x.base === basePropName(full));
			if (!p) continue;
			p.drives = p.drives ?? [];
			if (p.drives.length < 20)
				p.drives.push({ field: f, layerPath, layerType: t });
		}
		const record =
			t === "INSTANCE" ||
			t === "TEXT" ||
			t === "SLOT" ||
			((t === "FRAME" || t === "GROUP") && fields.length > 0);
		if (record) {
			if (descendants.length >= LIMITS.contextMaxDescendants) truncated = true;
			else {
				const d: FigmaDescendant = {
					path,
					name,
					depth,
					type: (DESC_TYPES.has(t) ? t : "OTHER") as FigmaDescendant["type"],
				};
				if (fields.length) {
					d.boundTo = {};
					for (const f of fields) d.boundTo[f] = basePropName(refs[f] as string);
				}
				if (t === "TEXT") {
					const chars = str(n.characters, 80);
					if (chars !== undefined) d.characters = chars;
				}
				if (t === "INSTANCE") {
					const cid = str(n.componentId, 128);
					const mi = cid ? restMainInfo(cid, entry) : undefined;
					if (mi) d.mainComponent = mi;
					if (bool(n.isExposedInstance)) {
						d.isExposedInstance = true;
						d.exposedProps = Object.entries(obj(n.componentProperties) ?? {}).flatMap(
							([full, raw]) => {
								const v = obj(raw);
								const type = propType(v?.type);
								return v && type
									? [{ name: full, base: basePropName(full), type, defaultValue: propValue(v.value) }]
									: [];
							},
						);
					}
				}
				descendants.push(d);
			}
		}
		if (t !== "INSTANCE" && t !== "SLOT")
			for (const c of restChildren(n))
				queue.push({ node: c, path: layerPath, depth: depth + 1 });
	}
	const names = new Set<string>();
	let namesTruncated = false;
	let lv = 0;
	const stack: Obj[] = [];
	for (const v of isSet ? restChildren(top) : [top])
		stack.push(...restChildren(v));
	while (stack.length) {
		const n = stack.pop() as Obj;
		if (++lv > LIMITS.contextMaxVisit || names.size >= LIMITS.contextMaxLayerNames) {
			namesTruncated = true;
			break;
		}
		names.add(str(n.name) ?? "");
		stack.push(...restChildren(n));
	}
	const keyMeta = obj(isSet ? entry.componentSets[id] : entry.components[id]);
	const variants = isSet
		? restChildren(top).filter((c) => c.type === "COMPONENT")
		: [top];
	const ctx: FigmaComponentContext = {
		fileKey,
		nodeId: id,
		type: isSet ? "COMPONENT_SET" : "COMPONENT",
		name: str(top.name) ?? "",
		key: str(keyMeta?.key, 128) ?? "",
		remote: false,
		publishStatus: "unknown",
		properties,
		variantCount: variants.length,
		descendants,
		descendantsTruncated: truncated,
		layerNames: [...names],
		resolvedFrom,
		source: "rest",
	};
	if (namesTruncated) ctx.layerNamesTruncated = true;
	if (fileName !== undefined) ctx.fileName = fileName;
	const desc = str(top.description, 500) ?? str(keyMeta?.description, 500);
	if (desc) ctx.description = desc;
	if (isSet && sample !== top) {
		const sname = str(sample.name) ?? "";
		ctx.defaultVariant = {
			id: str(sample.id, 128) ?? "",
			name: sname,
			values: parseVariantName(sname),
		};
	}
	return ctx;
}

/**
 * Component contexts over REST. A variant id resolves to its set and a local
 * instance to its main (set); a remote instance comes back with `main.remote`
 * and instance values only, for the caller to resolve through the library.
 */
export async function restContext(
	api: CcFigmaApi,
	fileKey: string,
	nodeIds: string[],
): Promise<FigmaContextBatch> {
	const ids = nodeIds.map((id) => normalizeNodeId(id) ?? id);
	const first = await fetchNodes(api, fileKey, ids);
	const results: ContextTargetResult[] = ids.map((id) => ({
		requested: id,
		ok: false,
	}));
	const pending: Array<{
		index: number;
		topId: string;
		from: FigmaComponentContext["resolvedFrom"];
		main: ContextTargetResult["main"];
	}> = [];
	ids.forEach((id, index) => {
		const entry = first.entries.get(id);
		const res = results[index];
		if (!entry) {
			res.error = {
				code: "CC_NODE_NOT_FOUND",
				message: `Node ${id} wasn't found in ${first.name ?? fileKey}.`,
			};
			return;
		}
		const doc = entry.document;
		const t = str(doc.type, 32) ?? "";
		res.node = { id, type: t, name: str(doc.name) ?? "" };
		if (t === "COMPONENT_SET") {
			pending.push({ index, topId: id, from: "set", main: null });
			return;
		}
		if (t === "COMPONENT") {
			const meta = obj(entry.components[id]);
			const setId = str(meta?.componentSetId, 128);
			const main = {
				id,
				key: str(meta?.key, 128) ?? "",
				remote: false,
				name: str(doc.name) ?? "",
			};
			if (setId) pending.push({ index, topId: setId, from: "variant", main });
			else pending.push({ index, topId: id, from: "component", main });
			return;
		}
		if (t === "INSTANCE") {
			const cid = str(doc.componentId, 128) ?? "";
			const meta = obj(entry.components[cid]);
			const setId = str(meta?.componentSetId, 128);
			const main = {
				id: cid,
				key: str(meta?.key, 128) ?? "",
				remote: bool(meta?.remote),
				name: str(meta?.name) ?? "",
			};
			if (main.remote) {
				// The library isn't this file: report the instance's values and let
				// the caller resolve the library location and refetch there.
				const set = setId ? obj(entry.componentSets[setId]) : undefined;
				const props = restInstanceProps(doc);
				res.ok = true;
				res.main = main;
				res.setKey = str(set?.key, 128) ?? null;
				res.maybeVariant = !setId;
				res.context = {
					fileKey,
					fileName: first.name,
					nodeId: setId ?? cid,
					type: setId ? "COMPONENT_SET" : "COMPONENT",
					name: str(set?.name) ?? main.name,
					key: str(set?.key, 128) ?? main.key,
					remote: true,
					publishStatus: "unknown",
					properties: Object.entries(props).map(([base, v]) => ({
						name: base,
						base,
						type: v.type,
						defaultValue: v.value,
					})),
					variantCount: 1,
					descendants: [],
					descendantsTruncated: false,
					layerNames: [],
					resolvedFrom: "instance",
					source: "rest",
					partial:
						"Values come from the instance; the component lives in a library file. Resolve through the library file for options and defaults.",
				};
				return;
			}
			pending.push({ index, topId: setId ?? cid, from: "instance", main });
			return;
		}
		res.error = {
			code: "CC_NODE_NOT_COMPONENT",
			message: `Node ${id} is a ${t}. Pass a component, component set, variant, or an instance of one.`,
		};
	});
	const needFetch = [
		...new Set(
			pending.map((p) => p.topId).filter((topId) => !first.entries.get(topId)),
		),
	];
	const second = needFetch.length
		? await fetchNodes(api, fileKey, needFetch)
		: { entries: new Map<string, RestEntry | null>() };
	for (const p of pending) {
		const entry = first.entries.get(p.topId) ?? second.entries.get(p.topId);
		const res = results[p.index];
		if (!entry) {
			res.error = {
				code: "CC_NODE_NOT_FOUND",
				message: `Node ${p.topId} wasn't found in ${first.name ?? fileKey}.`,
			};
			continue;
		}
		res.ok = true;
		res.context = contextFromRestDoc(
			entry.document,
			entry,
			fileKey,
			first.name,
			p.from,
		);
		res.main = p.main;
		res.setKey =
			res.context.type === "COMPONENT_SET" ? res.context.key || null : null;
	}
	return { source: "rest", fileKey, fileName: first.name, results };
}

// ---------------------------------------------------------------------------
// Map captures
// ---------------------------------------------------------------------------

export interface MapCaptures {
	source: "bridge" | "rest";
	fileKey: string | null;
	fileName: string;
	instances: CapturedInstance[];
	truncated: boolean;
	notes: string[];
}

function readCapture(v: unknown, depth: number): CapturedInstance | undefined {
	const o = obj(v);
	if (!o || typeof o.id !== "string" || depth > LIMITS.mapNestedDepth + 1)
		return undefined;
	const main = obj(o.main);
	const set = obj(main?.set);
	const props: CapturedInstance["props"] = {};
	const po = obj(o.props);
	if (po) {
		for (const [k, raw] of Object.entries(po)) {
			const pv = obj(raw);
			const type = propType(pv?.type);
			if (!pv || !type) continue;
			props[k.slice(0, 256)] = { type, value: propValue(pv.value) };
		}
	}
	const c: CapturedInstance = {
		id: o.id.slice(0, 128),
		name: str(o.name) ?? "",
		path: strList(o.path, 64),
		visible: o.visible !== false,
		kind: o.kind === "component" ? "component" : "instance",
		main:
			main && typeof main.id === "string"
				? {
						id: main.id,
						name: str(main.name) ?? "",
						key: str(main.key, 128) ?? "",
						remote: bool(main.remote),
						set:
							set && typeof set.id === "string"
								? {
										id: set.id,
										name: str(set.name) ?? "",
										key: str(set.key, 128) ?? "",
									}
								: null,
					}
				: null,
		props,
		refs: readBoundTo(o.refs),
		nested: arr(o.nested)
			.slice(0, LIMITS.mapNestedPerInstance)
			.map((n) => readCapture(n, depth + 1))
			.filter((n): n is CapturedInstance => !!n),
		texts: arr(o.texts)
			.slice(0, LIMITS.mapMaxTexts)
			.map(obj)
			.filter((t): t is Obj => !!t)
			.map((t) => ({
				name: str(t.name) ?? "",
				path: strList(t.path, 64),
				characters: str(t.characters, LIMITS.mapTextChars) ?? "",
			})),
		slots: arr(o.slots)
			.slice(0, 50)
			.map(obj)
			.filter((s): s is Obj => !!s)
			.map((s) => ({
				name: str(s.name) ?? "",
				prop: str(s.prop) ?? str(s.name) ?? "",
				children: arr(s.children)
					.slice(0, LIMITS.mapNestedPerInstance)
					.map((n) => readCapture(n, depth + 1))
					.filter((n): n is CapturedInstance => !!n),
			})),
	};
	if (bool(o.truncated)) c.truncated = true;
	return c;
}

export function readMapResult(raw: unknown, source: "bridge" | "rest"): MapCaptures {
	const o = obj(raw) ?? {};
	return {
		source,
		fileKey: str(o.fileKey, 128) ?? null,
		fileName: str(o.fileName) ?? "",
		instances: arr(o.instances)
			.slice(0, LIMITS.mapMaxInstances)
			.map((i) => readCapture(i, 0))
			.filter((i): i is CapturedInstance => !!i),
		truncated: bool(o.truncated),
		notes: [],
	};
}

export async function bridgeMap(
	connector: BridgeConnector,
	opts: {
		ids: string[] | null;
		maxInstances: number;
		includeNested: boolean;
		fileKey?: string;
	},
): Promise<MapCaptures> {
	const code = buildMapScript({
		ids: opts.ids,
		maxInstances: Math.min(opts.maxInstances, LIMITS.mapMaxInstances),
		includeNested: opts.includeNested,
	});
	const raw = await runBridgeScript(
		connector,
		code,
		SCRIPT_TIMEOUTS.map,
		opts.fileKey,
	);
	return readMapResult(raw, "bridge");
}

/**
 * Map captures over REST: one getNodes call (depth 12), walked with the map
 * script's rules. Captures cut off by the depth limit are flagged.
 */
export async function restMap(
	api: CcFigmaApi,
	fileKey: string,
	nodeId: string,
	opts: { maxInstances: number; includeNested: boolean },
): Promise<MapCaptures> {
	const id = normalizeNodeId(nodeId) ?? nodeId;
	const { name, entries } = await fetchNodes(
		api,
		fileKey,
		[id],
		LIMITS.mapRestDepth,
	);
	const entry = entries.get(id);
	if (!entry) {
		throw new CcError(
			"CC_NODE_NOT_FOUND",
			`Node ${id} wasn't found in ${name ?? fileKey}.`,
		);
	}
	let visits = 0;
	let truncated = false;
	let depthHit = false;
	const over = () => ++visits > LIMITS.mapRestMaxNodes;
	const maxInstances = Math.min(opts.maxInstances, LIMITS.mapMaxInstances);
	// Absolute depth below the requested node; children at the limit are absent.
	const atLimit = (n: Obj, abs: number) =>
		abs >= LIMITS.mapRestDepth && !Array.isArray(n.children);

	const mainRef = (componentId: string | undefined): CapturedInstance["main"] => {
		if (!componentId) return null;
		const mi = restMainInfo(componentId, entry);
		if (!mi) return null;
		return {
			id: mi.id,
			name: mi.name,
			key: mi.key,
			remote: mi.remote,
			set: mi.setId
				? { id: mi.setId, name: mi.setName ?? "", key: mi.setKey ?? "" }
				: null,
		};
	};

	const inner = (
		root: Obj,
		rootAbs: number,
		depth: number,
		props: CapturedInstance["props"],
		cap: CapturedInstance,
	) => {
		const nested: CapturedInstance[] = [];
		const texts: CapturedInstance["texts"] = [];
		const slots: CapturedInstance["slots"] = [];
		if (atLimit(root, rootAbs)) {
			cap.truncated = true;
			depthHit = true;
		}
		const queue = restChildren(root).map((c) => ({
			node: c,
			path: [] as string[],
			abs: rootAbs + 1,
		}));
		for (let head = 0; head < queue.length; head++) {
			const { node: n, path, abs } = queue[head];
			if (over()) {
				truncated = true;
				cap.truncated = true;
				break;
			}
			const t = n.type;
			const nm = str(n.name) ?? "";
			if (t === "INSTANCE") {
				if (depth < LIMITS.mapNestedDepth && nested.length < LIMITS.mapNestedPerInstance)
					nested.push(capture(n, abs, depth + 1, path));
				else cap.truncated = true;
				continue;
			}
			if (t === "TEXT") {
				if (texts.length < LIMITS.mapMaxTexts)
					texts.push({
						name: nm,
						path,
						characters: str(n.characters, LIMITS.mapTextChars) ?? "",
					});
				else cap.truncated = true;
			}
			if (t === "SLOT") {
				const refs = restRefs(n);
				const prop = refs.slotContentId
					? basePropName(refs.slotContentId)
					: props[nm]?.type === "SLOT"
						? nm
						: nm;
				const children: CapturedInstance[] = [];
				const sq = restChildren(n).map((c) => ({
					node: c,
					path: [...path, nm],
					abs: abs + 1,
				}));
				for (let sh = 0; sh < sq.length; sh++) {
					const s = sq[sh];
					if (over()) {
						truncated = true;
						break;
					}
					if (s.node.type === "INSTANCE") {
						if (depth < LIMITS.mapNestedDepth && children.length < LIMITS.mapNestedPerInstance)
							children.push(capture(s.node, s.abs, depth + 1, s.path));
						continue;
					}
					for (const c of restChildren(s.node))
						sq.push({ node: c, path: [...s.path, str(s.node.name) ?? ""], abs: s.abs + 1 });
				}
				slots.push({ name: nm, prop, children });
				continue;
			}
			if (atLimit(n, abs)) {
				cap.truncated = true;
				depthHit = true;
			}
			for (const c of restChildren(n))
				queue.push({ node: c, path: [...path, nm], abs: abs + 1 });
		}
		return { nested, texts, slots };
	};

	const capture = (
		n: Obj,
		abs: number,
		depth: number,
		path: string[],
	): CapturedInstance => {
		const props = restInstanceProps(n);
		const refs: CapturedInstance["refs"] = {};
		for (const [f, v] of Object.entries(restRefs(n)))
			refs[f as DrivenField] = basePropName(v as string);
		const c: CapturedInstance = {
			id: str(n.id, 128) ?? "",
			name: str(n.name) ?? "",
			path,
			visible: n.visible !== false,
			kind: "instance",
			main: mainRef(str(n.componentId, 128)),
			props,
			refs,
			nested: [],
			texts: [],
			slots: [],
		};
		const inn = inner(n, abs, depth, props, c);
		c.nested = inn.nested;
		c.texts = inn.texts;
		c.slots = inn.slots;
		return c;
	};

	// A variant root behaves like the bridge's virtualOf: its set is main.set and
	// the properties are the set's definitions with this variant's values. REST
	// puts componentPropertyDefinitions only on sets and standalone components,
	// so the set is fetched when the response didn't include it.
	let variantSet: { id: string; name: string; key: string; defs: Obj } | undefined;
	if (entry.document.type === "COMPONENT") {
		const setId = str(obj(entry.components[id])?.componentSetId, 128);
		if (setId) {
			const known = obj(entry.componentSets[setId]);
			variantSet = {
				id: setId,
				name: str(known?.name) ?? "",
				key: str(known?.key, 128) ?? "",
				defs: {},
			};
			try {
				const fetched = await fetchNodes(api, fileKey, [setId], 1);
				const se = fetched.entries.get(setId);
				if (se) {
					variantSet.name = str(se.document.name) ?? variantSet.name;
					variantSet.key = str(obj(se.componentSets[setId])?.key, 128) ?? variantSet.key;
					variantSet.defs = obj(se.document.componentPropertyDefinitions) ?? {};
				}
			} catch {
				// The set id alone is enough to find the Code Connect doc.
			}
		}
	}

	const virtual = (n: Obj): CapturedInstance => {
		const isSet = n.type === "COMPONENT_SET";
		const sample = isSet ? (restDefaultVariant(n) ?? n) : n;
		const defs = variantSet
			? variantSet.defs
			: (obj(n.componentPropertyDefinitions) ?? {});
		const vv = parseVariantName(str(sample.name) ?? "");
		const props: CapturedInstance["props"] = {};
		for (const p of restPropsFromDefs(defs)) {
			props[p.base] = {
				type: p.type,
				value:
					p.type === "VARIANT" && vv[p.name] !== undefined
						? vv[p.name]
						: p.defaultValue,
			};
		}
		const sid = str(sample.id, 128) ?? "";
		const meta = obj(entry.components[sid]);
		const setMeta = isSet ? obj(entry.componentSets[str(n.id, 128) ?? ""]) : undefined;
		const c: CapturedInstance = {
			id: str(n.id, 128) ?? "",
			name: str(n.name) ?? "",
			path: [],
			visible: true,
			kind: "component",
			main: {
				id: sid,
				name: str(sample.name) ?? "",
				key: str(meta?.key, 128) ?? "",
				remote: false,
				set: isSet
					? { id: str(n.id, 128) ?? "", name: str(n.name) ?? "", key: str(setMeta?.key, 128) ?? "" }
					: variantSet
						? { id: variantSet.id, name: variantSet.name, key: variantSet.key }
						: null,
			},
			props,
			refs: {},
			nested: [],
			texts: [],
			slots: [],
		};
		const inn = inner(sample, isSet ? 1 : 0, 0, props, c);
		c.nested = inn.nested;
		c.texts = inn.texts;
		c.slots = inn.slots;
		return c;
	};

	const instances: CapturedInstance[] = [];
	const root = entry.document;
	if (root.type === "COMPONENT_SET" || root.type === "COMPONENT") {
		instances.push(virtual(root));
	} else {
		const queue: Array<{ node: Obj; path: string[]; abs: number }> = [
			{ node: root, path: [], abs: 0 },
		];
		for (let head = 0; head < queue.length; head++) {
			const { node: n, path, abs } = queue[head];
			if (over()) {
				truncated = true;
				break;
			}
			if (n.type === "INSTANCE") {
				if (instances.length >= maxInstances) {
					truncated = true;
					break;
				}
				instances.push(capture(n, abs, 0, path));
				if (!opts.includeNested) continue;
			}
			if (atLimit(n, abs)) depthHit = true;
			const nm = str(n.name) ?? "";
			for (const c of restChildren(n))
				queue.push({
					node: c,
					path: abs === 0 && n === root ? [nm] : [...path, nm],
					abs: abs + 1,
				});
		}
	}
	const notes: string[] = [];
	if (depthHit) {
		truncated = true;
		notes.push(`REST depth ${LIMITS.mapRestDepth} reached; deeper layers weren't captured.`);
	}
	return {
		source: "rest",
		fileKey,
		fileName: name ?? "",
		instances,
		truncated,
		notes,
	};
}

// ---------------------------------------------------------------------------
// Inventory (audit)
// ---------------------------------------------------------------------------

export interface InventoryItem {
	id: string;
	type: "COMPONENT" | "COMPONENT_SET";
	name: string;
	key: string;
	page: string | null;
	description: string;
	private: boolean;
	propertyCount: number;
	publishStatus: FigmaComponentContext["publishStatus"];
}

export interface Inventory {
	source: "bridge" | "rest";
	fileKey: string | null;
	fileName: string;
	components: InventoryItem[];
	truncated: boolean;
	/** REST lists published components only. */
	publishedOnly: boolean;
	publishStatusComplete: boolean;
}

function readInventoryItem(v: unknown): InventoryItem | undefined {
	const o = obj(v);
	if (!o || typeof o.id !== "string") return undefined;
	return {
		id: o.id.slice(0, 128),
		type: o.type === "COMPONENT_SET" ? "COMPONENT_SET" : "COMPONENT",
		name: str(o.name) ?? "",
		key: str(o.key, 128) ?? "",
		page: str(o.page) ?? null,
		description: str(o.description, 200) ?? "",
		private: bool(o.private),
		propertyCount: typeof o.propertyCount === "number" ? o.propertyCount : 0,
		publishStatus: readPublishStatus(o.publishStatus),
	};
}

export async function bridgeInventory(
	connector: BridgeConnector,
	opts: {
		maxComponents: number;
		wantPublishStatus: boolean;
		publishBudgetMs?: number;
		publishTimeoutMs?: number;
		fileKey?: string;
	},
): Promise<Inventory> {
	const code = buildInventoryScript({
		maxComponents: Math.min(opts.maxComponents, LIMITS.auditMaxComponents),
		wantPublishStatus: opts.wantPublishStatus,
		publishBudgetMs: opts.publishBudgetMs,
		publishTimeoutMs: opts.publishTimeoutMs,
	});
	const raw = obj(
		await runBridgeScript(connector, code, SCRIPT_TIMEOUTS.inventory, opts.fileKey),
	) ?? {};
	return {
		source: "bridge",
		fileKey: str(raw.fileKey, 128) ?? null,
		fileName: str(raw.fileName) ?? "",
		components: arr(raw.components)
			.map(readInventoryItem)
			.filter((i): i is InventoryItem => !!i)
			.slice(0, LIMITS.auditMaxComponents),
		truncated: bool(raw.truncated),
		publishedOnly: false,
		publishStatusComplete: bool(raw.publishStatusComplete),
	};
}

/** REST inventory: published component sets plus published non-variant components. */
export async function restInventory(
	api: CcFigmaApi,
	fileKey: string,
	opts: { maxComponents: number },
): Promise<Inventory> {
	let sets: unknown;
	let comps: unknown;
	try {
		sets = await api.getComponentSets(fileKey);
		comps = await api.getComponents(fileKey);
	} catch (e) {
		throw restError(e, `the components of ${fileKey}`);
	}
	const max = Math.min(opts.maxComponents, LIMITS.auditMaxComponents);
	const items: InventoryItem[] = [];
	let truncated = false;
	const push = (m: Obj, type: InventoryItem["type"]) => {
		if (items.length >= max) {
			truncated = true;
			return;
		}
		const name = str(m.name) ?? "";
		items.push({
			id: str(m.node_id, 128) ?? "",
			type,
			name,
			key: str(m.key, 128) ?? "",
			page: str(obj(m.containing_frame)?.pageName) ?? null,
			description: str(m.description, 200) ?? "",
			private: /^[._]/.test(name),
			propertyCount: 0,
			publishStatus: "unknown",
		});
	};
	for (const m of arr(obj(obj(sets)?.meta)?.component_sets)) {
		const o = obj(m);
		if (o) push(o, "COMPONENT_SET");
	}
	for (const m of arr(obj(obj(comps)?.meta)?.components)) {
		const o = obj(m);
		if (!o) continue;
		// Variants carry their set in containing_frame; the set is listed above.
		if (obj(obj(o.containing_frame)?.containingComponentSet)) continue;
		push(o, "COMPONENT");
	}
	return {
		source: "rest",
		fileKey,
		fileName: "",
		components: items,
		truncated,
		publishedOnly: true,
		publishStatusComplete: false,
	};
}

// ---------------------------------------------------------------------------
// Key lookup in a connected library file
// ---------------------------------------------------------------------------

export async function bridgeKeyLookup(
	connector: BridgeConnector,
	fileKey: string,
	keys: string[],
): Promise<Map<string, { nodeId: string; setNodeId?: string }>> {
	const raw = obj(
		await runBridgeScript(
			connector,
			buildKeyLookupScript({ keys: keys.slice(0, LIMITS.keyCacheEntries) }),
			SCRIPT_TIMEOUTS.keyLookup,
			fileKey,
		),
	);
	const out = new Map<string, { nodeId: string; setNodeId?: string }>();
	const found = obj(raw?.found) ?? {};
	for (const [k, v] of Object.entries(found)) {
		const o = obj(v);
		if (!o || typeof o.nodeId !== "string") continue;
		const entry: { nodeId: string; setNodeId?: string } = { nodeId: o.nodeId };
		const setNodeId = str(o.setNodeId, 128);
		if (setNodeId) entry.setNodeId = setNodeId;
		out.set(k, entry);
	}
	return out;
}

// ---------------------------------------------------------------------------
// Provider selection
// ---------------------------------------------------------------------------

export type Provider =
	| { kind: "bridge"; connector: BridgeConnector; routeKey?: string; verify: boolean }
	| { kind: "rest"; api: CcFigmaApi; fileKey: string };

async function tryConnector(deps: FigmaDeps): Promise<BridgeConnector | null> {
	if (!deps.getDesktopConnector) return null;
	try {
		return await deps.getDesktopConnector();
	} catch {
		return null;
	}
}

async function tryApi(deps: FigmaDeps): Promise<CcFigmaApi | null> {
	if (!deps.getFigmaAPI) return null;
	try {
		return await deps.getFigmaAPI();
	} catch {
		return null;
	}
}

/**
 * What to do when Figma can't be read. Every CC_NOT_CONNECTED that Cloud Mode
 * can reach passes this (or its own hint): the default in errors.ts names
 * FIGMA_ACCESS_TOKEN, which Cloud doesn't use.
 */
export function notConnectedHint(deps: Pick<FigmaDeps, "isRemoteMode">): string {
	return deps.isRemoteMode
		? "Pair the Desktop Bridge plugin with this session (figma_pair_plugin) and open the file in Figma, or pass figmaUrl so the file is read over REST with your Figma sign-in."
		: "Open the file in Figma with the Desktop Bridge plugin, or set FIGMA_ACCESS_TOKEN so the file can be read over REST.";
}

/**
 * Bridge when a connector is available and (no fileKey was requested, or that
 * file has an open bridge); else REST when a token is configured; else
 * CC_NOT_CONNECTED. `figmaSource` forces one.
 */
export async function pickProvider(
	deps: FigmaDeps,
	opts: { fileKey?: string | null; figmaSource?: FigmaSource },
): Promise<Provider> {
	const source = opts.figmaSource ?? "auto";
	const fileKey = opts.fileKey ?? undefined;
	const connected = deps.getConnectedFiles?.();
	const bridgeHasFile =
		!fileKey ||
		(connected
			? connected.some((f) => f.fileKey === fileKey)
			: true); /* unknown: verify the script's fileKey */
	if (source !== "rest") {
		const connector = await tryConnector(deps);
		if (connector && bridgeHasFile) {
			// Route by fileKey only when the connected list is known and has the
			// file (Local Mode). Without that list (Cloud Mode, where the connector
			// refuses per-file targeting), run unrouted on the paired file and
			// verify the file key the script reports; a mismatch falls back to REST.
			if (fileKey && connected) {
				return { kind: "bridge", connector, routeKey: fileKey, verify: false };
			}
			return { kind: "bridge", connector, verify: !!fileKey };
		}
		if (source === "bridge") {
			throw new CcError(
				"CC_NOT_CONNECTED",
				connector
					? `The Desktop Bridge isn't open on file ${fileKey}.`
					: "The Desktop Bridge isn't connected.",
				deps.isRemoteMode
					? "Open the file in Figma, run the Desktop Bridge plugin and pair it with this session (figma_pair_plugin)."
					: "Open the file in Figma and run the Desktop Bridge plugin.",
			);
		}
	}
	const api = await tryApi(deps);
	if (api && fileKey) return { kind: "rest", api, fileKey };
	if (source === "rest") {
		throw new CcError(
			"CC_NOT_CONNECTED",
			api
				? "Reading over REST needs a file key: pass figmaUrl or fileKey."
				: deps.isRemoteMode
					? "This session has no Figma sign-in, so the file can't be read over REST."
					: "FIGMA_ACCESS_TOKEN isn't set, so the file can't be read over REST.",
			notConnectedHint(deps),
		);
	}
	// Here the bridge isn't usable for this call and REST lacks a token or a file key.
	throw new CcError(
		"CC_NOT_CONNECTED",
		api
			? "The Desktop Bridge isn't connected, and reading over REST needs a file key: pass figmaUrl or fileKey."
			: fileKey && connected?.length
				? `The Desktop Bridge isn't open on file ${fileKey}, and the file can't be read over REST.`
				: "The Desktop Bridge isn't connected, and the file can't be read over REST.",
		notConnectedHint(deps),
	);
}

export interface ContextTarget {
	nodeId?: string;
	figmaUrl?: string;
}

/**
 * Component contexts for generate targets: groups targets by file, picks a
 * provider per file, then works out each target's library location (the file
 * and node its `// url=` must point at), refetching remote or partial contexts
 * from the library over REST when it can.
 */
export async function getFigmaContext(
	deps: FigmaDeps,
	opts: {
		targets: ContextTarget[];
		fileKey?: string;
		figmaSource?: FigmaSource;
		wantPublishStatus?: boolean;
		signal?: AbortSignal;
		docFileKeys?: Iterable<string>;
	},
): Promise<{ results: ContextTargetResult[]; sources: Array<"bridge" | "rest"> }> {
	if (opts.targets.length === 0 || opts.targets.length > LIMITS.generateTargets) {
		throw new CcError(
			"CC_INPUT_TOO_LARGE",
			`Pass 1 to ${LIMITS.generateTargets} targets.`,
		);
	}
	const results: ContextTargetResult[] = new Array(opts.targets.length);
	const groups = new Map<string, Array<{ index: number; id: string | null; viaUrl: boolean }>>();
	opts.targets.forEach((t, index) => {
		let fileKey = opts.fileKey ?? "";
		let id: string | null = null;
		let viaUrl = false;
		if (t.figmaUrl) {
			const parsed = parseFigmaNodeUrl(t.figmaUrl);
			if (!parsed.ok || !parsed.value.fileKey) {
				results[index] = {
					requested: null,
					ok: false,
					error: {
						code: "CC_NODE_NOT_FOUND",
						message: parsed.ok
							? "The figmaUrl has no file key."
							: parsed.error,
					},
				};
				return;
			}
			fileKey = parsed.value.fileKey;
			id = parsed.value.nodeId;
			viaUrl = true;
		} else if (t.nodeId) {
			id = normalizeNodeId(t.nodeId);
			if (!id) {
				results[index] = {
					requested: t.nodeId,
					ok: false,
					error: { code: "CC_NODE_NOT_FOUND", message: `"${t.nodeId.slice(0, 64)}" isn't a node id.` },
				};
				return;
			}
		} else if (opts.targets.length > 1) {
			results[index] = {
				requested: null,
				ok: false,
				error: {
					code: "CC_NODE_NOT_FOUND",
					message: "Pass nodeId or figmaUrl for each target when there is more than one.",
				},
			};
			return;
		}
		const list = groups.get(fileKey) ?? [];
		list.push({ index, id, viaUrl });
		groups.set(fileKey, list);
	});

	const sources: Array<"bridge" | "rest"> = [];
	const connector = await tryConnector(deps);
	const api = await tryApi(deps);
	let activeFileKey: string | null = null;

	for (const [fileKey, items] of groups) {
		throwIfAborted(opts.signal);
		let batch: FigmaContextBatch;
		try {
			batch = await contextBatch(deps, fileKey || null, items.map((i) => i.id), opts);
		} catch (e) {
			const err = e instanceof CcError ? e : new CcError("CC_INTERNAL", String(e));
			if (err.code === "CC_NOT_CONNECTED" || err.code === "CC_REST_FORBIDDEN") throw err;
			for (const it of items)
				results[it.index] = {
					requested: it.id,
					ok: false,
					error: { code: err.code, message: err.message },
				};
			continue;
		}
		if (!sources.includes(batch.source)) sources.push(batch.source);
		if (!fileKey) activeFileKey = batch.fileKey;
		items.forEach((it, k) => {
			const r = batch.results[k] ?? {
				requested: it.id,
				ok: false,
				error: { code: "CC_SCRIPT_ERROR" as CcErrorCode, message: "No result for this target." },
			};
			results[it.index] = r;
			if (!r.ok || !r.context) return;
			const needsLibrary = r.context.remote || r.main?.remote === true || r.maybeVariant === true;
			if (!needsLibrary && batch.fileKey) {
				r.library = {
					fileKey: batch.fileKey,
					nodeId: r.context.nodeId,
					by: it.viaUrl ? "url" : "same-file",
				};
			}
		});
	}

	// Remote mains: find their library file and node.
	const remote = results
		.map((r, index) => ({ r, index }))
		.filter(({ r }) => r?.ok && r.context && !r.library);
	if (remote.length) {
		const mains: MainRef[] = remote.map(({ r }) => ({
			key: r.main?.key ?? r.context?.key ?? "",
			id: r.main?.id ?? r.context?.nodeId ?? "",
			remote: true,
			name: r.main?.name ?? r.context?.name,
			set: r.setKey ? { id: r.context?.nodeId ?? "", key: r.setKey } : null,
			maybeVariant: r.maybeVariant === true,
		}));
		const resolved = await resolveLibraryLocations(mains, {
			activeFileKey,
			keyLookup: connector
				? (fk, keys) => bridgeKeyLookup(connector, fk, keys)
				: undefined,
			connectedFiles: deps.getConnectedFiles?.(),
			docFileKeys: opts.docFileKeys,
			api,
			signal: opts.signal,
		});
		for (let k = 0; k < remote.length; k++) {
			const { r, index } = remote[k];
			const loc: LibraryResolution | undefined = resolved.get(mains[k].key);
			if (!loc || "unresolved" in loc) {
				results[index] = {
					...r,
					ok: false,
					error: {
						code: "CC_REMOTE_UNRESOLVED",
						message:
							loc && "unresolved" in loc
								? loc.unresolved
								: `Library component '${mains[k].name ?? mains[k].key}' can't be matched.`,
					},
				};
				continue;
			}
			r.library = { fileKey: loc.fileKey, nodeId: loc.nodeId, by: loc.by };
			// Refetch from the library when the bridge only saw a partial or remote copy.
			if (api && (r.context?.partial || r.maybeVariant)) {
				try {
					const lib = await restContext(api, loc.fileKey, [loc.nodeId]);
					const fresh = lib.results[0];
					if (fresh?.ok && fresh.context) {
						r.context = { ...fresh.context, resolvedFrom: r.context?.resolvedFrom ?? fresh.context.resolvedFrom };
						r.maybeVariant = false;
					}
				} catch {
					// Keep the partial context; generate reports it.
				}
			}
			if (r.context) {
				r.context.fileKey = loc.fileKey;
				r.context.nodeId = loc.nodeId;
			}
		}
	}
	return { results, sources };
}

async function contextBatch(
	deps: FigmaDeps,
	fileKey: string | null,
	ids: Array<string | null>,
	opts: { figmaSource?: FigmaSource; wantPublishStatus?: boolean },
): Promise<FigmaContextBatch> {
	const provider = await pickProvider(deps, { fileKey, figmaSource: opts.figmaSource });
	if (provider.kind === "bridge") {
		const batch = await bridgeContext(provider.connector, ids, {
			fileKey: provider.routeKey,
			wantPublishStatus: opts.wantPublishStatus,
		});
		if (provider.verify && fileKey && batch.fileKey && batch.fileKey !== fileKey) {
			// The bridge answered from another file; fall back to REST.
			const api = await tryApi(deps);
			if (!api || opts.figmaSource === "bridge") {
				throw new CcError(
					"CC_NOT_CONNECTED",
					`The Desktop Bridge is on another file (${batch.fileKey}), not ${fileKey}.`,
					notConnectedHint(deps),
				);
			}
			return restContext(api, fileKey, ids.filter((i): i is string => !!i));
		}
		return batch;
	}
	if (ids.some((i) => i === null)) {
		throw new CcError(
			"CC_NOT_CONNECTED",
			"Using the selection needs the Desktop Bridge; pass nodeId or figmaUrl to read over REST.",
			notConnectedHint(deps),
		);
	}
	return restContext(provider.api, provider.fileKey, ids as string[]);
}

/** Map captures for the map and preview tools (bridge MAP_SCRIPT or REST). */
export async function getMapCaptures(
	deps: FigmaDeps,
	opts: {
		nodeIds?: string[];
		fileKey?: string;
		figmaUrl?: string;
		figmaSource?: FigmaSource;
		maxInstances?: number;
		includeNested?: boolean;
		signal?: AbortSignal;
	},
): Promise<MapCaptures> {
	let fileKey = opts.fileKey;
	let ids = opts.nodeIds?.map((id) => normalizeNodeId(id) ?? id) ?? null;
	if (opts.figmaUrl) {
		const parsed = parseFigmaNodeUrl(opts.figmaUrl);
		if (!parsed.ok || !parsed.value.fileKey) {
			throw new CcError(
				"CC_NODE_NOT_FOUND",
				parsed.ok ? "The figmaUrl has no file key." : parsed.error,
			);
		}
		fileKey = parsed.value.fileKey;
		ids = [parsed.value.nodeId];
	}
	const maxInstances = Math.min(
		opts.maxInstances ?? LIMITS.mapDefaultInstances,
		LIMITS.mapMaxInstances,
	);
	const includeNested = opts.includeNested ?? false;
	throwIfAborted(opts.signal);
	const provider = await pickProvider(deps, { fileKey, figmaSource: opts.figmaSource });
	if (provider.kind === "bridge") {
		const result = await bridgeMap(provider.connector, {
			ids,
			maxInstances,
			includeNested,
			fileKey: provider.routeKey,
		});
		if (provider.verify && fileKey && result.fileKey && result.fileKey !== fileKey) {
			const api = await tryApi(deps);
			if (api && ids?.length === 1 && opts.figmaSource !== "bridge") {
				return restMap(api, fileKey, ids[0], { maxInstances, includeNested });
			}
			throw new CcError(
				"CC_NOT_CONNECTED",
				`The Desktop Bridge is on another file (${result.fileKey}), not ${fileKey}.`,
				notConnectedHint(deps),
			);
		}
		return result;
	}
	if (!ids || ids.length !== 1) {
		throw new CcError(
			"CC_NOT_CONNECTED",
			"Reading over REST needs exactly one nodeId (or a figmaUrl); the selection needs the Desktop Bridge.",
			notConnectedHint(deps),
		);
	}
	return restMap(provider.api, provider.fileKey, ids[0], { maxInstances, includeNested });
}

export type LintContext =
	| FigmaComponentContext
	| { missing: true }
	| { notComponent: string }
	| { variantOf: string };

/**
 * Contexts for the nodes Code Connect docs point at, keyed "fileKey:nodeId",
 * in the shape lintDocs expects. A doc pointing at a variant or an instance is
 * reported as such rather than silently resolved to its set.
 */
export async function getLintContexts(
	deps: FigmaDeps,
	fileKey: string,
	nodeIds: string[],
	opts: { figmaSource?: FigmaSource; wantPublishStatus?: boolean; signal?: AbortSignal } = {},
): Promise<{ contexts: Map<string, LintContext>; source: "bridge" | "rest"; fileName?: string }> {
	const ids = [...new Set(nodeIds.map((id) => normalizeNodeId(id) ?? id))];
	const contexts = new Map<string, LintContext>();
	const provider = await pickProvider(deps, { fileKey, figmaSource: opts.figmaSource });
	let fileName: string | undefined;
	const take = (batch: FigmaContextBatch, chunk: string[]) => {
		fileName = fileName ?? batch.fileName;
		chunk.forEach((id, k) => {
			const r = batch.results[k];
			const key = `${fileKey}:${id}`;
			if (!r || !r.ok || !r.context) {
				if (r?.error?.code === "CC_NODE_NOT_COMPONENT")
					contexts.set(key, { notComponent: r.node?.type ?? "node" });
				else contexts.set(key, { missing: true });
				return;
			}
			if (r.context.resolvedFrom === "variant") {
				contexts.set(key, { variantOf: r.context.nodeId });
				return;
			}
			if (r.context.resolvedFrom === "instance") {
				contexts.set(key, { notComponent: "INSTANCE" });
				return;
			}
			contexts.set(key, r.context);
		});
	};
	if (provider.kind === "bridge") {
		for (let i = 0; i < ids.length; i += LIMITS.generateTargets) {
			throwIfAborted(opts.signal);
			const chunk = ids.slice(i, i + LIMITS.generateTargets);
			let batch: FigmaContextBatch;
			try {
				batch = await bridgeContext(provider.connector, chunk, {
					fileKey: provider.routeKey,
					wantPublishStatus: opts.wantPublishStatus,
				});
			} catch (e) {
				// A bridge that times out or errors mid-lint shouldn't leave the docs
				// unlinted when REST can read the same nodes (any node, any plan).
				const retry =
					e instanceof CcError && (e.code === "CC_BRIDGE_FAILED" || e.code === "CC_SCRIPT_ERROR") && opts.figmaSource !== "bridge";
				const api = retry ? await tryApi(deps) : null;
				if (!api) throw e;
				contexts.clear();
				take(await restContext(api, fileKey, ids), ids);
				return { contexts, source: "rest", fileName };
			}
			if (provider.verify && batch.fileKey && batch.fileKey !== fileKey) {
				const api = opts.figmaSource === "bridge" ? null : await tryApi(deps);
				if (!api) {
					throw new CcError(
						"CC_NOT_CONNECTED",
						`The Desktop Bridge is on another file (${batch.fileKey}), not ${fileKey}.`,
						notConnectedHint(deps),
					);
				}
				const rest = await restContext(api, fileKey, ids);
				take(rest, ids);
				return { contexts, source: "rest", fileName };
			}
			take(batch, chunk);
		}
		return { contexts, source: "bridge", fileName };
	}
	for (let i = 0; i < ids.length; i += 50) {
		throwIfAborted(opts.signal);
		const chunk = ids.slice(i, i + 50);
		take(await restContext(provider.api, fileKey, chunk), chunk);
	}
	return { contexts, source: "rest", fileName };
}

/** Audit inventory from the bridge (any plan) or REST (published only). */
export async function getInventory(
	deps: FigmaDeps,
	opts: {
		fileKey?: string;
		figmaSource?: FigmaSource;
		maxComponents: number;
		wantPublishStatus: boolean;
	},
): Promise<Inventory> {
	const provider = await pickProvider(deps, opts);
	if (provider.kind === "bridge") {
		const inv = await bridgeInventory(provider.connector, {
			maxComponents: opts.maxComponents,
			wantPublishStatus: opts.wantPublishStatus,
			fileKey: provider.routeKey,
		});
		if (provider.verify && opts.fileKey && inv.fileKey && inv.fileKey !== opts.fileKey) {
			const api = opts.figmaSource === "bridge" ? null : await tryApi(deps);
			if (api) return restInventory(api, opts.fileKey, opts);
			throw new CcError(
				"CC_NOT_CONNECTED",
				`The Desktop Bridge is on another file (${inv.fileKey}), not ${opts.fileKey}.`,
				notConnectedHint(deps),
			);
		}
		return inv;
	}
	return restInventory(provider.api, provider.fileKey, opts);
}
