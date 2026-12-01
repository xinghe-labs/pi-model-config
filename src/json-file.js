// Reading and writing Pi's JSON files.
//
// models.json is JSONC (Pi tolerates comments and trailing commas) while
// settings.json is strict JSON. Both distinctions are Pi's, not ours, so they
// are reproduced faithfully: a file that parses for Pi must parse here, and a
// file that does not must abort before anything is written.
import fs from "node:fs";
import path from "node:path";
import { modelsJsonPath, settingsPath } from "./paths.js";

// Same approach as pi's dist/utils/json.js: strip `//` line comments and
// trailing commas only outside string literals.
export function stripJsonComments(input) {
	return input
		.replace(/"(?:\\.|[^"\\])*"|\/\/[^\n]*/g, (m) => (m[0] === '"' ? m : ""))
		.replace(/"(?:\\.|[^"\\])*"|,(\s*[}\]])/g, (m, tail) => tail ?? (m[0] === '"' ? m : ""));
}

// Same as pi's dist/utils/text.js: a leading BOM only.
export function stripBom(content) {
	return content.startsWith("\uFEFF") ? content.slice(1) : content;
}

// Cross-process mutual exclusion for read-modify-write sequences.
//
// Two pi sessions writing models.json at once both lose: each computes the new
// file from the state it read, so the second write replaces the first edit
// wholesale. The lock makes read → mutate → write atomic across processes.
//
// `<file>.lock` is created with O_EXCL, which the kernel makes atomic — there is
// no check-then-create window. Contention is retried briefly and then given up
// on: blocking a user's command forever over a stale lock is worse than the
// write it protects, so the caller is told it ran unlocked and carries on. A
// lock left behind by a killed process is recognised (dead pid, or older than
// LOCK_STALE_MS) and cleared, so one crash cannot wedge every later write.
const LOCK_TIMEOUT_MS = 5000;
const LOCK_STALE_MS = 30_000;

// Node has no sync sleep, and these sequences are synchronous by design (a
// config edit must not yield to another handler mid-mutation). Atomics.wait on
// a throwaway buffer is the standard way to block without burning a core.
function sleepSync(ms) {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function lockIsStale(lockPath) {
	let stat;
	try {
		stat = fs.statSync(lockPath);
	} catch {
		// Gone while we looked: the holder just released it, retry immediately.
		return true;
	}
	if (Date.now() - stat.mtimeMs > LOCK_STALE_MS) return true;
	let pid;
	try {
		pid = Number.parseInt(fs.readFileSync(lockPath, "utf8"), 10);
	} catch {
		return false;
	}
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		// Signal 0 sends nothing and only probes liveness.
		process.kill(pid, 0);
		return false;
	} catch (err) {
		// EPERM means it exists but belongs to another user: still alive.
		return err?.code === "ESRCH";
	}
}

// Runs fn under the lock and returns `{ locked, value }`. `locked: false` means
// the lock could not be had in time and fn ran anyway.
//
// Re-entrant within a process: a flow that locks models.json and then calls a
// helper that locks it again must not wait out the timeout on its own lock.
const heldLocks = new Set();

export function withFileLock(p, fn) {
	if (heldLocks.has(p)) return { locked: true, value: fn() };
	const lockPath = `${p}.lock`;
	const deadline = Date.now() + LOCK_TIMEOUT_MS;
	let fd;
	for (;;) {
		try {
			fd = fs.openSync(lockPath, "wx");
			break;
		} catch (err) {
			if (err?.code !== "EEXIST") throw err;
			if (lockIsStale(lockPath)) {
				fs.rmSync(lockPath, { force: true });
				continue;
			}
			if (Date.now() >= deadline) return { locked: false, value: fn() };
			sleepSync(5);
		}
	}
	try {
		// Diagnostic only: whoever finds this lock can tell whether its owner lives.
		fs.writeSync(fd, String(process.pid));
	} catch {
		/* the lock still works without a pid inside it */
	} finally {
		fs.closeSync(fd);
	}
	try {
		heldLocks.add(p);
		return { locked: true, value: fn() };
	} finally {
		heldLocks.delete(p);
		fs.rmSync(lockPath, { force: true });
	}
}

