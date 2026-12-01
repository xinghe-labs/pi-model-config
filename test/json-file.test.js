import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { backupFile, readFileIfExists, readModelsConfig, readSettings, stripBom, stripJsonComments, writeJson } from "../src/json-file.js";
import { modelsJsonPath, settingsPath } from "../src/paths.js";

function withAgentDir(t) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pmc-json-"));
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = dir;
	t.after(() => {
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
		fs.rmSync(dir, { recursive: true, force: true });
	});
	return dir;
}

test("stripJsonComments removes line comments but not string contents", () => {
	const input = '{\n  // a comment\n  "url": "https://example.com//not-a-comment"\n}';
	assert.deepEqual(JSON.parse(stripJsonComments(input)), { url: "https://example.com//not-a-comment" });
});

test("stripJsonComments removes trailing commas", () => {
	assert.deepEqual(JSON.parse(stripJsonComments('{"a":[1,2,],}')), { a: [1, 2] });
});

test("stripJsonComments leaves escaped quotes intact", () => {
	const input = '{"a":"he said \\"// hi\\"","b":1,}';
	assert.deepEqual(JSON.parse(stripJsonComments(input)), { a: 'he said "// hi"', b: 1 });
});

test("stripBom removes only a leading BOM", () => {
	assert.equal(stripBom("\uFEFF{}"), "{}");
	assert.equal(stripBom("{}"), "{}");
	assert.equal(stripBom("\uFEFF\uFEFF{}"), "\uFEFF{}");
});

test("readModelsConfig accepts the JSONC pi accepts", (t) => {
	const dir = withAgentDir(t);
	fs.writeFileSync(path.join(dir, "models.json"), '{\n  // provider list\n  "providers": {"p": {"baseUrl": "https://x/v1",}},\n}\n');
	assert.deepEqual(readModelsConfig(), { providers: { p: { baseUrl: "https://x/v1" } } });
});

test("readModelsConfig returns an empty shell when the file is absent", (t) => {
	withAgentDir(t);
	assert.deepEqual(readModelsConfig(), { providers: {} });
});

test("readModelsConfig treats an empty or whitespace-only file as empty", (t) => {
	// An editor that truncated models.json to nothing must not wedge every flow
	// on "could not be parsed": there is nothing left in the file to protect.
	const dir = withAgentDir(t);
	fs.writeFileSync(path.join(dir, "models.json"), "");
	assert.deepEqual(readModelsConfig(), { providers: {} });
	fs.writeFileSync(path.join(dir, "models.json"), "  \n\t\n");
	assert.deepEqual(readModelsConfig(), { providers: {} });
});

test("readModelsConfig throws on a file it cannot parse", (t) => {
	const dir = withAgentDir(t);
	fs.writeFileSync(path.join(dir, "models.json"), "{ broken");
	assert.throws(() => readModelsConfig(), /could not be parsed/);
	// The message must say nothing was changed: overwriting an unreadable file
	// would destroy the user's keys.
	assert.throws(() => readModelsConfig(), /nothing was changed/);
});

test("readSettings tolerates a corrupt file instead of throwing", (t) => {
	const dir = withAgentDir(t);
	fs.writeFileSync(path.join(dir, "settings.json"), "{ broken");
	assert.equal(readSettings(), undefined);
});

test("readSettings does not accept comments", (t) => {
	const dir = withAgentDir(t);
	// pi's settings-manager is strict JSON; accepting more than pi does would let a
	// file we consider valid break the next pi start.
	fs.writeFileSync(path.join(dir, "settings.json"), '{\n // x\n "a": 1\n}');
	assert.equal(readSettings(), undefined);
});

test("readSettings reads a plain file and strips a BOM", (t) => {
	const dir = withAgentDir(t);
	fs.writeFileSync(path.join(dir, "settings.json"), '\uFEFF{"enabledModels":["a/*"]}');
	assert.deepEqual(readSettings(), { enabledModels: ["a/*"] });
});

test("writeJson writes indented JSON with a trailing newline", (t) => {
	const dir = withAgentDir(t);
	const target = path.join(dir, "out.json");
	writeJson(target, { a: 1 });
	const raw = fs.readFileSync(target, "utf8");
	assert.equal(raw, '{\n  "a": 1\n}\n');
});

test("writeJson is atomic and leaves no temp file", (t) => {
	const dir = withAgentDir(t);
	const target = path.join(dir, "out.json");
	writeJson(target, { a: 1 });
	writeJson(target, { a: 2 });
	assert.deepEqual(JSON.parse(fs.readFileSync(target, "utf8")), { a: 2 });
	assert.deepEqual(fs.readdirSync(dir).filter((f) => f.includes(".tmp")), []);
});

