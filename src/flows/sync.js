// `/model-config sync` — make models.json's model list match what the endpoint
// currently serves: add what appeared, remove what disappeared, repair what
// drifted.
//
// `check` deliberately only reports (and repairs parameters). Sync is the one
// that changes membership, so it is a separate command with a separate opt-in.
//
// Two safety rules, both load-bearing:
//
//   1. Removal requires a *successful* probe. `planProvider` already returns an
//      empty `vanished` list when the endpoint could not be reached, so a
//      gateway that is briefly down can never wipe a configuration.
//   2. Runtime providers are skipped entirely. Their model list is produced by
//      another extension at refresh time; models.json holds a static fallback
//      that is supposed to differ from live data.
//
// Nothing is written unless --all or --only was given: the plan is printed
// first, because it names models that are about to be deleted.
import { USAGE_TEXT, onlyIds, parseOptions, restrictOptions, wantsWrite } from "../args.js";
import { ZERO_COST } from "../const.js";
import { readModelsConfig } from "../json-file.js";
import { loadOfficialData } from "../official.js";
import { canPrompt, errorMessage, notify } from "../output.js";
import { modelsJsonPath } from "../paths.js";
import { mutateJson } from "../safe-write.js";
import { fetchModelMeta, probeKey, uniqueById } from "../probe.js";
import { SOURCE_LABEL, resolveModelMeta } from "../resolve.js";
import { noProbeProviders } from "../user-config.js";
import { applyScopeUpdate } from "../scope.js";
import { isRuntimeProvider, readUserConfig, removeFromHiddenModels, runtimeProviders } from "../user-config.js";
import { planProvider } from "./check.js";

const RUNTIME_SKIP = "运行时供应商，模型列表由另一个扩展管理";

// A gateway that just got a new key can list hundreds of additions; a plan with
// two hundred `+` lines is unreadable and just pushes the summary off screen.
const MAX_PLAN_ADD_LINES = 20;

function emptyRow(plan, extra) {
	return { ...plan, unreachable: false, runtime: false, added: [], removed: [], changed: [], candidates: [], ...extra };
}

function describeAdded({ def, sources }) {
	const efforts = def.thinkingLevelMap ? Object.values(def.thinkingLevelMap).filter(Boolean) : [];
	return (
		`      + ${def.id}  ctx=${def.contextWindow} (${SOURCE_LABEL[sources.contextWindow]})` +
		`  max=${def.maxTokens} (${SOURCE_LABEL[sources.maxTokens]})` +
		`${def.reasoning ? `  reasoning (${SOURCE_LABEL[sources.reasoning]})${efforts.length ? ` [${efforts.join("/")}]` : ""}` : ""}` +
		`${def.input.includes("image") ? `  +image (${SOURCE_LABEL[sources.vision]})` : ""}`
	);
}

