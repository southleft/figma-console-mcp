import {
	applyHostContext,
	createApp,
	esc,
	type HostSupport,
	hostSupport,
	nodeUrl,
	showToast,
	toggleFullscreen,
} from "../../shared/ui/host";

// ---------------------------------------------------------------------------
// Types (inline — client cannot import server modules)
// ---------------------------------------------------------------------------

interface Remediation {
	fixability: "design" | "design-assisted" | "code" | "manual";
	tools: string[];
	how: string;
}

interface Finding {
	id: string;
	label: string;
	score: number;
	severity: "pass" | "warning" | "fail" | "info";
	tooltip?: string;
	details?: string;
	examples?: string[];
	locations?: Array<{
		name: string;
		collection?: string;
		nodeId?: string;
		type?: string;
	}>;
	remediation?: Remediation;
}

interface CategoryScore {
	id: string;
	label: string;
	shortLabel: string;
	score: number;
	weight: number;
	findings: Finding[];
}

interface DashboardData {
	overall: number;
	status: "good" | "needs-work" | "poor";
	categories: CategoryScore[];
	summary: string[];
	meta: {
		componentCount: number;
		variableCount: number;
		collectionCount: number;
		styleCount: number;
		componentSetCount: number;
		standaloneCount: number;
		variantCount: number;
		timestamp: number;
	};
	fileInfo?: {
		name: string;
		lastModified: string;
	};
	fileUrl?: string;
	dataAvailability?: {
		variables: boolean;
		collections: boolean;
		variableError?: string;
	};
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const GAUGE_RADIUS = 30;
const GAUGE_CIRCUMFERENCE = 2 * Math.PI * GAUGE_RADIUS;
/** A Figma node id (not a variable id), so "Open in Figma" can select it. */
const NODE_ID = /^I?\d+:\d+(;\d+:\d+)*$/;

const FIX_LABEL: Record<Remediation["fixability"], string> = {
	design: "Ask to fix",
	"design-assisted": "Ask to fix",
	code: "Ask to fix in code",
	manual: "Ask for a plan",
};
const FIX_NOTE: Record<Remediation["fixability"], string> = {
	design: "This MCP can fix it in Figma",
	"design-assisted": "Fixable after a design decision",
	code: "Fixable in your codebase",
	manual: "Needs design work",
};

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

let dashboardData: DashboardData | null = null;
const expandedCategories = new Set<string>();
/** Finding ids the user chose to share with the chat. */
const selected = new Set<string>();
let support: HostSupport = { download: false, message: false, context: false, links: false, fullscreen: false };

const appContainer = document.getElementById("app") as HTMLElement;
const app = createApp("DesignSystemDashboardApp");

// ---------------------------------------------------------------------------
// SDK handlers (registered before connect)
// ---------------------------------------------------------------------------

// A new tool result means the audit ran again (maybe for another file) while
// the host kept this view, so reload.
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
		await fetchData();
	})
	.catch((err) => {
		appContainer.innerHTML = `<div class="error-msg">Connection failed: ${esc(String(err))}</div>`;
	});

async function fetchData(): Promise<void> {
	try {
		const result = await app.callServerTool({
			name: "ds_dashboard_refresh",
			arguments: {},
		});
		const textBlock = result.content?.find((b: { type: string }) => b.type === "text");
		if (textBlock && "text" in textBlock) {
			const data = JSON.parse(textBlock.text as string);
			if (data.error) {
				appContainer.innerHTML = `<div class="error-msg">${esc(data.error)}</div>`;
				return;
			}
			if (data.overall !== undefined && data.categories) {
				dashboardData = data as DashboardData;
				const ids = new Set(allFindings().map(({ finding }) => finding.id));
				for (const id of [...selected]) if (!ids.has(id)) selected.delete(id);
				render();
			} else {
				appContainer.innerHTML =
					'<div class="empty">No design system data found.</div>';
			}
		}
	} catch (err) {
		appContainer.innerHTML = `<div class="error-msg">Failed to load dashboard: ${esc(String(err))}</div>`;
	}
}

