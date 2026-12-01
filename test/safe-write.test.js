// The policy layer around writes: what the user is told when the safety net is
// weaker than it looks. Each case here is a silent lie that used to be possible.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { mutateJson, warnFileMode, warnLock } from "../src/safe-write.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pmc-safe-"));
process.env.PI_CODING_AGENT_DIR = dir;

// A fresh path per test: the mode warning is deduplicated per file, and a shared
// path would silently swallow the warning a later test is asserting on.
const target = (name) => path.join(dir, name);

function spy() {
	const seen = [];
	const ctx = { hasUI: true, ui: { notify: (text, level) => seen.push({ text, level }) } };
	return { ctx, seen };
}

const write = (p, content, mode) => {
	fs.writeFileSync(p, content);
	fs.chmodSync(p, mode);
	return JSON.parse(content);
};

const WITH_KEY = '{"providers":{"p":{"apiKey":"sk-secret"}}}';

test("a world-readable models.json holding an apiKey is reported with the fix", () => {
	const p = target("world-readable.json");
	const doc = write(p, WITH_KEY, 0o644);
	const { ctx, seen } = spy();
	warnFileMode(ctx, p, doc, "models.json");
	assert.equal(seen.length, 1);
	assert.match(seen[0].text, /0644/);
	assert.match(seen[0].text, /chmod 600/);
	assert.equal(seen[0].level, "warning");
});

test("the same content at 0600 is fine", () => {
	const p = target("private.json");
	const doc = write(p, WITH_KEY, 0o600);
	const { ctx, seen } = spy();
	warnFileMode(ctx, p, doc, "models.json");
	assert.deepEqual(seen, []);
});

test("a readable file with no key is not a finding", () => {
	const p = target("no-key.json");
	const doc = write(p, '{"providers":{"p":{"baseUrl":"http://example.test"}}}', 0o644);
	const { ctx, seen } = spy();
	warnFileMode(ctx, p, doc, "models.json");
	assert.deepEqual(seen, []);
});

test("an apiKey nested inside a provider's models still counts", () => {
	const p = target("nested.json");
	const doc = write(p, '{"providers":{"p":{"models":[{"id":"m","apiKey":"sk-secret"}]}}}', 0o644);
	const { ctx, seen } = spy();
	warnFileMode(ctx, p, doc, "models.json");
	assert.equal(seen.length, 1);
});

test("the same file is reported once, not on every write", () => {
	const p = target("repeat.json");
	const doc = write(p, WITH_KEY, 0o644);
	const { ctx, seen } = spy();
	warnFileMode(ctx, p, doc, "models.json");
	warnFileMode(ctx, p, doc, "models.json");
	assert.equal(seen.length, 1);
	// A different mode is a new fact, so it re-arms.
	fs.chmodSync(p, 0o664);
	warnFileMode(ctx, p, doc, "models.json");
	assert.equal(seen.length, 2);
});

test("an unlocked write says so instead of pretending it was safe", () => {
	const { ctx, seen } = spy();
	warnLock(ctx, true, "models.json");
	assert.deepEqual(seen, []);
	warnLock(ctx, false, "models.json");
	assert.equal(seen.length, 1);
	assert.match(seen[0].text, /没有加锁/);
	assert.equal(seen[0].level, "warning");
});

test("mutateJson reports the mode finding on the write path too", () => {
	const p = target("write-path.json");
	write(p, WITH_KEY, 0o644);
	const { ctx, seen } = spy();
	const written = mutateJson(ctx, p, () => JSON.parse(fs.readFileSync(p, "utf8")), "models.json", (doc) => {
		doc.providers.p.baseUrl = "http://example.test";
		return doc;
	});
	assert.equal(written, true);
	assert.ok(seen.some((entry) => /chmod 600/.test(entry.text)));
	assert.equal(JSON.parse(fs.readFileSync(p, "utf8")).providers.p.baseUrl, "http://example.test");
});
