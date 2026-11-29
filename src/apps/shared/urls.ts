/** URL helpers shared by the MCP Apps servers. No Node-only imports. */

/**
 * A file URL without its node and view parameters, so a node-id can be added
 * to it. Keeps branch-id: dropping it would point links at the main file.
 */
export function fileUrlBase(url: string | undefined | null): string | undefined {
	if (!url) return undefined;
	try {
		const u = new URL(url);
		const branchId = u.searchParams.get("branch-id");
		u.search = "";
		u.hash = "";
		if (branchId) u.searchParams.set("branch-id", branchId);
		return u.toString();
	} catch {
		return undefined;
	}
}