// Plan only; throws for a provider id that does not exist or an --only id the
// endpoint never offered (both are typos worth stopping on).
export async function planSync({ pids, only, fetchImpl = fetch } = {}) {
	const config = readModelsConfig();
	const providers = config.providers ?? {};
	const runtime = runtimeProviders();
	const targets = pids && pids.length ? pids : Object.keys(providers);

	const missing = targets.filter((pid) => !providers[pid]);
	if (missing.length) throw new Error(`models.json 里没有这个供应商：${missing.join("、")}`);
	if (!targets.length) throw new Error("models.json 里还没有任何供应商");
	// Same as planAdd: an empty --only is a typo, not "add everything and prune
	// the rest", which would silently delete every unlisted model.
	if (only !== undefined && !only.length) throw new Error("--only 需要至少一个模型 id");

	// Models the user deleted by hand stay deleted: sync's job is to mirror the
	// endpoint, but a deliberate removal is recorded in hiddenModels and wins
	// over the endpoint. An unparseable model-config.json must stop sync rather
	// than silently lose that gate: the next --all would resurrect deleted models.
	const noProbeSet = noProbeProviders();
	const userConfig = readUserConfig();
	if (userConfig.error) throw new Error(userConfig.error);
	const hiddenModels = userConfig.hiddenModels;
	const hiddenSet = (pid) => new Set(Array.isArray(hiddenModels?.[pid]) ? hiddenModels[pid] : []);

	// One models.dev request shared by every endpoint; each probe runs in parallel
	// with it (see planProvider).
	const official = loadOfficialData({ fetchImpl });
	const plans = await Promise.all(
		targets.map((pid) =>
			planProvider({
				pid,
				provider: providers[pid],
				official,
				fetchImpl,
				noProbe: providers[pid]?.noProbe === true || noProbeSet.has(pid.toLowerCase()),
			}),
		),
	);
	const officialData = (await official) ?? {};

	const rows = await Promise.all(
		plans.map(async (plan) => {
			// A noProbe provider is exactly "do not refresh models from this
			// endpoint": sync exists to pull from the endpoint, so there is
			// nothing for it here. Reporting keeps the row visible instead of
			// letting the provider look broken.
			if (plan.noProbe) return emptyRow(plan, { skipped: "已配置 noProbe：不从该端点刷新模型" });
			if (plan.skipped) {
				// `check` treats a provider with no static list as runtime-managed and says
				// nothing. For sync that missing list is exactly what is worth filling —
				// a hand-written `{ baseUrl, api, apiKey }` with no models — but only when
				// nothing else owns the provider.
				// `planProvider` returns only { pid, skipped } for a provider it never read,
				// so the entry itself has to come from the config.
				const provider = plan.provider ?? providers[plan.pid];
				const hasList = Array.isArray(provider?.models) && provider.models.length > 0;
				if (hasList || !provider?.baseUrl) return emptyRow({ ...plan, provider }, {});
				// Say why, rather than borrowing `check`'s "no static model list" wording:
				// the reason here is ownership, not an empty fallback.
				if (isRuntimeProvider(plan.pid, runtime)) {
					return emptyRow({ ...plan, provider }, { skipped: RUNTIME_SKIP });
				}
				let endpointList = [];
				let endpointErr;
				try {
					endpointList = await fetchModelMeta(provider.baseUrl, probeKey(provider, plan.pid), provider.api, { fetchImpl });
				} catch (err) {
					endpointErr = err;
				}
				if (endpointErr) return emptyRow({ ...plan, provider }, { unreachable: true, endpointErr });
				return emptyRow({ ...plan, provider }, { fillFromEmpty: true, endpointList: uniqueById(endpointList), skipped: undefined });
			}
			// A probe that failed proves nothing about which models exist. `check` still
			// repairs from models.dev / names in that case (it only reports), but sync
			// writes, so it must not act on a guess: skip the provider entirely.
			if (plan.endpointErr) return emptyRow(plan, { unreachable: true });
			return { ...plan, unreachable: false };
		}),
	);

	for (const row of rows) {
		if (row.skipped || row.unreachable) continue;
		const models = Array.isArray(row.provider.models) ? row.provider.models : [];
		const known = new Set(models.map((m) => m?.id).filter(Boolean));
		const hidden = hiddenSet(row.pid);
		const candidates = uniqueById(row.endpointList).filter((m) => !known.has(m.id));
		const wanted = only && only.length ? new Set(only) : undefined;
		// An ignored id named by --only is an explicit restore request; every other
		// ignored id is reported and left out.
		const selected = candidates.filter((m) => (wanted ? wanted.has(m.id) : !hidden.has(m.id)));
		const restored = new Set(selected.filter((m) => hidden.has(m.id)).map((m) => m.id));
		const resolve = (meta) => ({ meta, ...resolveModelMeta(meta.id, row.provider.api, meta, officialData) });
		row.candidates = candidates;
		row.added = selected.map(resolve);
		row.restoredIds = [...restored];
		row.hiddenCandidates = candidates
			.filter((m) => hidden.has(m.id) && !restored.has(m.id))
			.map(resolve);
		row.runtime = isRuntimeProvider(row.pid, runtime);
		row.removed = row.vanished ?? [];
		// A model that is about to be deleted must not also be listed as "to
		// repair": the repair would be a guess based on a name the endpoint no
		// longer serves, and reporting it twice is just noise.
		row.changed = (row.changes ?? []).filter((c) => !row.removed.includes(c.id));
	}

	// Only an id that no endpoint lists at all is an error; ids that already exist
	// in the configuration are accepted and simply add nothing.
	if (only && only.length) {
		const offered = new Set(
			rows.flatMap((r) => {
				if (r.skipped || r.unreachable) return [];
				const existing = Array.isArray(r.provider.models) ? r.provider.models : [];
				return [...r.candidates.map((m) => m.id), ...existing.map((m) => m?.id)];
			}),
		);
		const unknown = only.filter((id) => !offered.has(id));
		if (unknown.length) throw new Error(`所有端点都不提供这些模型：${unknown.join("、")}`);
	}

	return { targets, rows, only };
}

