/**
 * Host integration shared by the MCP Apps: theming, capability checks,
 * fullscreen, and a toast. Each feature is offered only when the host says it
 * supports it, so an app degrades to a plain viewer in minimal hosts.
 */
import {
	App,
	applyDocumentTheme,
	applyHostFonts,
	applyHostStyleVariables,
	type McpUiHostContext,
} from "@modelcontextprotocol/ext-apps";
import "./theme.css";

export function createApp(name: string): App {
	return new App({ name, version: "2.0.0" }, { availableDisplayModes: ["inline", "fullscreen"] });
}

/**
 * The SDK helpers each take one part of the host context. onhostcontextchanged
 * carries only the fields that changed, so apply whichever are present.
 */
export function applyHostContext(ctx: McpUiHostContext | undefined): void {
	if (!ctx) return;
	if (ctx.theme) applyDocumentTheme(ctx.theme);
	if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
	if (ctx.styles?.css?.fonts) applyHostFonts(ctx.styles.css.fonts);
	if (ctx.displayMode) document.documentElement.dataset.displayMode = ctx.displayMode;
}

export interface HostSupport {
	/** ui/download-file */
	download: boolean;
	/** ui/message: send a message into the chat as the user */
	message: boolean;
	/** ui/update-model-context: context the model sees on later turns */
	context: boolean;
	/** ui/open-link */
	links: boolean;
	/** ui/request-display-mode with "fullscreen" */
	fullscreen: boolean;
}

export function hostSupport(app: App): HostSupport {
	const caps = app.getHostCapabilities() ?? {};
	const ctx = app.getHostContext();
	return {
		download: !!caps.downloadFile,
		message: !!caps.message,
		context: !!caps.updateModelContext,
		links: !!caps.openLinks,
		fullscreen: !!ctx?.availableDisplayModes?.includes("fullscreen"),
	};
}

/** Toggle between inline and fullscreen. Returns the mode the host granted. */
export async function toggleFullscreen(app: App): Promise<string> {
	const current = document.documentElement.dataset.displayMode ?? app.getHostContext()?.displayMode ?? "inline";
	const result = await app.requestDisplayMode({ mode: current === "fullscreen" ? "inline" : "fullscreen" });
	document.documentElement.dataset.displayMode = result.mode;
	return result.mode;
}

let toastTimer: ReturnType<typeof setTimeout> | undefined;
export function showToast(text: string, ms = 1800): void {
	let el = document.getElementById("toast");
	if (!el) {
		el = document.createElement("div");
		el.id = "toast";
		el.className = "toast";
		el.setAttribute("role", "status");
		document.body.appendChild(el);
	}
	el.textContent = text;
	el.classList.add("show");
	clearTimeout(toastTimer);
	toastTimer = setTimeout(() => el?.classList.remove("show"), ms);
}

export function esc(s: string): string {
	return s
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");
}

/** A Figma link to one node, from the file URL the server sent. */
export function nodeUrl(fileUrl: string, nodeId: string): string {
	const u = new URL(fileUrl);
	u.searchParams.set("node-id", nodeId.replace(/:/g, "-"));
	return u.toString();
}
