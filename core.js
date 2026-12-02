export const SCHEMA_VERSION = 1;
export const FILTER_ALL = 'all';
export const FILTER_CURRENT = 'current';
export const FILTER_PRESET_PREFIX = 'preset:';

export function clone(value) {
    return value == null ? value : JSON.parse(JSON.stringify(value));
}

export function makeId(prefix = 'flavor') {
    const random = globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(16).slice(2)}`;
    return `${prefix}-${random}`;
}

export function normalizeSettings(raw = {}) {
    const value = raw && typeof raw === 'object' ? raw : {};
    value.schemaVersion = SCHEMA_VERSION;
    value.theme = ['day', 'night'].includes(value.theme) ? value.theme : 'day';
    value.autoReloadAfterUpdate = value.autoReloadAfterUpdate !== false;
    value.characters = value.characters && typeof value.characters === 'object' ? value.characters : {};
    return value;
}

export function normalizeCharacterState(raw = {}, meta = {}) {
    const value = raw && typeof raw === 'object' ? raw : {};
    value.name = meta.name || value.name || '未命名角色';
    value.avatar = meta.avatar || value.avatar || '';
    value.defaultFlavorId = value.defaultFlavorId || null;
    value.activeFlavorId = value.activeFlavorId || null;
    value.flavors = Array.isArray(value.flavors) ? value.flavors : [];
    value.draft = value.draft && value.draft.snapshot ? value.draft : null;
    return value;
}

export function itemId(item) {
    return String(item?.id ?? item?.identifier ?? item?.scriptId ?? '');
}

export function itemName(item) {
    return String(item?.name ?? item?.scriptName ?? item?.identifier ?? item?.findRegex ?? '未命名');
}

export function snapshotItems(items = [], enabledResolver = item => !item?.disabled) {
    return items.map(item => ({
        id: itemId(item),
        name: itemName(item),
        enabled: Boolean(enabledResolver(item)),
    })).filter(item => item.id || item.name);
}

/**
 * Reorders current objects from a saved reference-only list. The objects themselves
 * always come from current state, so prompt/regex bodies stay on their latest version.
 * New objects that did not exist when the flavor was saved are retained at the end.
 */
export function reconcileItems(current = [], saved = [], applyEnabled = (item, enabled) => ({ ...item, disabled: !enabled })) {
    const unused = [...current];
    const result = [];

    for (const reference of saved) {
        let index = unused.findIndex(item => itemId(item) && itemId(item) === String(reference.id || ''));
        if (index < 0 && reference.name) {
            index = unused.findIndex(item => itemName(item) === reference.name);
        }
        if (index < 0) continue;
        const [latest] = unused.splice(index, 1);
        result.push(applyEnabled(latest, Boolean(reference.enabled)));
    }

    result.push(...unused);
    return result;
}

function stable(value) {
    if (Array.isArray(value)) return value.map(stable);
    if (value && typeof value === 'object') {
        return Object.keys(value).sort().reduce((output, key) => {
            if (!['capturedAt', 'savedAt'].includes(key)) output[key] = stable(value[key]);
            return output;
        }, {});
    }
    return value;
}

export function snapshotFingerprint(snapshot) {
    return JSON.stringify(stable(snapshot || {}));
}

export function findFlavor(characterState, id) {
    return characterState?.flavors?.find(flavor => flavor.id === id) || null;
}

export function flavorPresetName(flavor) {
    return String(flavor?.snapshot?.presetName || '历史配置');
}

export function presetCounts(flavors = []) {
    const counts = new Map();
    for (const flavor of flavors) {
        const name = flavorPresetName(flavor);
        counts.set(name, (counts.get(name) || 0) + 1);
    }
    return counts;
}

export function filterFlavors(flavors = [], filter = FILTER_ALL, currentPresetName = '') {
    if (filter === FILTER_ALL) return [...flavors];
    const presetName = filter === FILTER_CURRENT
        ? String(currentPresetName || '')
        : filter.startsWith(FILTER_PRESET_PREFIX)
            ? filter.slice(FILTER_PRESET_PREFIX.length)
            : '';
    return flavors.filter(flavor => flavorPresetName(flavor) === presetName);
}

/**
 * Reorders only the visible subset while keeping every hidden flavor in its
 * original slot. This gives the full list and every preset filter one shared
 * order without disturbing other presets while a filter is active.
 */
export function reorderVisibleFlavors(flavors = [], orderedVisibleIds = []) {
    const byId = new Map(flavors.map(flavor => [flavor.id, flavor]));
    const visibleIds = new Set(orderedVisibleIds.filter(id => byId.has(id)));
    const ordered = [];
    const used = new Set();

    for (const id of orderedVisibleIds) {
        if (!visibleIds.has(id) || used.has(id)) continue;
        ordered.push(byId.get(id));
        used.add(id);
    }
    for (const flavor of flavors) {
        if (visibleIds.has(flavor.id) && !used.has(flavor.id)) ordered.push(flavor);
    }

    let index = 0;
    return flavors.map(flavor => visibleIds.has(flavor.id) ? ordered[index++] : flavor);
}

export function upsertFlavor(characterState, { id = null, name, snapshot }) {
    const now = new Date().toISOString();
    const existing = id ? findFlavor(characterState, id) : null;
    if (existing) {
        existing.name = name || existing.name;
        existing.snapshot = clone(snapshot);
        existing.updatedAt = now;
        return existing;
    }
    const flavor = {
        id: makeId(),
        name: name?.trim() || '未命名风味',
        snapshot: clone(snapshot),
        createdAt: now,
        updatedAt: now,
    };
    characterState.flavors.push(flavor);
    return flavor;
}

export function exportData(settings) {
    return {
        format: 'sea-salt-flavor-diary',
        version: SCHEMA_VERSION,
        exportedAt: new Date().toISOString(),
        data: clone(normalizeSettings(settings)),
    };
}

export function importData(payload) {
    if (!payload || payload.format !== 'sea-salt-flavor-diary' || !payload.data) {
        throw new Error('这不是「海盐预设档案」导出文件。');
    }
    return normalizeSettings(clone(payload.data));
}
