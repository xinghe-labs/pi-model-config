// Keeping settings.json's enabledModels in step with models.json.
//
// When enabledModels is non-empty the /model picker shows only those entries, so
// a newly added provider is invisible until it is listed. Adding is automatic;
// removing is confirmed with the user, because silently shrinking a list someone
// curated by hand is destructive.
import { SCOPED_RELOAD_HINT } from "./const.js";
import { readSettings } from "./json-file.js";
import { errorMessage, notify } from "./output.js";
import { settingsPath } from "./paths.js";
import { mutateJson } from "./safe-write.js";

const matchesProvider = (entry, providerId) =>
	typeof entry === "string" && entry.toLowerCase().startsWith(`${providerId.toLowerCase()}/`);

export function scopedEntriesFor(settings, providerId) {
	return Array.isArray(settings?.enabledModels) ? settings.enabledModels.filter((e) => matchesProvider(e, providerId)) : [];
}

export function applyScopeUpdate(ctx, providerId) {
	let written;
	try {
		written = mutateJson(ctx, settingsPath(), readSettings, "settings.json", (settings) => {
			const enabled = settings?.enabledModels;
			if (!Array.isArray(enabled) || enabled.length === 0) return undefined;
			if (enabled.some((p) => matchesProvider(p, providerId))) return undefined;
			settings.enabledModels = [...enabled, `${providerId}/*`];
			return settings;
		});
	} catch (err) {
		notify(ctx, `enabledModels not updated (writing settings.json failed): ${errorMessage(err)}`, "error");
		return false;
	}
	if (!written) return false;
	notify(ctx, `Added ${providerId}/* to enabledModels（settings.json backed up）; ${SCOPED_RELOAD_HINT}`, "info");
	return true;
}

export function removeScopeUpdate(ctx, providerId) {
	let written;
	try {
		written = mutateJson(ctx, settingsPath(), readSettings, "settings.json", (settings) => {
			if (!Array.isArray(settings?.enabledModels)) return undefined;
			const rest = settings.enabledModels.filter((e) => !matchesProvider(e, providerId));
			if (rest.length === settings.enabledModels.length) return undefined;
			settings.enabledModels = rest;
			return settings;
		});
	} catch (err) {
		notify(ctx, `enabledModels not persisted (writing settings.json failed): ${errorMessage(err)}`, "error");
		return false;
	}
	if (!written) return false;
	notify(ctx, `enabledModels cleaned up（settings.json backed up）; ${SCOPED_RELOAD_HINT}`, "info");
	return true;
}
