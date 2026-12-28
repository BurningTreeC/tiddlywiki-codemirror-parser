"use strict";

/*
 * Build-time patch applier.
 *
 * Guarantees that vendored CodeMirror dependencies carry our local fixes
 * regardless of which package manager installed node_modules:
 *   - pnpm applies patches at install time via the `patchedDependencies`
 *     entry in pnpm-workspace.yaml (used by the CI plugin build).
 *   - This script makes the *build* self-sufficient for npm (and any other)
 *     installs, so `npm run build:plugins` always produces patched output.
 *
 * It is idempotent: if the patch is already applied (e.g. by pnpm at install
 * time) it is skipped. If the package is in any other state, usually because it
 * still carries an older version of the patch, the build stops, so that it can't
 * silently bundle outdated code.
 */

const fs = require("fs");
const path = require("path");
const { execFileSync, spawnSync } = require("child_process");

const root = path.resolve(__dirname, "..");

const patches = [
	{
		name: "@replit/codemirror-minimap",
		// File to patch, relative to node_modules/<name>
		target: "dist/index.js",
		// Patch file (pnpm format: paths relative to the package root)
		patch: "patches/@replit__codemirror-minimap@0.5.2.patch",
		// Leading path components to strip (a/dist/index.js -> dist/index.js)
		strip: 1
	}
];

// Check whether the patch could be applied (or with "-R", reverted) without
// changing any files. Fuzz is off, so that an older version can't match.
function dryRun(pkgDir, strip, input, direction) {
	const result = spawnSync("patch", ["--dry-run", "-F0", direction, "-f", "-p" + strip, "-d", pkgDir], { input });
	if (result.error) {
		throw result.error;
	}
	return result.status === 0;
}

for (const p of patches) {
	const pkgDir = path.join(root, "node_modules", p.name);
	const targetFile = path.join(pkgDir, p.target);
	const patchFile = path.join(root, p.patch);

	if (!fs.existsSync(targetFile)) {
		console.warn(`[patch] ${p.name} is not installed; skipping`);
		continue;
	}
	if (!fs.existsSync(patchFile)) {
		console.warn(`[patch] missing patch file ${p.patch}; skipping`);
		continue;
	}

	const input = fs.readFileSync(patchFile);
	if (dryRun(pkgDir, p.strip, input, "-R")) {
		console.log(`[patch] ${p.name} already patched`);
		continue;
	}
	if (!dryRun(pkgDir, p.strip, input, "-N")) {
		console.error(`[patch] ${p.name} doesn't match ${p.patch}, it probably has an older version of the patch.`);
		console.error("[patch] Reinstall the dependencies with \"npm ci\" (or \"pnpm install --force\") and build again.");
		process.exit(1);
	}

	console.log(`[patch] applying ${p.patch} to ${p.name}`);
	execFileSync("patch", ["-p" + p.strip, "-d", pkgDir], {
		input,
		stdio: ["pipe", "inherit", "inherit"]
	});
}
