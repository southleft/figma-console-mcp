import {
	applyHostContext,
	createApp,
	esc,
	type HostSupport,
	hostSupport,
	showToast,
	toggleFullscreen,
} from "../../shared/ui/host";

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

let tokenData: {
	variables: any[];
	collections: any[];
	fileInfo?: { name: string };
	fileUrl?: string;
} | null = null;
let searchTerm = "";
const expandedCollections = new Set<string>();
let activeTab: "all" | "colors" | "numbers" | "strings" = "all";
/** Variable ids the user chose to share with the chat. */
const selected = new Set<string>();
let support: HostSupport = { download: false, message: false, context: false, links: false, fullscreen: false };

const EXPORT_FORMATS: Array<{ id: string; label: string; hint: string; mime: string }> = [
	{ id: "dtcg", label: "DTCG JSON", hint: "design tokens spec", mime: "application/json" },
	{ id: "css-vars", label: "CSS custom properties", hint: ".css", mime: "text/css" },
	{ id: "tailwind-v4", label: "Tailwind v4 theme", hint: ".css", mime: "text/css" },
	{ id: "scss", label: "SCSS variables", hint: ".scss", mime: "text/x-scss" },
	{ id: "ts-module", label: "TypeScript module", hint: ".ts", mime: "text/plain" },
	{ id: "json-flat", label: "Flat JSON", hint: "name → value", mime: "application/json" },
];

const appContainer = document.getElementById("app")!;
const app = createApp("TokenBrowserApp");

// ---------------------------------------------------------------------------
// SDK handlers (registered before connect)
// ---------------------------------------------------------------------------

// A new tool result means the browser was opened again (maybe for another
// file) while the host kept this view, so reload.
app.ontoolresult = () => {
	selected.clear();
	void syncContext();
	fetchData();
};

app.onhostcontextchanged = (ctx) => {
	applyHostContext(ctx);
	if (ctx.availableDisplayModes) {
		support = hostSupport(app);
		render();
	}
};

app.onteardown = async () => ({});

// ---------------------------------------------------------------------------
// Connect + fetch data via app-only refresh tool
// ---------------------------------------------------------------------------

app
	.connect()
	.then(async () => {
		applyHostContext(app.getHostContext());
		support = hostSupport(app);
		// Fetch full token data (hits server cache from the browse call)
		await fetchData();
	})
	.catch((err) => {
		appContainer.innerHTML = `<div class="error-msg">Connection failed: ${esc(String(err))}</div>`;
	});

async function fetchData(): Promise<void> {
	try {
		const result = await app.callServerTool({
			name: "token_browser_refresh",
			arguments: {},
		});
		const data = parseText(result);
		if (!data) return;
		if (data.error) {
			appContainer.innerHTML = `<div class="error-msg">${esc(data.error)}</div>`;
			return;
		}
		if (data.variables || data.collections) {
			tokenData = data;
			// Drop selections for tokens that no longer exist.
			const ids = new Set((data.variables ?? []).map((v: any) => v.id));
			for (const id of [...selected]) if (!ids.has(id)) selected.delete(id);
			// Auto-expand first collection
			if (data.collections?.length > 0 && expandedCollections.size === 0) {
				expandedCollections.add(data.collections[0].id);
			}
			render();
		}
	} catch (err) {
		appContainer.innerHTML = `<div class="error-msg">Failed to load tokens: ${esc(String(err))}</div>`;
	}
}

function parseText(result: { content?: Array<{ type: string; text?: string }> }): any | null {
	const block = result.content?.find((b) => b.type === "text");
	if (!block?.text) return null;
	return JSON.parse(block.text);
}

// ---------------------------------------------------------------------------
// Share selected tokens with the chat (ui/update-model-context)
// ---------------------------------------------------------------------------

