// The lock exists to stop two sessions from losing each other's edits, so the
// test has to run two real processes: a lock that only works inside one module
// graph would pass any in-process test and still lose data in the field.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const ROOT = path.resolve(import.meta.dirname, "..");
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pmc-lock-"));
process.env.PI_CODING_AGENT_DIR = dir;

const MODELS = path.join(dir, "models.json");

function reset(content = "{}\n") {
	fs.writeFileSync(MODELS, content);
	fs.rmSync(`${MODELS}.lock`, { force: true });
}

// One "session": read → think → mutate → write, the window the lock must close.
// The spin keeps both processes inside their read-modify-write at the same time;
// without it they would serialize by luck and the test would prove nothing.
function session(pid, spinMs) {
	const code = `
		const { mutateJson } = await import(${JSON.stringify(path.join(ROOT, "src/safe-write.js"))});
		const { readModelsConfig } = await import(${JSON.stringify(path.join(ROOT, "src/json-file.js"))});
		const { modelsJsonPath } = await import(${JSON.stringify(path.join(ROOT, "src/paths.js"))});
		mutateJson({ hasUI: false }, modelsJsonPath(), readModelsConfig, "models.json", (config) => {
			const until = Date.now() + ${spinMs};
			while (Date.now() < until) { /* hold the window open */ }
			config.providers ??= {};
			config.providers[${JSON.stringify(pid)}] = { baseUrl: "http://example.test", models: [] };
			return config;
		});
	`;
	return new Promise((resolve) => {
		const child = spawn(process.execPath, ["--input-type=module", "-e", code], {
			env: { ...process.env, PI_CODING_AGENT_DIR: dir },
			stdio: ["ignore", "pipe", "pipe"],
		});
		let stderr = "";
		child.stderr.on("data", (chunk) => {
			stderr += chunk;
		});
		child.on("close", (status) => resolve({ status, stderr }));
	});
}

test("two processes adding different providers both survive", async () => {
	reset();
	const results = await Promise.all([session("alpha", 120), session("beta", 120)]);
	for (const { status, stderr } of results) {
		assert.equal(status, 0, stderr);
	}
	const config = JSON.parse(fs.readFileSync(MODELS, "utf8"));
	assert.deepEqual(Object.keys(config.providers).sort(), ["alpha", "beta"]);
});

test("the lock is released when the write is done", async () => {
	reset();
	const { status } = await session("solo", 0);
	assert.equal(status, 0);
	assert.equal(fs.existsSync(`${MODELS}.lock`), false);
});

test("a lock left by a dead process does not block the next write", async () => {
	reset();
	// pid 2**22+1 is above any real pid, so kill(pid, 0) answers ESRCH.
	fs.writeFileSync(`${MODELS}.lock`, "4194305");
	const { status, stderr } = await session("after-crash", 0);
	assert.equal(status, 0, stderr);
	assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(MODELS, "utf8")).providers), ["after-crash"]);
	assert.equal(fs.existsSync(`${MODELS}.lock`), false);
});

test("mutate returning nothing leaves the file untouched", async () => {
	reset('{"providers":{"keep":{"baseUrl":"http://example.test"}}}\n');
	const { mutateJson } = await import("../src/safe-write.js");
	const { readModelsConfig } = await import("../src/json-file.js");
	const { modelsJsonPath } = await import("../src/paths.js");
	const before = fs.readFileSync(MODELS, "utf8");
	const backupsBefore = fs.readdirSync(dir).filter((entry) => entry.startsWith("models.json.bak-")).length;
	const written = mutateJson({ hasUI: false }, modelsJsonPath(), readModelsConfig, "models.json", () => undefined);
	assert.equal(written, false);
	assert.equal(fs.readFileSync(MODELS, "utf8"), before);
	// No write means no backup either: a no-op must not churn the backup set.
	assert.equal(fs.readdirSync(dir).filter((entry) => entry.startsWith("models.json.bak-")).length, backupsBefore);
});