export function readFileIfExists(p) {
	try {
		return fs.readFileSync(p, "utf8");
	} catch (err) {
		if (err?.code === "ENOENT") return undefined;
		throw err;
	}
}

// Throws when the file exists but cannot be parsed. Callers must abort and write
// nothing: overwriting a file we failed to understand destroys the user's keys.
// A whitespace-only file is treated as "empty", not as corruption: an editor
// that truncated the file to nothing would otherwise wedge every flow here,
// and there is nothing left in it to protect.
export function readModelsConfig() {
	const raw = readFileIfExists(modelsJsonPath());
	if (raw === undefined || raw.trim() === "") return { providers: {} };
	try {
		return JSON.parse(stripJsonComments(stripBom(raw)));
	} catch (err) {
		throw new Error(
			`models.json could not be parsed (${err instanceof Error ? err.message : String(err)}). Fix that file first; nothing was changed.`,
		);
	}
}

// Matches pi's settings-manager: no comments allowed. An unreadable settings file
// is treated as "no settings" rather than an error, and is never written back.
export function readSettings() {
	const raw = readFileIfExists(settingsPath());
	if (raw === undefined) return undefined;
	try {
		return JSON.parse(stripBom(raw));
	} catch {
		return undefined;
	}
}

// Keep this many timestamped backups beside the file; older ones are pruned so
// a long-lived install does not accumulate a copy of every historical key.
const BACKUP_KEEP = 5;

// A backup is named `<file>.bak-<stamp>` and nothing else, where the stamp is
// exactly what this module writes: 17 digits now, 14 before millisecond precision
// was added. That shape is what identifies a file this module owns, and older
// 14-digit piles from pre-rotation installs are recognised so an upgrade can
// finally trim them. Any other `.bak-*` name — `models.json.bak-1st-version`, a
// hand-made snapshot, a backup made by another tool — does not match and is never
// deleted. A looser `startsWith` test silently destroyed user files whose suffix
// sorted before the current timestamp.
const OWN_BACKUP = /^(.+)\.bak-(\d{14}|\d{17})$/;

// A write in flight is `.<file>.<pid>.<ms>.tmp` in the same directory. A process
// killed between writing it and renaming it leaves one behind forever: the
// cleanup below only runs when the write throws. Pruning does not know about
// these names, so without a sweep they accumulate with no bound.
const TEMP_SUFFIX = /\.\d+\.\d+(?:\.\d+)?\.tmp$/;
const TEMP_MAX_AGE_MS = 10 * 60 * 1000;

// Two writes in the same millisecond from the same process would otherwise pick
// the same temp name, and the second rename would carry the first one's bytes.
let tempCounter = 0;

const tempPrefix = (p) => `.${path.basename(p)}.`;

// The backup created by the call in flight: kept out of the prune set, so a
// backup is never deleted by the very call that created it, and remembered with
// its stamp so the clock can be compared against the snapshots already on disk.
let pinnedBackup = null;

// Returns an empty object when the backup succeeded (or there was nothing to back
// up), `{ error }` when the copy itself failed, and `{ warning }` when the copy
// worked but could not be kept as the newest snapshot. Callers must surface both:
// a silent failed backup lets the write proceed without its safety net, and a
// silent clock-skew warning lets them claim a fresh backup that does not exist.
// Neither ever blocks the main flow.
export function backupFile(p) {
	const name = path.basename(p);
	let stamp;
	try {
		if (!fs.existsSync(p)) return {};
		// Millisecond precision: two writes in the same second would otherwise
		// silently overwrite each other's backup.
		stamp = new Date().toISOString().replace(/[-:T.]/g, "").slice(0, 17);
		fs.copyFileSync(p, `${p}.bak-${stamp}`);
	} catch (err) {
		return { error: `备份失败（${err instanceof Error ? err.message : String(err)}）` };
	}
	pinnedBackup = { entry: `${name}.bak-${stamp}`, stamp };
	let gap;
	try {
		gap = pruneBackups(p);
	} finally {
		pinnedBackup = null;
	}
	return gap ? { warning: gap } : {};
}

