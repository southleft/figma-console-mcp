/**
 * Shared helpers for the Code Connect tests: fixture copies in temp folders,
 * inline-file views of fixtures, and a fake host for repoRoot checks.
 *
 * Fixtures are always copied before use so a test can't modify the checkout.
 * Names the repo's .gitignore would swallow are stored under placeholders and
 * renamed here (see tests/fixtures/codeconnect/README.md).
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { InlineFile } from "../../src/core/codeconnect/types";

export const FIXTURES = path.join(__dirname, "..", "fixtures", "codeconnect");

const RENAMES: Record<string, string> = {
	__dotenv__: ".env",
	__node_modules__: "node_modules",
	__dist__: "dist",
	__git__: ".git",
};

const tempDirs: string[] = [];

/** A fresh, realpath'd temp folder, removed by cleanupTempDirs(). */
export function makeTempDir(prefix = "cc-test-"): string {
	const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
	tempDirs.push(dir);
	return dir;
}

export function cleanupTempDirs(): void {
	while (tempDirs.length > 0) {
		const d = tempDirs.pop() as string;
		fs.rmSync(d, { recursive: true, force: true });
	}
}

function copyTree(src: string, dest: string): void {
	fs.mkdirSync(dest, { recursive: true });
	for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
		const target = path.join(dest, RENAMES[entry.name] ?? entry.name);
		const from = path.join(src, entry.name);
		if (entry.isDirectory()) copyTree(from, target);
		else if (entry.isFile()) {
			fs.copyFileSync(from, target);
			fs.chmodSync(target, fs.statSync(from).mode & 0o777);
		}
	}
}

/** Copy a fixture repo into a new temp folder and return the copy's realpath. */
export function copyFixture(name: string, into?: string): string {
	const dest = into ?? path.join(makeTempDir(), name);
	copyTree(path.join(FIXTURES, name), dest);
	return fs.realpathSync(dest);
}

/** Write files (repo-relative path → content) under `root`, creating folders. */
export function writeFiles(root: string, files: Record<string, string>): void {
	for (const [rel, content] of Object.entries(files)) {
		const abs = path.join(root, ...rel.split("/"));
		fs.mkdirSync(path.dirname(abs), { recursive: true });
		fs.writeFileSync(abs, content);
	}
}

/** A fixture's files as inline files (placeholders renamed), sorted by path. */
export function fixtureAsInline(name: string): InlineFile[] {
	const out: InlineFile[] = [];
	const walk = (dir: string, rel: string) => {
		for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
			const mapped = RENAMES[entry.name] ?? entry.name;
			const childRel = rel ? `${rel}/${mapped}` : mapped;
			const abs = path.join(dir, entry.name);
			if (entry.isDirectory()) walk(abs, childRel);
			else if (entry.isFile()) out.push({ path: childRel, content: fs.readFileSync(abs, "utf8") });
		}
	};
	walk(path.join(FIXTURES, name), "");
	return out.sort((a, b) => (a.path < b.path ? -1 : 1));
}

/** A host whose home folder is `home` (so tests never depend on the real one). */
export function fakeHost(home: string, envRoot?: string) {
	return { homedir: home, platform: process.platform, envRoot };
}

export const FILE_KEY = "AbCdEfGhIjKlMnOpQrStUv";

export function figmaUrl(nodeId: string, fileKey = FILE_KEY): string {
	return `https://www.figma.com/design/${fileKey}/Acme-UI?node-id=${nodeId.replace(/:/g, "-")}`;
}