export function renderSyncPlan(plan, { prune = true } = {}) {
	const blocks = plan.rows.map((row) => {
		if (row.skipped) return `- ${row.pid}：跳过（${row.skipped}）`;
		if (row.runtime) return `- ${row.pid}：跳过（${RUNTIME_SKIP}）`;
		if (row.unreachable) {
			return (
				`- ${row.pid} (${row.provider.baseUrl})\n` +
				`    端点无法读取：${errorMessage(row.endpointErr)}\n` +
				"    已跳过：sync 不做猜测，也绝不删除无法核实的东西"
			);
		}

		const lines = [`- ${row.pid} (${row.provider.baseUrl})`];
		const removed = prune ? row.removed : [];
		if (row.fillFromEmpty) lines.push("    该供应商还没有模型列表，将从端点补全");
		if (row.added.length) {
			lines.push(`    ${row.added.length} 个新模型`);
			const shown = row.added.slice(0, MAX_PLAN_ADD_LINES);
			lines.push(...shown.map(describeAdded));
			if (row.added.length > shown.length) {
				lines.push(`      … 及其余 ${row.added.length - shown.length} 个（--only <ids> 可以只挑这些中的若干）`);
			}
		}
		if (removed.length) {
			lines.push(`    ${removed.length} 个模型端点已不再提供（将删除）`);
			lines.push(...removed.map((id) => `      - ${id}`));
		} else if (row.removed.length && !prune) {
			lines.push(`    ${row.removed.length} 个已下线模型被保留（--no-prune）`);
		}
		if (row.changed.length) {
			lines.push(`    ${row.changed.length} 个模型待修复`);
			lines.push(...row.changed.map((c) => `      ~ ${c.id}: ${c.diffs.join("，")}`));
		}
		if (row.restoredIds?.length) lines.push(`    已从忽略名单恢复：${row.restoredIds.join("、")}`);
		if (row.hiddenCandidates?.length) {
			lines.push(
				`    ${row.hiddenCandidates.length} 个模型在忽略名单里，未添加：` +
					`${row.hiddenCandidates.map((m) => m.meta.id).join("、")}（--only <ids> 可恢复）`,
			);
		}
		if (lines.length === 1) lines.push("    已同步");
		return lines.join("\n");
	});
	return `模型列表同步：\n${blocks.join("\n")}`;
}

function pendingChanges(plan, prune) {
	return plan.rows.filter(
		(row) =>
			!row.skipped &&
			!row.runtime &&
			!row.unreachable &&
			(row.added.length || row.changed.length || (prune && row.removed.length)),
	);
}

// The only place sync touches disk.
export async function applySync(ctx, plan, { prune = true } = {}) {
	const touched = [];
	let written;
	try {
		// The mutation runs against a document re-read under the lock, so a provider
		// edited or removed while the probes ran is handled from current state.
		written = mutateJson(ctx, modelsJsonPath(), readModelsConfig, "models.json", (config) => {
			touched.length = 0;
			config.providers ??= {};

			for (const row of pendingChanges(plan, prune)) {
				const provider = config.providers[row.pid];
				// Re-read: the provider may have been removed while the probes ran.
				if (!provider) continue;
				const removeSet = new Set(prune ? row.removed : []);
				// Align by model id, not by index: the provider's list may have been edited
				// while the plan's confirm dialogs were open, and index alignment would then
				// write repaired metadata onto the wrong model.
				const planned = new Map(
					(Array.isArray(row.provider.models) ? row.provider.models : [])
						.map((model, index) => [model?.id, row.newModels?.[index] ?? model]),
				);
				// A provider with no model list at all has nothing to keep or repair.
				const existing = Array.isArray(provider.models) ? provider.models : [];
				const kept = existing
					.filter((model) => !removeSet.has(model?.id))
					.map((model) => (model?.id && planned.get(model.id)) || model);
				// cost first and last, as in add: pi-ai's calculateCost dereferences it.
				provider.models = [...kept, ...row.added.map(({ def }) => ({ cost: { ...ZERO_COST }, ...def }))];
				touched.push(row.pid);
			}

			if (!touched.length) {
				// "Already in sync" would be a lie when an endpoint could not be read.
				const unreadable = plan.rows.filter((row) => !row.skipped && row.unreachable);
				notify(
					ctx,
					unreadable.length
						? `什么都没改：${unreadable.map((r) => r.pid).join("、")} 无法读取。`
						: "没什么可做的：已经同步。",
				);
				return undefined;
			}
			return config;
		});
	} catch (err) {
		notify(ctx, `写入 models.json 失败：${errorMessage(err)}`, "error");
		return [];
	}
	if (!written) return [];

	const summary = pendingChanges(plan, prune)
		.filter((row) => touched.includes(row.pid))
		.map((row) => `${row.pid} (+${row.added.length} -${prune ? row.removed.length : 0} ~${row.changed.length})`);
	notify(ctx, `已写入 models.json（保留备份），同步了 ${summary.join("、")}。`);

	// Restored models leave the ignore list, or the next sync would skip them again.
	const restored = pendingChanges(plan, prune).filter((row) => touched.includes(row.pid) && row.restoredIds?.length);
	if (restored.length) {
		removeFromHiddenModels(ctx, restored.map((row) => ({ pid: row.pid, ids: row.restoredIds })));
	}

	try {
		await ctx.modelRegistry.refresh({ providers: touched });
	} catch (err) {
		notify(ctx, `已写入，但注册表刷新失败（重启后会加载）：${errorMessage(err)}`, "warning");
	}
	for (const pid of touched) applyScopeUpdate(ctx, pid);
	notify(ctx, "用 /model 选择模型；模型列表可能要新会话才会刷新。");
	return touched;
}