test("writeJson overwrites the old file rather than merging", (t) => {
	const dir = withAgentDir(t);
	const target = path.join(dir, "out.json");
	writeJson(target, { a: 1, b: 2 });
	writeJson(target, { a: 1 });
	assert.deepEqual(JSON.parse(fs.readFileSync(target, "utf8")), { a: 1 });
});

test("backupFile copies beside the original and does nothing when missing", (t) => {
	const dir = withAgentDir(t);
	const target = path.join(dir, "models.json");
	assert.deepEqual(backupFile(target), {}, "a missing file is a no-op success");
	assert.deepEqual(fs.readdirSync(dir), [], "a missing file must not create a backup");

	fs.writeFileSync(target, '{"providers":{}}');
	assert.deepEqual(backupFile(target), {}, "a successful backup reports nothing");
	const backups = fs.readdirSync(dir).filter((f) => f.startsWith("models.json.bak-"));
	assert.equal(backups.length, 1);
	assert.equal(fs.readFileSync(path.join(dir, backups[0]), "utf8"), '{"providers":{}}');
});

test("backupFile reports a copy failure instead of staying silent", (t) => {
	const dir = withAgentDir(t);
	// copyFileSync cannot copy a directory: a portable failure even as root.
	const target = path.join(dir, "not-a-file");
	fs.mkdirSync(target);
	const failed = backupFile(target);
	assert.equal(typeof failed.error, "string");
	assert.match(failed.error, /备份失败/);
	assert.deepEqual(
		fs.readdirSync(dir).filter((f) => f.includes(".bak-")),
		[],
		"a failed backup must not leave a partial copy",
	);
});

test("backupFile keeps only the newest five backups it created", (t) => {
	const dir = withAgentDir(t);
	const target = path.join(dir, "models.json");
	fs.writeFileSync(target, "current");
	for (const stamp of [
		"20260101000000000",
		"20260102000000000",
		"20260103000000000",
		"20260104000000000",
		"20260105000000000",
		"20260106000000000",
		"20260107000000000",
	]) {
		fs.writeFileSync(path.join(dir, `models.json.bak-${stamp}`), stamp);
	}
	// Not ours: no 17-digit stamp suffix, so it must survive pruning.
	fs.writeFileSync(path.join(dir, "models.json.bak"), "hand-made");

	assert.deepEqual(backupFile(target), {});
	const left = fs.readdirSync(dir).filter((f) => f.startsWith("models.json.bak-")).sort();
	// The four surviving fakes plus the fresh copy (its stamp is dynamic).
	assert.equal(left.length, 5);
	assert.deepEqual(left.slice(0, 4), [
		"models.json.bak-20260104000000000",
		"models.json.bak-20260105000000000",
		"models.json.bak-20260106000000000",
		"models.json.bak-20260107000000000",
	]);
	assert.match(left[4], /^models\.json\.bak-\d{17}$/);
	// The live copy plus the untouched hand-made backup.
	assert.equal(fs.readFileSync(path.join(dir, left[4]), "utf8"), "current");
	assert.equal(fs.readFileSync(path.join(dir, "models.json.bak"), "utf8"), "hand-made");
});

test("backupFile trims the 14-digit pile left by pre-rotation installs", (t) => {
	const dir = withAgentDir(t);
	const target = path.join(dir, "models.json");
	fs.writeFileSync(target, "current");
	// Older versions wrote second-precision stamps and never pruned them.
	for (const stamp of ["20250101000000", "20250102000000", "20250103000000", "20250104000000", "20250105000000"]) {
		fs.writeFileSync(path.join(dir, `models.json.bak-${stamp}`), stamp);
	}
	assert.deepEqual(backupFile(target), {});
	const left = fs.readdirSync(dir).filter((f) => f.startsWith("models.json.bak-")).sort();
	assert.equal(left.length, 5);
	assert.equal(left.includes("models.json.bak-20250101000000"), false, "the oldest legacy backup goes first");
});

