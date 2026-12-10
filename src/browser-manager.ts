/**
 * Browser Manager
 * Manages Puppeteer browser instance lifecycle for Cloudflare Browser Rendering API
 */

import puppeteer, { type Browser, type Page } from '@cloudflare/puppeteer';
import { createChildLogger } from './core/logger.js';
import type { BrowserConfig } from './core/types/index.js';

/** Hosts the Browser Rendering session may be pointed at. */
const FIGMA_HOSTS = new Set(['figma.com', 'www.figma.com']);

/**
 * Refuse anything that is not an https figma.com URL. The cloud browser runs on
 * our infrastructure, so it must not be usable as a general-purpose fetcher.
 * Returns the normalized URL.
 */
export function assertFigmaUrl(raw: string): string {
	let parsed: URL;
	try {
		parsed = new URL(raw);
	} catch {
		throw new Error('figma_navigate needs a full Figma URL, e.g. https://www.figma.com/design/<fileKey>/...');
	}
	const host = parsed.hostname.toLowerCase().replace(/\.+$/, '');
	if (parsed.protocol !== 'https:' || !FIGMA_HOSTS.has(host) || parsed.username || parsed.password || (parsed.port && parsed.port !== '443')) {
		throw new Error('figma_navigate only opens https://www.figma.com URLs.');
	}
	return parsed.toString();
}

/**
 * Result of a navigateToFigma call indicating what action was taken.
 * Inlined from the deleted browser/base.ts (Phase 3 CDP cleanup) — only
 * the cloud BrowserManager needs this type now.
 */
interface NavigationResult {
	page: any;
	action: 'switched_to_existing' | 'navigated';
	url: string;
}

const logger = createChildLogger({ component: 'browser-manager' });

/**
 * Environment interface for Cloudflare Workers
 */
export interface Env {
	BROWSER: Fetcher;
	MCP_OBJECT: DurableObjectNamespace;
	PLUGIN_RELAY: DurableObjectNamespace; // Durable Object for cloud write relay (plugin ↔ cloud bridge)
	OAUTH_TOKENS: KVNamespace; // KV for OAuth tokens (accessible across Durable Objects)
	OAUTH_STATE: KVNamespace; // KV for OAuth state CSRF tokens (short-lived, 10 minute TTL)
	FIGMA_ACCESS_TOKEN?: string; // Optional Figma API token for data extraction (deprecated, use OAuth)
	FIGMA_OAUTH_CLIENT_ID?: string; // OAuth client ID for user authentication
	FIGMA_OAUTH_CLIENT_SECRET?: string; // OAuth client secret for token exchange
	CANONICAL_ORIGIN?: string; // Canonical origin for OAuth redirect URIs (e.g., https://figma-console-mcp.southleft.com)
	HTML_IMPORT_CLOUD?: string; // "off" turns figma_import_html off on this server
	HTML_IMPORT_DAILY_LIMIT?: string; // figma_import_html calls per signed-in user per UTC day (default 25)
}

/**
 * Browser Manager
 * Handles browser instance creation, page management, and navigation
 */
export class BrowserManager {
	private browser: Browser | null = null;
	private page: Page | null = null;
	private env: Env;
	private config: BrowserConfig;

	constructor(env: Env, config: BrowserConfig) {
		this.env = env;
		this.config = config;
	}

	/**
	 * Launch browser instance
	 */
	async launch(): Promise<Browser> {
		if (this.browser) {
			logger.info('Browser already running, reusing instance');
			return this.browser;
		}

		logger.info('Launching browser with Cloudflare Browser Rendering API');

		try {
			this.browser = await puppeteer.launch(this.env.BROWSER, {
				keep_alive: 600000, // Keep alive for 10 minutes
			});

			logger.info('Browser launched successfully');
			return this.browser;
		} catch (error) {
			logger.error({ error }, 'Failed to launch browser');
			throw new Error(`Browser launch failed: ${error}`);
		}
	}

	/**
	 * Get or create a page instance
	 */
	async getPage(): Promise<Page> {
		if (!this.browser) {
			await this.launch();
		}

		if (this.page && !this.page.isClosed()) {
			return this.page;
		}

		logger.info('Creating new browser page');
		this.page = await this.browser!.newPage();

		// Set viewport size
		await this.page.setViewport({
			width: 1920,
			height: 1080,
			deviceScaleFactor: 1,
		});

		logger.info('Browser page created');
		return this.page;
	}

	/**
	 * Navigate to Figma URL
	 */
	async navigateToFigma(figmaUrl?: string): Promise<NavigationResult> {
		const page = await this.getPage();

		// Default to Figma homepage if no URL provided
		const url = assertFigmaUrl(figmaUrl || 'https://www.figma.com');

		logger.info({ url }, 'Navigating to Figma');

		try {
			await page.goto(url, {
				waitUntil: 'networkidle2',
				timeout: 30000,
			});

			logger.info({ url }, 'Navigation successful');
			return { page, action: 'navigated', url };
		} catch (error) {
			logger.error({ error, url }, 'Navigation failed');
			throw new Error(`Failed to navigate to ${url}: ${error}`);
		}
	}

	/**
	 * Reload current page
	 */
	async reload(hardReload = false): Promise<void> {
		if (!this.page || this.page.isClosed()) {
			throw new Error('No active page to reload');
		}

		logger.info({ hardReload }, 'Reloading page');

		try {
			await this.page.reload({
				waitUntil: 'networkidle2',
				timeout: 30000,
			});

			logger.info('Page reloaded successfully');
		} catch (error) {
			logger.error({ error }, 'Page reload failed');
			throw new Error(`Page reload failed: ${error}`);
		}
	}

	/**
	 * Execute JavaScript in page context
	 */
	async evaluate<T>(fn: () => T): Promise<T> {
		const page = await this.getPage();
		return page.evaluate(fn);
	}

	// Screenshot functionality removed - use Figma REST API's getImages() instead
	// See: figma_take_screenshot and figma_get_component_image tools

	/**
	 * Check if browser is running
	 */
	isRunning(): boolean {
		return this.browser !== null && this.browser.isConnected();
	}

	/**
	 * Close browser instance
	 */
	async close(): Promise<void> {
		if (!this.browser) {
			return;
		}

		logger.info('Closing browser');

		try {
			await this.browser.close();
			this.browser = null;
			this.page = null;

			logger.info('Browser closed successfully');
		} catch (error) {
			logger.error({ error }, 'Failed to close browser');
			throw error;
		}
	}

	/**
	 * Get current page URL
	 */
	getCurrentUrl(): string | null {
		if (!this.page || this.page.isClosed()) {
			return null;
		}

		return this.page.url();
	}

	/**
	 * Wait for navigation
	 */
	async waitForNavigation(timeout = 30000): Promise<void> {
		if (!this.page || this.page.isClosed()) {
			throw new Error('No active page');
		}

		await this.page.waitForNavigation({
			waitUntil: 'networkidle2',
			timeout,
		});
	}
}