// Keeps the backup just taken plus the BACKUP_KEEP-1 newest of the others, so the
// count stays bounded at BACKUP_KEEP even when the clock made the fresh backup
// the oldest name on disk. Returns a warning when that happened: the file still
// has coverage, but not of the state being replaced, and claiming "备份已保留"
// would be a lie. Pruning never throws: it must not fail the flow it protects.
function pruneBackups(p) {
	if (!pinnedBackup) return undefined;
	let newer = false;
	try {
		const dir = path.dirname(p);
		const name = path.basename(p);
		const stale = fs
			.readdirSync(dir)
			.map((entry) => {
				const match = OWN_BACKUP.exec(entry);
				return match && match[1] === name ? { entry, stamp: match[2] } : undefined;
			})
			.filter(Boolean)
			.sort((a, b) => (a.stamp < b.stamp ? -1 : a.stamp > b.stamp ? 1 : 0));
		const others = stale.filter(({ entry }) => entry !== pinnedBackup.entry);
		// Anything stamped later than the backup just written means the clock moved
		// backwards between two writes: the fresh snapshot is not the newest state
		// and the caller must not report it as one.
		newer = others.some(({ stamp }) => stamp > pinnedBackup.stamp);
		const doomed = others.slice(0, Math.max(0, others.length - (BACKUP_KEEP - 1)));
		for (const { entry } of doomed) fs.rmSync(path.join(dir, entry), { force: true });
	} catch {
		return undefined;
	}
	if (newer) {
		return `系统时钟被回拨过：新备份 ${pinnedBackup.entry} 的时间戳早于现有备份，它已保留，但最新的备份不是这次写入前的状态`;
	}
	return undefined;
}

// Collects temp files left by a write that was killed before its rename. Only
// files older than TEMP_MAX_AGE_MS are touched: a live write in another process
// owns its temp file for milliseconds, never minutes. Best-effort — a directory
// that cannot be read is not worth failing a write over.
export function sweepTempFiles(p) {
	let removed = 0;
	try {
		const dir = path.dirname(p);
		const prefix = tempPrefix(p);
		for (const entry of fs.readdirSync(dir)) {
			if (!entry.startsWith(prefix) || !TEMP_SUFFIX.test(entry)) continue;
			const full = path.join(dir, entry);
			try {
				if (Date.now() - fs.statSync(full).mtimeMs < TEMP_MAX_AGE_MS) continue;
				fs.rmSync(full, { force: true });
				removed += 1;
			} catch {
				/* one stuck temp file must not stop the sweep */
			}
		}
	} catch {
		/* nothing to sweep */
	}
	return removed;
}

// Atomic write: a same-directory temp file, then rename. An interrupted write
// leaves the old file intact instead of a truncated one. The original file's
// permissions are preserved: models.json carries API keys, and a restrictive
// mode (e.g. 0600) must not silently widen to the process default on rewrite.
export function writeJson(p, data) {
	// The prefix is a constant of this module so a leftover from a killed write can
	// be recognised and collected later; see sweepTempFiles.
	const prefix = tempPrefix(p);
	sweepTempFiles(p);
	const tmp = path.join(path.dirname(p), `${prefix}${process.pid}.${Date.now()}.${tempCounter++}.tmp`);
	try {
		fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`);
		try {
			fs.chmodSync(tmp, fs.statSync(p).mode & 0o777);
		} catch {
			/* the target does not exist yet: keep the process default */
		}
		fs.renameSync(tmp, p);
	} catch (err) {
		try {
			fs.rmSync(tmp, { force: true });
		} catch {
			/* cleanup failure must not mask the real error */
		}
		throw err;
	}
}
