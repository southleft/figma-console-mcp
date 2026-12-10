/**
 * Reading a file's variables through the Desktop Bridge.
 *
 * There are two reads. The LIVE one runs in the plugin (EXECUTE_CODE) and
 * returns what the file holds now. The SNAPSHOT is what the plugin's UI kept
 * from the moment the plugin opened: a variable created, renamed or edited
 * since then is missing or old in it, and the plugin never refreshes it. The
 * snapshot is therefore only a fallback, and a caller that had to use it says
 * so.
 *
 * The live read costs what the snapshot cost the plugin when it opened: the
 * same two Plugin API calls and the same mapping.
 */

interface VariableReader {
	getVariables(fileKey?: string): Promise<any>;
	getVariablesFromPluginUI(fileKey?: string): Promise<any>;
}

/**
 * Read local variables live through the Plugin API (EXECUTE_CODE), unwrapped
 * to the same shape as the plugin's VARIABLES_DATA snapshot.
 */
export async function readVariablesLive(
	connector: Pick<VariableReader, "getVariables">,
	fileKey?: string,
): Promise<any> {
	const raw = await connector.getVariables(fileKey);
	// EXECUTE_CODE answers nest the script's return value under `result`
	const data = raw?.result?.variables ? raw.result : raw;
	if (!data || data.success === false || !Array.isArray(data.variables)) {
		// The script's own error sits under `result` too
		const reason = data?.error || raw?.result?.error || raw?.error || "no variable data returned";
		throw new Error(`live variable read failed: ${reason}`);
	}
	return data;
}

/**
 * The file's variables: live, or from the plugin's snapshot when the live read
 * fails. `staleWarning` is set when the snapshot was used, except in FigJam and
 * Slides, which have no variables to be out of date.
 *
 * With `snapshotFallback: false` a failed live read throws instead (a caller
 * that asked for a re-read must not be handed the old data).
 */
export async function readBridgeVariables(
	connector: VariableReader,
	fileKey?: string,
	opts: { snapshotFallback?: boolean } = {},
): Promise<{ data: any; staleWarning?: string }> {
	try {
		return { data: await readVariablesLive(connector, fileKey) };
	} catch (liveErr) {
		if (opts.snapshotFallback === false) throw liveErr;
		const raw = await connector.getVariablesFromPluginUI(fileKey);
		const data = raw?.result?.variables ? raw.result : raw;
		if (!data || data.success === false || !Array.isArray(data.variables)) throw liveErr;
		if (data.editorType === "figjam" || data.editorType === "slides") return { data };
		const reason = (liveErr instanceof Error ? liveErr.message : String(liveErr)).replace(
			/^live variable read failed: /,
			"",
		);
		return {
			data,
			staleWarning:
				`These variables are the snapshot the Desktop Bridge plugin took when it opened, because the live read failed (${reason}). ` +
				`Variables created or changed since then are missing or old. Pass refreshCache: true to read again.`,
		};
	}
}