function allFindings(): Array<{ category: CategoryScore; finding: Finding }> {
	return (dashboardData?.categories ?? []).flatMap((category) =>
		category.findings.map((finding) => ({ category, finding })),
	);
}

function findFinding(id: string): { category: CategoryScore; finding: Finding } | undefined {
	return allFindings().find(({ finding }) => finding.id === id);
}

// ---------------------------------------------------------------------------
// Chat actions: share findings (ui/update-model-context), ask to fix (ui/message)
// ---------------------------------------------------------------------------

function examplesOf(f: Finding, max = 10): string[] {
	const names = f.locations?.length
		? f.locations.map((l) => (l.collection ? `${l.name} (${l.collection})` : l.name))
		: (f.examples ?? []);
	return names.slice(0, max);
}

function describeFinding(category: CategoryScore, f: Finding): string {
	const lines = [`"${f.label}" (${category.label}, ${f.score}/100, ${f.severity})`];
	if (f.details) lines.push(`Details: ${f.details}`);
	const ex = examplesOf(f);
	if (ex.length) lines.push(`Examples: ${ex.join(", ")}`);
	if (f.remediation) {
		lines.push(`Suggested approach: ${f.remediation.how}`);
		if (f.remediation.tools.length) lines.push(`Tools: ${f.remediation.tools.join(", ")}`);
	}
	return lines.join("\n");
}

async function syncContext(): Promise<void> {
	if (!support.context) return;
	const items = allFindings().filter(({ finding }) => selected.has(finding.id));
	if (items.length === 0) {
		await app.updateModelContext({ content: [] }).catch(() => {});
		return;
	}
	const file = dashboardData?.fileInfo?.name ? ` of "${dashboardData.fileInfo.name}"` : "";
	const text = `Findings the user selected from the design system audit${file}:\n\n${items
		.map(({ category, finding }) => describeFinding(category, finding))
		.join("\n\n")}`;
	await app
		.updateModelContext({
			content: [{ type: "text", text }],
			structuredContent: {
				file: dashboardData?.fileInfo?.name,
				fileUrl: dashboardData?.fileUrl,
				findings: items.map(({ category, finding }) => ({
					category: category.label,
					id: finding.id,
					label: finding.label,
					score: finding.score,
					severity: finding.severity,
					details: finding.details,
					examples: examplesOf(finding),
					remediation: finding.remediation,
				})),
			},
		})
		.catch(() => showToast("Couldn't share the selection with the chat"));
}

async function askToFix(id: string): Promise<void> {
	const hit = findFinding(id);
	if (!hit) return;
	const { category, finding } = hit;
	const fixability = finding.remediation?.fixability ?? "manual";
	const file = dashboardData?.fileInfo?.name ? ` of "${dashboardData.fileInfo.name}"` : "";
	const ask =
		fixability === "manual"
			? "This needs design work. Propose a plan I can follow, and say which parts you can do with the Figma Console MCP tools."
			: fixability === "design-assisted"
				? "This needs a design decision first. Lay out the options and ask me before changing anything."
				: fixability === "code"
					? "This is fixed in code. Show me the change you'd make before applying it."
					: "Show me what you'll change before applying it.";
	const text = `From the design system audit${file}, help me fix this finding:\n\n${describeFinding(category, finding)}\n\n${ask}`;
	try {
		const res = await app.sendMessage({ role: "user", content: [{ type: "text", text }] });
		showToast(res.isError ? "The chat didn't accept the message" : "Sent to the chat");
	} catch {
		showToast("Couldn't send the message");
	}
}

async function openNode(nodeId: string): Promise<void> {
	if (!dashboardData?.fileUrl) return;
	try {
		const res = await app.openLink({ url: nodeUrl(dashboardData.fileUrl, nodeId) });
		if (res.isError) showToast("The link was blocked");
	} catch {
		showToast("Couldn't open the link");
	}
}