export async function syncFlow(ctx, { argv, fetchImpl = fetch } = {}) {
	const options = restrictOptions(
		"sync",
		argv ? parseOptions(argv) : { flags: new Set(), values: {}, positional: [] },
		new Set(["all", "yes", "apply", "dry-run", "no-prune", "help"]),
		new Set(["only"]),
	);
	if (options.flags.has("help")) return notify(ctx, USAGE_TEXT);

	const prune = !options.flags.has("no-prune");
	let plan;
	try {
		plan = await planSync({ pids: options.positional, only: onlyIds(options), fetchImpl });
	} catch (err) {
		return notify(ctx, `sync 失败：${errorMessage(err)}`, "error");
	}

	notify(ctx, renderSyncPlan(plan, { prune }));

	if (!wantsWrite(options)) {
		// Menu path (no arguments): the user cannot pass --all here, so the consent
		// dialog IS the writer flag — it names every change, deletions included.
		if ((!argv || argv.length === 0) && canPrompt(ctx)) {
			// Hidden models the endpoint still serves are surfaced here: restoring is
			// a decision, so it gets its own question instead of riding along with
			// the write consent.
			const hiddenRows = plan.rows.filter(
				(row) => !row.skipped && !row.runtime && !row.unreachable && row.hiddenCandidates?.length,
			);
			if (hiddenRows.length) {
				const listing = hiddenRows
					.map((row) => `${row.pid}：${row.hiddenCandidates.map((m) => m.meta.id).join("、")}`)
					.join("\n");
				const restore = await ctx.ui.confirm(
					"忽略名单里的模型",
					`以下模型在忽略名单里，端点仍在提供：\n${listing}\n\n恢复添加，并从忽略名单移除吗？`,
				);
				if (restore) {
					for (const row of hiddenRows) {
						row.restoredIds = [...(row.restoredIds ?? []), ...row.hiddenCandidates.map((m) => m.meta.id)];
						row.added = [...row.added, ...row.hiddenCandidates];
						row.hiddenCandidates = [];
					}
				}
			}
			const pending = pendingChanges(plan, prune);
			if (!pending.length) return plan; // the plan already said: 已同步
			const doomedRows = prune
				? plan.rows.filter((row) => !row.skipped && !row.runtime && !row.unreachable && row.removed.length)
				: [];
			const summary = pending
				.map((row) => `${row.pid}：新增 ${row.added.length}、删除 ${prune ? row.removed.length : 0}、修复 ${row.changed.length}`)
				.join("\n");
			const doomedList = doomedRows.map((row) => `${row.pid}：${row.removed.join("、")}`).join("\n");
			const ok = await ctx.ui.confirm(
				"应用同步",
				`${summary}\n\n` +
					(doomedList ? `将删除以下模型：\n${doomedList}\n\n` : "") +
					"写入 models.json？（会先备份）",
			);
			if (!ok) return notify(ctx, "已取消，什么都没写入。");
			return applySync(ctx, plan, { prune });
		}
		notify(
			ctx,
			"什么都没写入。加 --all 应用全部改动，或加 --only <ids> 只添加这些模型。",
		);
		return plan;
	}

	// Deletions are the irreversible half, so an interactive user is asked. A
	// scripted run proceeds: the caller has the plan in hand and asked for it.
	// (The menu path below passes its own consent through applySync's
	// `deleteConfirmed`, because its dialog already named every doomed model.)
	const doomed = prune
		? plan.rows.filter((row) => !row.skipped && !row.runtime && !row.unreachable && row.removed.length)
		: [];
	if (doomed.length && ctx?.hasUI && typeof ctx.ui?.confirm === "function") {
		const ok = await ctx.ui.confirm(
			"删除模型",
			`以下模型端点已不再提供：\n${doomed.map((row) => `${row.pid}：${row.removed.join("、")}`).join("\n")}\n\n` +
				"要从 models.json 里删除吗？（会先备份）",
		);
		if (!ok) return notify(ctx, "已取消，什么都没写入。");
	}

	return applySync(ctx, plan, { prune });
}