test("backupFile never deletes a user file that merely starts with the backup prefix", (t) => {
	const dir = withAgentDir(t);
	const target = path.join(dir, "models.json");
	fs.writeFileSync(target, "current");
	for (const stamp of [
		"20260101000000000",
		"20260102000000000",
		"20260103000000000",
		"20260104000000000",
		"20260105000000000",
	]) {
		fs.writeFileSync(path.join(dir, `models.json.bak-${stamp}`), stamp);
	}
	// Hand-made snapshots whose suffix sorts BEFORE the current timestamp: the old
	// `startsWith` filter treated these as stale backups and deleted them.
	const userFiles = ["models.json.bak-1st-version", "models.json.bak-2024-12-25-old", "models.json.bak-before-scope-fix"];
	for (const name of userFiles) fs.writeFileSync(path.join(dir, name), "user");

	assert.deepEqual(backupFile(target), {});
	for (const name of userFiles) {
		assert.equal(fs.readFileSync(path.join(dir, name), "utf8"), "user", `${name} must survive pruning`);
	}
	assert.equal(fs.readdirSync(dir).filter((f) => /^models\.json\.bak-\d{17}$/.test(f)).length, 5);
});

test("backupFile warns when a clock rollback makes the fresh backup the oldest", (t) => {
	const dir = withAgentDir(t);
	const target = path.join(dir, "models.json");
	fs.writeFileSync(target, "REAL CURRENT CONFIG");
	// Backups written while the clock was ahead (NTP step, WSL/VM resume). The new
	// backup's stamp sorts below all of them.
	for (const stamp of [
		"20990101000000000",
		"20990102000000000",
		"20990103000000000",
		"20990104000000000",
		"20990105000000000",
	]) {
		fs.writeFileSync(path.join(dir, `models.json.bak-${stamp}`), "stale");
	}

	const result = backupFile(target);
	assert.match(result.warning ?? "", /时钟/);
	const left = fs.readdirSync(dir).filter((f) => /^models\.json\.bak-\d{17}$/.test(f));
	assert.equal(left.length, 5, "the count stays bounded");
	// The fresh copy is what a caller must be able to point at after a warning.
	assert.equal(left.filter((f) => !f.includes("2099")).length, 1);
	assert.equal(fs.readFileSync(path.join(dir, left.find((f) => !f.includes("2099"))), "utf8"), "REAL CURRENT CONFIG");
});

test("writeJson sweeps temp files left by a killed write, but not a live one", (t) => {
	const dir = withAgentDir(t);
	const target = path.join(dir, "models.json");
	fs.writeFileSync(target, "{}");
	const stale = path.join(dir, ".models.json.9999.1700000000000.tmp");
	// A pid that is not ours: a name in the same millisecond must not collide with
	// the temp file writeJson itself creates for this call.
	const live = path.join(dir, `.models.json.9998.${Date.now()}.tmp`);
	fs.writeFileSync(stale, "half-written");
	fs.writeFileSync(live, "in flight");
	const old = new Date(Date.now() - 60 * 60 * 1000);
	fs.utimesSync(stale, old, old);
	// Some network/9p mounts (WSL's /mnt/d among them) drop or round mtimes, and
	// the sweep decides by mtime alone. Without this guard the test would fail for
	// a filesystem reason that has nothing to do with the code under test.
	if (Date.now() - fs.statSync(stale).mtimeMs < 60 * 60 * 1000) {
		t.skip("filesystem did not keep the backdated mtime");
		return;
	}

	writeJson(target, { a: 1 });
	assert.equal(fs.existsSync(stale), false, "an abandoned temp file must be collected");
	assert.equal(fs.existsSync(live), true, "a write in flight must not be touched");
});

test("writeJson preserves the original file's permissions", (t) => {
	if (process.platform === "win32") {
		// NTFS has no POSIX permission bits; chmod only toggles read-only there, so
		// the premise of this test (a restrictive mode survives a rewrite) cannot
		// even be set up. The atomic-rename behavior is still covered above.
		t.skip("no POSIX permission bits on Windows");
		return;
	}
	const dir = withAgentDir(t);
	const target = path.join(dir, "models.json");
	fs.writeFileSync(target, "{}");
	fs.chmodSync(target, 0o600);

	writeJson(target, { providers: {} });
	// models.json carries API keys; a rewrite must not widen a restrictive mode.
	assert.equal(fs.statSync(target).mode & 0o777, 0o600);
});

test("readFileIfExists distinguishes missing from unreadable", (t) => {
	const dir = withAgentDir(t);
	assert.equal(readFileIfExists(path.join(dir, "nope")), undefined);
	assert.throws(() => readFileIfExists(dir), /EISDIR/);
});

test("the path helpers follow PI_CODING_AGENT_DIR at call time", (t) => {
	const dir = withAgentDir(t);
	assert.equal(modelsJsonPath(), path.join(dir, "models.json"));
	assert.equal(settingsPath(), path.join(dir, "settings.json"));
});