// ---------------------------------------------------------------------------
// Event delegation
// ---------------------------------------------------------------------------

appContainer.addEventListener("change", (e) => {
	const target = e.target as HTMLInputElement;
	if (target.matches("input[data-select]")) {
		const id = target.dataset.select!;
		if (target.checked) selected.add(id);
		else selected.delete(id);
		target.closest(".finding")?.classList.toggle("selected", target.checked);
		renderShareBar();
		void syncContext();
	}
});

appContainer.addEventListener("click", (e) => {
	const target = e.target as HTMLElement;

	const fix = target.closest("[data-fix]") as HTMLElement | null;
	if (fix) {
		void askToFix(fix.dataset.fix!);
		return;
	}

	const open = target.closest("[data-open-node]") as HTMLElement | null;
	if (open) {
		void openNode(open.dataset.openNode!);
		return;
	}

	if (target.closest("[data-action=clear-selection]")) {
		selected.clear();
		render();
		void syncContext();
		return;
	}

	if (target.closest("[data-action=fullscreen]")) {
		toggleFullscreen(app)
			.then(() => render())
			.catch(() => showToast("Fullscreen isn't available here"));
		return;
	}

	// Category header toggle
	const catHeader = target.closest(".category-header") as HTMLElement | null;
	if (catHeader) {
		const catEl = catHeader.closest(".category") as HTMLElement | null;
		if (catEl?.dataset.id) {
			const id = catEl.dataset.id;
			const expanded = !expandedCategories.has(id);
			if (expanded) expandedCategories.add(id);
			else expandedCategories.delete(id);
			catEl.classList.toggle("expanded", expanded);
			catHeader.setAttribute("aria-expanded", String(expanded));
		}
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

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

function shareBarHtml(): string {
	if (!support.context || selected.size === 0) return "";
	return `<div class="share-bar" role="status">
		<span>${selected.size} finding${selected.size === 1 ? "" : "s"} shared with the chat</span>
		<button class="btn-link" data-action="clear-selection">Clear</button>
	</div>`;
}

function renderShareBar(): void {
	const slot = appContainer.querySelector("#share-slot");
	if (slot) slot.innerHTML = shareBarHtml();
}

function render(): void {
	if (!dashboardData) {
		appContainer.innerHTML =
			'<div class="loading">Analyzing design system...</div>';
		return;
	}

	const {
		overall,
		status,
		categories,
		summary,
		meta,
		fileInfo,
		dataAvailability,
	} = dashboardData;

	if (categories.length === 0) {
		appContainer.innerHTML =
			'<div class="empty">No design system data found.</div>';
		return;
	}

	const statusLabel = formatStatus(status);
	const scoreClass = scoreColorClass(overall);

	const metaParts: string[] = [];
	if (meta.componentSetCount > 0 || meta.standaloneCount > 0) {
		const parts: string[] = [];
		if (meta.componentSetCount > 0)
			parts.push(`${meta.componentSetCount} component sets`);
		if (meta.standaloneCount > 0)
			parts.push(`${meta.standaloneCount} standalone`);
		metaParts.push(parts.join(" + "));
	}
	if (meta.variableCount > 0) metaParts.push(`${meta.variableCount} variables`);
	if (meta.collectionCount > 0)
		metaParts.push(`${meta.collectionCount} collections`);
	if (meta.styleCount > 0) metaParts.push(`${meta.styleCount} styles`);

	const dataNoticeHtml =
		dataAvailability && !dataAvailability.variables
			? `<div class="data-notice">Variable and token data unavailable. ${esc(dataAvailability.variableError || "Requires Figma Enterprise plan or Desktop Bridge plugin.")} Token-related scores may not reflect actual design system quality.</div>`
			: "";

	const isFullscreen = document.documentElement.dataset.displayMode === "fullscreen";
	const fullscreenHtml = support.fullscreen
		? `<button class="btn" data-action="fullscreen">${isFullscreen ? "Exit full screen" : "Full screen"}</button>`
		: "";

	appContainer.innerHTML = `
		<div class="header">
			<div>
				<h1>Design System Health</h1>
				${fileInfo ? `<div class="header-subtitle">${esc(fileInfo.name)}</div>` : ""}
			</div>
			<div class="controls">
				${fullscreenHtml}
				<button class="btn" data-action="refresh">Refresh</button>
			</div>
		</div>
		${dataNoticeHtml}
		<div class="overall-banner">
			<div class="overall-score ${scoreClass}">${overall}</div>
			<div class="overall-details">
				<div class="overall-status ${scoreClass}">${esc(statusLabel)}</div>
				<div class="overall-meta">${esc(metaParts.join(" / "))}</div>
			</div>
		</div>
		<div class="gauge-row">
			${buildGauges(categories)}
		</div>
		<div id="share-slot">${shareBarHtml()}</div>
		<div class="content-scroll">
			${buildCategories(categories)}
			${buildSummary(summary)}
		</div>
	`;
}

// ---------------------------------------------------------------------------
// Gauge rendering
// ---------------------------------------------------------------------------

function buildGauges(categories: CategoryScore[]): string {
	return categories
		.map((cat) => {
			const offset = GAUGE_CIRCUMFERENCE * (1 - cat.score / 100);
			const strokeClass = strokeColorClass(cat.score);
			const fillClass = scoreColorClass(cat.score);

			return `
			<div class="gauge-item">
				<svg viewBox="0 0 72 72" class="gauge-svg" role="img" aria-label="${esc(cat.label)}: ${cat.score} out of 100">
					<circle class="gauge-ring gauge-track"
						cx="36" cy="36" r="${GAUGE_RADIUS}" />
					<circle class="gauge-ring gauge-fill ${strokeClass}"
						cx="36" cy="36" r="${GAUGE_RADIUS}"
						stroke-dasharray="${GAUGE_CIRCUMFERENCE}"
						stroke-dashoffset="${offset}"
						transform="rotate(-90 36 36)" />
					<text x="36" y="36" text-anchor="middle"
						dominant-baseline="central"
						class="gauge-score ${fillClass}">${cat.score}</text>
				</svg>
				<div class="gauge-label" title="${esc(cat.label)}">${esc(cat.shortLabel)}</div>
			</div>`;
		})
		.join("");
}

// ---------------------------------------------------------------------------
// Category sections
// ---------------------------------------------------------------------------

function buildCategories(categories: CategoryScore[]): string {
	return categories
		.map((cat) => {
			const isExpanded = expandedCategories.has(cat.id);
			const scoreClass = scoreColorClass(cat.score);
			const findingCount = cat.findings.length;

			return `
			<div class="category ${isExpanded ? "expanded" : ""}" data-id="${esc(cat.id)}">
				<button class="category-header" aria-expanded="${isExpanded}">
					<span class="category-left">
						<span class="category-name">${esc(cat.label)}</span>
						<span class="category-meta">${findingCount} check${findingCount !== 1 ? "s" : ""}</span>
					</span>
					<span class="category-right">
						<span class="category-score ${scoreClass}">${cat.score}</span>
						<span class="category-toggle" aria-hidden="true">&#9654;</span>
					</span>
				</button>
				<div class="category-content">
					${buildFindings(cat.findings)}
				</div>
			</div>`;
		})
		.join("");
}

// ---------------------------------------------------------------------------
// Findings list
// ---------------------------------------------------------------------------

function buildFindings(findings: Finding[]): string {
	if (findings.length === 0) {
		return '<div class="findings-list"><div class="finding"><span class="finding-label">No checks in this category.</span></div></div>';
	}
	const canOpen = support.links && !!dashboardData?.fileUrl;

	const items = findings
		.map((f) => {
			const icon = severityIcon(f.severity);
			const scoreClass = scoreColorClass(f.score);
			// Offer fixes and sharing only for problems, not passes or notes.
			const actionable = f.severity === "warning" || f.severity === "fail";
			const isSelected = selected.has(f.id);
			const tooltipAttr = f.tooltip ? ` title="${esc(f.tooltip)}"` : "";
			const detailsHtml = f.details
				? `<div class="finding-details">${esc(f.details)}</div>`
				: "";
			const locationItems = f.locations && f.locations.length > 0 ? f.locations : null;
			const examplesHtml = locationItems
				? `<details class="finding-examples">
					<summary>${locationItems.length} example${locationItems.length !== 1 ? "s" : ""}</summary>
					<ul class="examples-list">${locationItems.map((loc) => {
						const ctx = loc.collection
							? ` <span class="example-ctx">${esc(loc.collection)}</span>` : "";
						const openBtn =
							canOpen && loc.nodeId && NODE_ID.test(loc.nodeId)
								? ` <button class="btn-link" data-open-node="${esc(loc.nodeId)}" aria-label="Open ${esc(loc.name)} in Figma">Open in Figma</button>`
								: "";
						return `<li><span>${esc(loc.name)}${ctx}</span>${openBtn}</li>`;
					}).join("")}</ul>
				</details>`
				: f.examples && f.examples.length > 0
					? `<details class="finding-examples">
						<summary>${f.examples.length} example${f.examples.length !== 1 ? "s" : ""}</summary>
						<ul class="examples-list">${f.examples.map((ex) => `<li>${esc(ex)}</li>`).join("")}</ul>
					</details>`
					: "";
			const rem = actionable ? f.remediation : undefined;
			const fixHtml = rem
				? `<div class="finding-fix"><strong>${esc(FIX_NOTE[rem.fixability])}:</strong> ${esc(rem.how)}</div>`
				: "";
			const actionsHtml =
				actionable && support.message
					? `<div class="finding-actions"><button class="btn btn-small btn-primary" data-fix="${esc(f.id)}">${esc(FIX_LABEL[rem?.fixability ?? "manual"])}</button></div>`
					: "";
			const selectHtml =
				actionable && support.context
					? `<input type="checkbox" class="finding-select" data-select="${esc(f.id)}" ${isSelected ? "checked" : ""} aria-label="Share “${esc(f.label)}” with the chat" />`
					: "";

			return `
			<div class="finding ${isSelected ? "selected" : ""}" data-finding-id="${esc(f.id)}">
				${selectHtml}
				<span class="finding-icon ${f.severity}" aria-label="${f.severity}">${icon}</span>
				<div class="finding-body">
					<div class="finding-label"${tooltipAttr}>${esc(f.label)}</div>
					${detailsHtml}
					${fixHtml}
					${examplesHtml}
					${actionsHtml}
				</div>
				<span class="finding-score ${scoreClass}">${f.score}</span>
			</div>`;
		})
		.join("");

	return `<div class="findings-list">${items}</div>`;
}

// ---------------------------------------------------------------------------
// Summary section
// ---------------------------------------------------------------------------

function buildSummary(summary: string[]): string {
	if (!summary || summary.length === 0) return "";

	const items = summary
		.map((item) => `<li class="summary-item">${esc(item)}</li>`)
		.join("");

	return `
		<div class="summary-section">
			<div class="summary-heading">Top Issues</div>
			<ul class="summary-list">${items}</ul>
		</div>`;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function scoreColorClass(score: number): string {
	if (score >= 90) return "score-good";
	if (score >= 50) return "score-needs-work";
	return "score-poor";
}

function strokeColorClass(score: number): string {
	if (score >= 90) return "stroke-good";
	if (score >= 50) return "stroke-needs-work";
	return "stroke-poor";
}

function formatStatus(status: DashboardData["status"]): string {
	if (status === "good") return "Good";
	if (status === "needs-work") return "Needs Work";
	return "Poor";
}

function severityIcon(severity: Finding["severity"]): string {
	switch (severity) {
		case "pass":
			return "&#10003;";
		case "warning":
			return "&#9888;";
		case "fail":
			return "&#10007;";
		case "info":
			return "&#8505;";
		default:
			return "&#8226;";
	}
}
