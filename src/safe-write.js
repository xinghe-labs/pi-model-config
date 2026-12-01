// Writing Pi's config files: backup, lock, atomic replace — in that order.
//
// Every flow does read → mutate → write, and two pi sessions doing it at once
// lose one edit entirely: the second write replaces the whole file with a
// document computed from the pre-first-write state. `mutateJson` closes that by
// re-reading inside the lock, so `mutate` never sees the snapshot the flow
// started with.
//
// This module owns the policy (backup + lock + warn); json-file.js owns the
// mechanics (atomic write, backup rotation, O_EXCL lock). Keeping `notify` out
// of json-file.js is what lets the mechanics stay testable without a UI context.
import fs from "node:fs";
import { backupFile, withFileLock, writeJson } from "./json-file.js";
import { notify, warnBackup } from "./output.js";

// A lock that could not be had in time is not fatal — the write still happens,
// because refusing to save the user's edit is worse than the race it prevents.
// It is reported because a silently unlocked write is exactly the bug this file
// exists to prevent, and the user should know the guarantee was not in force.
export function warnLock(ctx, locked, label) {
	if (locked) return;
	notify(
		ctx,
		`${label} 被另一个会话占用超过 5 秒，本次写入没有加锁：同时的修改仍可能互相覆盖。`,
		"warning",
	);
}

// Permissions that let any user on the machine read the file.
const WORLD_READABLE = 0o044;

// One warning per file per mode, not per write: `check --fix` audits and then
// writes the same file, and repeating the identical sentence twice reads like a
// bug. A mode change legitimately re-arms it.
const modeWarned = new Set();

// True when the document holds a non-empty apiKey anywhere in it. Walking the
// tree instead of checking known paths keeps this working for provider shapes we
// do not model yet; the files are small, so the cost does not matter.
function holdsSecret(node) {
	if (Array.isArray(node)) return node.some(holdsSecret);
	if (!node || typeof node !== "object") return false;
	for (const [key, value] of Object.entries(node)) {
		if (/^api_?key$/i.test(key) && typeof value === "string" && value.trim() !== "") return true;
		if (holdsSecret(value)) return true;
	}
	return false;
}

// models.json holds apiKeys and is created with the default umask, so it can end
// up 0644: readable by every user on the machine, and its backups inherit that.
// Warned, never fixed — silently chmod-ing a file the user may have deliberately
// shared is not this extension's call. The exact command is given so fixing it
// is one paste.
export function warnFileMode(ctx, p, doc, label) {
	let mode;
	try {
		mode = fs.statSync(p).mode & 0o777;
	} catch {
		return;
	}
	if ((mode & WORLD_READABLE) === 0) return;
	if (!holdsSecret(doc)) return;
	const key = `${p}\u0000${mode}`;
	if (modeWarned.has(key)) return;
	modeWarned.add(key);
	notify(
		ctx,
		`${label} 的权限是 ${mode.toString(8).padStart(4, "0")}：本机其他用户可读，而文件里有 apiKey（备份也继承了同样的权限）。建议：chmod 600 ${p}`,
		"warning",
	);
}

// Read → mutate → backup → write, all under the cross-process lock.
//
// `mutate` receives the freshly read document and returns the document to write,
// or nothing to leave the file alone (having said why, if the user needs to
// know). Returns whether anything was written. Read and write errors propagate:
// each flow words its own failure message.
export function mutateJson(ctx, p, read, label, mutate) {
	const { locked, value } = withFileLock(p, () => {
		const doc = read();
		warnFileMode(ctx, p, doc, label);
		const next = mutate(doc);
		if (next === undefined) return false;
		warnBackup(ctx, backupFile(p), label);
		writeJson(p, next);
		return true;
	});
	warnLock(ctx, locked, label);
	return value;
}