async function syncContext(): Promise<void> {
	if (!support.context) return;
	const vars = (tokenData?.variables ?? []).filter((v: any) => selected.has(v.id));
	if (vars.length === 0) {
		await app.updateModelContext({ content: [] }).catch(() => {});
		return;
	}
	const collections = tokenData?.collections ?? [];
	const all = tokenData?.variables ?? [];
	const tokens = vars.map((v: any) => {
		const col = collections.find((c: any) => c.id === v.variableCollectionId);
		const modes: { modeId: string; name: string }[] = col?.modes ?? [];
		const values: Record<string, string> = {};
		for (const m of modes) {
			const val = v.valuesByMode?.[m.modeId];
			if (val !== undefined && val !== null) values[m.name] = plainValue(v.resolvedType, val, all);
		}
		return { name: v.name, collection: col?.name, type: v.resolvedType, values, description: v.description || undefined };
	});
	const lines = tokens.map(
		(t) =>
			`- ${t.name} (${t.collection ?? "?"}, ${t.type}): ${Object.entries(t.values)
				.map(([m, val]) => `${m} ${val}`)
				.join("; ")}${t.description ? ` — ${t.description}` : ""}`,
	);
	const file = tokenData?.fileInfo?.name ? ` in "${tokenData.fileInfo.name}"` : "";
	await app
		.updateModelContext({
			content: [{ type: "text", text: `Design tokens the user selected in the Token Browser${file}:\n${lines.join("\n")}` }],
			structuredContent: { file: tokenData?.fileInfo?.name, fileUrl: tokenData?.fileUrl, tokens },
		})
		.catch(() => showToast("Couldn't share the selection with the chat"));
}

// ---------------------------------------------------------------------------
// Download (ui/download-file), formatted by the server's token exporter
// ---------------------------------------------------------------------------

async function download(formatId: string): Promise<void> {
	const fmt = EXPORT_FORMATS.find((f) => f.id === formatId);
	if (!fmt) return;
	showToast(`Preparing ${fmt.label}...`);
	try {
		const result = await app.callServerTool({ name: "token_browser_export", arguments: { format: formatId } });
		const out = parseText(result);
		if (!out || out.error || !out.files?.length) {
			showToast(`Export failed: ${out?.error ?? "no output"}`, 4000);
			return;
		}
		const res = await app.downloadFile({
			contents: out.files.map((f: { path: string; content: string }) => ({
				type: "resource" as const,
				resource: { uri: `file:///${f.path.split("/").pop()}`, mimeType: fmt.mime, text: f.content },
			})),
		});
		if (res.isError) {
			showToast("Download was cancelled or blocked");
			return;
		}
		// Say what happened to variables from other libraries, from the export's
		// summary lines (per-token warnings repeat them per mode, so don't count those).
		const warnings: string[] = out.warnings ?? [];
		const included = warnings.map((w) => w.match(/^Included (\d+) variables? from/)).find(Boolean);
		const missing = warnings
			.map((w) => w.match(/^(\d+) referenced library variables? couldn't be read|^(\d+) references? to variables in other libraries stayed unresolved/))
			.find(Boolean);
		const perToken = (w: string) => /cross-library|__library|Alias to unknown variable/.test(w);
		const summary = (w: string) => /^Included \d|couldn't be read|stayed unresolved|Stopped reading library/.test(w);
		const other = warnings.filter((w) => !perToken(w) && !summary(w)).length;
		const notes = [
			included ? `resolved references to ${included[1]} library variables` : "",
			missing ? `${missing[1] ?? missing[2]} library variable${(missing[1] ?? missing[2]) === "1" ? "" : "s"} unresolved` : "",
			other ? `${other} other note${other === 1 ? "" : "s"}` : "",
		].filter(Boolean);
		showToast(`Downloaded ${fmt.label}${notes.length ? ` · ${notes.join(", ")}` : ""}`, notes.length ? 4000 : 1800);
	} catch (err) {
		showToast(`Export failed: ${String(err)}`, 4000);
	}
}

// ---------------------------------------------------------------------------
// Event delegation
// ---------------------------------------------------------------------------

appContainer.addEventListener("input", (e) => {
	const target = e.target as HTMLElement;
	if (target.classList.contains("search-input")) {
		searchTerm = (target as HTMLInputElement).value;
		render();
	}
});

appContainer.addEventListener("change", (e) => {
	const target = e.target as HTMLInputElement;
	if (target.matches("input[data-select]")) {
		const id = target.dataset.select!;
		if (target.checked) selected.add(id);
		else selected.delete(id);
		target.closest("tr")?.classList.toggle("selected", target.checked);
		renderShareBar();
		void syncContext();
	}
});

document.addEventListener("click", (e) => {
	// Close an open menu on any click outside it.
	const menu = appContainer.querySelector(".menu.open");
	if (menu && !menu.contains(e.target as Node)) {
		menu.classList.remove("open");
		menu.querySelector("[aria-expanded]")?.setAttribute("aria-expanded", "false");
	}
});

appContainer.addEventListener("click", (e) => {
	const target = e.target as HTMLElement;

	// Tab buttons
	const tabBtn = target.closest("[data-tab]") as HTMLElement | null;
	if (tabBtn) {
		activeTab = tabBtn.dataset.tab as typeof activeTab;
		render();
		return;
	}

	// Collection header toggle
	const collHeader = target.closest(".collection-header") as HTMLElement | null;
	if (collHeader) {
		const collEl = collHeader.closest(".collection") as HTMLElement | null;
		if (collEl?.dataset.id) {
			const id = collEl.dataset.id;
			if (expandedCollections.has(id)) expandedCollections.delete(id);
			else expandedCollections.add(id);
			render();
		}
		return;
	}

	// Clickable name cell → copy full variable name
	const nameCell = target.closest(".cell-name") as HTMLElement | null;
	if (nameCell?.dataset.fullname) {
		copy(nameCell.dataset.fullname);
		return;
	}

	// Clickable value cell → copy formatted value
	const valueCell = target.closest("[data-copy]") as HTMLElement | null;
	if (valueCell) {
		copy(valueCell.dataset.copy!);
		return;
	}

	if (target.closest("[data-action=clear-selection]")) {
		selected.clear();
		render();
		void syncContext();
		return;
	}

	const menuToggle = target.closest("[data-action=download-menu]") as HTMLElement | null;
	if (menuToggle) {
		const menu = menuToggle.closest(".menu")!;
		const open = menu.classList.toggle("open");
		menuToggle.setAttribute("aria-expanded", String(open));
		return;
	}

	const fmtItem = target.closest("[data-format]") as HTMLElement | null;
	if (fmtItem) {
		fmtItem.closest(".menu")?.classList.remove("open");
		void download(fmtItem.dataset.format!);
		return;
	}

	if (target.closest("[data-action=fullscreen]")) {
		toggleFullscreen(app)
			.then(() => render())
			.catch(() => showToast("Fullscreen isn't available here"));
		return;
	}

	// Refresh button
	const refresh = target.closest("[data-action=refresh]") as HTMLButtonElement | null;
	if (refresh) {
		refresh.disabled = true;
		refresh.textContent = "Refreshing…";
		fetchData();
		return;
	}
});

function copy(text: string): void {
	navigator.clipboard
		.writeText(text)
		.then(() => showToast(`Copied: ${text.length > 40 ? `${text.slice(0, 37)}...` : text}`, 1400))
		.catch(() => showToast("Copy isn't allowed here"));
}

// ---------------------------------------------------------------------------
// Rendering — compact table layout
// ---------------------------------------------------------------------------

function shareBarHtml(): string {
	if (!support.context || selected.size === 0) return "";
	return `<div class="share-bar" role="status">
		<span>${selected.size} token${selected.size === 1 ? "" : "s"} shared with the chat</span>
		<button class="btn-link" data-action="clear-selection">Clear</button>
	</div>`;
}

function renderShareBar(): void {
	const slot = appContainer.querySelector("#share-slot");
	if (slot) slot.innerHTML = shareBarHtml();
}

function render(): void {
	if (!tokenData) {
		appContainer.innerHTML =
			'<div class="loading">Loading design tokens...</div>';
		return;
	}

	const { variables = [], collections = [], fileInfo } = tokenData;

	if (variables.length === 0) {
		appContainer.innerHTML = '<div class="empty">No design tokens found.</div>';
		return;
	}

	// Filter
	let filtered = variables;
	if (searchTerm) {
		const term = searchTerm.toLowerCase();
		filtered = filtered.filter(
			(v: any) =>
				v.name.toLowerCase().includes(term) ||
				v.description?.toLowerCase().includes(term),
		);
	}
	if (activeTab !== "all") {
		const typeMap: Record<string, string> = {
			colors: "COLOR",
			numbers: "FLOAT",
			strings: "STRING",
		};
		filtered = filtered.filter(
			(v: any) => v.resolvedType === typeMap[activeTab],
		);
	}

	// Bucket by collection
	const byCollection: Record<string, any[]> = {};
	for (const v of filtered) {
		const cid = v.variableCollectionId;
		if (!byCollection[cid]) byCollection[cid] = [];
		byCollection[cid].push(v);
	}

	// Counts (unfiltered)
	const counts = {
		total: variables.length,
		colors: variables.filter((v: any) => v.resolvedType === "COLOR").length,
		numbers: variables.filter((v: any) => v.resolvedType === "FLOAT").length,
		strings: variables.filter((v: any) => v.resolvedType === "STRING").length,
		booleans: variables.filter((v: any) => v.resolvedType === "BOOLEAN").length,
	};

	// Build collections
	const collectionsHtml = collections
		.map((col: any) => {
			const colVars = byCollection[col.id] || [];
			if (colVars.length === 0) return "";
			// While searching, open every collection with a match so results show.
			const isExpanded = expandedCollections.has(col.id) || !!searchTerm;
			const modes: { modeId: string; name: string }[] = col.modes || [];
			return `
			<div class="collection ${isExpanded ? "expanded" : ""}" data-id="${esc(col.id)}">
				<button class="collection-header" aria-expanded="${isExpanded}">
					<span>
						<span class="collection-name">${esc(col.name)}</span>
						<span class="collection-meta">${colVars.length} tokens${modes.length > 1 ? ` · ${modes.length} modes` : ""}</span>
					</span>
					<span class="collection-toggle" aria-hidden="true">&#9654;</span>
				</button>
				<div class="collection-content">
					${isExpanded ? buildTable(colVars, modes, variables) : ""}
				</div>
			</div>`;
		})
		.join("");

	const isFullscreen = document.documentElement.dataset.displayMode === "fullscreen";
	const downloadHtml = support.download
		? `<div class="menu">
				<button class="btn" data-action="download-menu" aria-haspopup="menu" aria-expanded="false">Download ▾</button>
				<div class="menu-list" role="menu">
					${EXPORT_FORMATS.map((f) => `<button class="menu-item" role="menuitem" data-format="${f.id}">${esc(f.label)}<small>${esc(f.hint)}</small></button>`).join("")}
				</div>
			</div>`
		: "";
	const fullscreenHtml = support.fullscreen
		? `<button class="btn" data-action="fullscreen">${isFullscreen ? "Exit full screen" : "Full screen"}</button>`
		: "";

	appContainer.innerHTML = `
		<div class="header">
			<div>
				<h1>Design Tokens</h1>
				${fileInfo ? `<div class="header-subtitle">${esc(fileInfo.name)}</div>` : ""}
			</div>
			<div class="controls">
				<label class="visually-hidden" for="token-search">Search tokens</label>
				<input id="token-search" type="search" class="search-input" placeholder="Search tokens..." value="${esc(searchTerm)}" />
				${downloadHtml}
				${fullscreenHtml}
				<button class="btn" data-action="refresh">Refresh</button>
			</div>
		</div>
		<div class="stats">${counts.total} tokens: ${counts.colors} colors, ${counts.numbers} numbers, ${counts.strings} strings, ${counts.booleans} booleans${support.context ? " · Check tokens to share them with the chat" : ""}</div>
		<div id="share-slot">${shareBarHtml()}</div>
		<div class="tabs" role="tablist">
			${(["all", "colors", "numbers", "strings"] as const)
				.map((t) => `<button class="tab ${activeTab === t ? "active" : ""}" role="tab" aria-selected="${activeTab === t}" data-tab="${t}">${t[0].toUpperCase()}${t.slice(1)}</button>`)
				.join("")}
		</div>
		<div class="collections-scroll">
			${collectionsHtml}
			${filtered.length === 0 ? '<div class="empty">No tokens match your search.</div>' : ""}
		</div>
	`;

	// Restore search focus
	const si = appContainer.querySelector(
		".search-input",
	) as HTMLInputElement | null;
	if (si && searchTerm) {
		si.focus();
		si.setSelectionRange(searchTerm.length, searchTerm.length);
	}
}

// ---------------------------------------------------------------------------
// Build a per-collection table with mode columns
// ---------------------------------------------------------------------------

function buildTable(
	vars: any[],
	modes: { modeId: string; name: string }[],
	allVars: any[],
): string {
	// Header: [select] | Name | Type | Mode1 | Mode2 | ...
	const modeHeaders = modes
		.map((m) => `<th class="col-value">${esc(m.name)}</th>`)
		.join("");
	const selectable = support.context;

	// Group variables by path prefix
	const grouped = groupVariables(vars);
	let rowsHtml = "";

	for (const [group, groupVars] of Object.entries(grouped)) {
		const colspan = (selectable ? 3 : 2) + Math.max(modes.length, 1);
		if (group !== "_root") {
			rowsHtml += `<tr class="group-row"><td colspan="${colspan}">${esc(group)}</td></tr>`;
		}
		for (const v of groupVars as any[]) {
			const leaf = v.name.split("/").pop() || v.name;
			const typeLower = (v.resolvedType || "").toLowerCase();
			const isSelected = selected.has(v.id);

			// Value cells — one per mode
			let valueCells = "";
			if (modes.length === 0) {
				// Fallback: show first available value
				const val = firstValue(v);
				valueCells = `<td class="cell-value" ${copyAttr(v.resolvedType, val)}>${fmtCell(v.resolvedType, val, allVars)}</td>`;
			} else {
				for (const m of modes) {
					const val = v.valuesByMode?.[m.modeId];
					if (val === undefined || val === null) {
						valueCells += '<td class="cell-value">–</td>';
					} else {
						valueCells += `<td class="cell-value" ${copyAttr(v.resolvedType, val)}>${fmtCell(v.resolvedType, val, allVars)}</td>`;
					}
				}
			}

			const selectCell = selectable
				? `<td class="col-select"><input type="checkbox" data-select="${esc(v.id)}" ${isSelected ? "checked" : ""} aria-label="Share ${esc(v.name)} with the chat" /></td>`
				: "";
			rowsHtml += `<tr class="${isSelected ? "selected" : ""}">
				${selectCell}
				<td class="cell-name" data-fullname="${esc(v.name)}" title="Click to copy: ${esc(v.name)}${v.description ? `\n${esc(v.description)}` : ""}">${esc(leaf)}</td>
				<td class="cell-type"><span class="type-badge ${esc(typeLower)}">${esc(v.resolvedType)}</span></td>
				${valueCells}
			</tr>`;
		}
	}

	return `<table class="token-table">
		<thead><tr>
			${selectable ? '<th class="col-select"><span class="visually-hidden">Share</span></th>' : ""}
			<th class="col-name">Name</th>
			<th class="col-type">Type</th>
			${modeHeaders || '<th class="col-value">Value</th>'}
		</tr></thead>
		<tbody>${rowsHtml}</tbody>
	</table>`;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function groupVariables(vars: any[]): Record<string, any[]> {
	const groups: Record<string, any[]> = {};
	for (const v of vars) {
		const parts = v.name.split("/");
		const group = parts.length > 1 ? parts.slice(0, -1).join("/") : "_root";
		if (!groups[group]) groups[group] = [];
		groups[group].push(v);
	}
	return groups;
}

function firstValue(v: any): any {
	if (v.valuesByMode) {
		const vals = Object.values(v.valuesByMode);
		return vals[0] ?? "";
	}
	return v.resolvedValue ?? "";
}

/** A value as plain text, for the chat context. */
function plainValue(type: string, value: any, allVars: any[]): string {
	if (isAlias(value)) {
		const target = resolveAlias(value.id, allVars);
		return target ? `→ ${target.name}` : "→ (unresolved reference)";
	}
	if (isComposedColor(value)) {
		const c = isAlias(value.color) ? (resolveAlias(value.color.id, allVars)?.name ?? "ref") : colorToHex(value.color);
		const o = isAlias(value.opacity) ? (resolveAlias(value.opacity.id, allVars)?.name ?? "ref") : `${value.opacity}%`;
		return `${c} at ${o}`;
	}
	if (type === "COLOR" && typeof value === "object" && value !== null) return colorToHex(value);
	if (typeof value === "object" && value !== null) return JSON.stringify(value);
	return String(value);
}

/** Format a single table cell value (with optional color swatch). */
function fmtCell(type: string, value: any, allVars: any[]): string {
	// Handle alias references
	if (isAlias(value)) {
		const target = resolveAlias(value.id, allVars);
		if (target) {
			const name = target.name.split("/").pop() || target.name;
			return `<span class="alias-ref" title="${esc(target.name)}">→ ${esc(name)}</span>`;
		}
		return `<span class="alias-ref alias-unresolved" title="Unresolved reference: ${esc(String(value.id))}">→ ref</span>`;
	}

	// Composed color ("grey/900 at 50%"): { color, opacity }, opacity a percent.
	if (isComposedColor(value)) {
		const part = (p: any, fallback: string): string => {
			if (isAlias(p)) {
				const t = resolveAlias(p.id, allVars);
				return t ? (t.name.split("/").pop() || t.name) : "ref";
			}
			return fallback;
		};
		const colorText = part(value.color, typeof value.color === "object" && value.color ? colorToHex(value.color) : "?");
		const opacityText = part(value.opacity, `${value.opacity}%`);
		return `<span class="alias-ref" title="Color at an opacity">→ ${esc(colorText)} · ${esc(opacityText)}</span>`;
	}

	if (type === "COLOR" && typeof value === "object" && value !== null) {
		const hex = colorToHex(value);
		const rgba = colorToRgba(value);
		return `<span class="swatch" style="background:${rgba}"></span>${esc(hex)}`;
	}

	if (type === "FLOAT") {
		if (typeof value === "number") {
			return esc(Number.isInteger(value) ? String(value) : value.toFixed(2));
		}
		if (typeof value === "object" && value !== null) {
			return esc(JSON.stringify(value));
		}
		return esc(String(value ?? ""));
	}

	if (type === "BOOLEAN") {
		return esc(value ? "true" : "false");
	}

	if (type === "STRING") {
		return esc(String(value ?? ""));
	}

	// Fallback: try to show something useful
	if (typeof value === "object" && value !== null) {
		return esc(JSON.stringify(value));
	}
	return esc(String(value ?? ""));
}

/** Build data-copy and title attributes for click-to-copy on value cells. */
function copyAttr(type: string, value: any): string {
	if (isAlias(value) || isComposedColor(value)) return "";
	let text: string;
	if (type === "COLOR" && typeof value === "object" && value !== null) {
		text = colorToHex(value);
	} else if (type === "FLOAT" && typeof value === "number") {
		text = Number.isInteger(value) ? String(value) : value.toFixed(2);
	} else if (type === "BOOLEAN") {
		text = value ? "true" : "false";
	} else {
		text = String(value ?? "");
	}
	return `data-copy="${esc(text)}" title="Click to copy: ${esc(text)}"`;
}

/** Try multiple strategies to resolve an alias ID to a variable object. */
function resolveAlias(aliasId: string, allVars: any[]): any | null {
	// Strategy 1: exact match on id
	const exact = allVars.find((v: any) => v.id === aliasId);
	if (exact) return exact;

	// Strategy 2: match on key (REST API uses key as id)
	const byKey = allVars.find((v: any) => v.key === aliasId);
	if (byKey) return byKey;

	// Strategy 3: strip "VariableID:" prefix and match numeric suffix
	const numericPart = aliasId.replace(/^VariableID:/, "");
	if (numericPart !== aliasId) {
		const bySuffix = allVars.find(
			(v: any) => v.id?.endsWith(numericPart) || v.key?.endsWith(numericPart),
		);
		if (bySuffix) return bySuffix;
	}

	return null;
}

function isComposedColor(value: any): boolean {
	return typeof value === "object" && value !== null && "color" in value && "opacity" in value && !("r" in value);
}

function isAlias(value: any): boolean {
	return (
		typeof value === "object" &&
		value !== null &&
		value.type === "VARIABLE_ALIAS" &&
		typeof value.id === "string"
	);
}

function colorToHex(c: any): string {
	const r = Math.round((c.r || 0) * 255);
	const g = Math.round((c.g || 0) * 255);
	const b = Math.round((c.b || 0) * 255);
	const a = c.a ?? 1;
	if (a < 1) return `rgba(${r},${g},${b},${a.toFixed(2)})`;
	return `#${r.toString(16).padStart(2, "0")}${g.toString(16).padStart(2, "0")}${b.toString(16).padStart(2, "0")}`.toUpperCase();
}

function colorToRgba(c: any): string {
	const r = Math.round((c.r || 0) * 255);
	const g = Math.round((c.g || 0) * 255);
	const b = Math.round((c.b || 0) * 255);
	return `rgba(${r},${g},${b},${c.a ?? 1})`;
}
