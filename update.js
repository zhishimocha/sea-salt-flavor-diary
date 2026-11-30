export const UPDATE_CACHE_MS = 6 * 60 * 60 * 1000;

export function parseVersionResponse(data) {
    const known = Boolean(
        data
        && typeof data.isUpToDate === 'boolean'
        && typeof data.currentCommitHash === 'string'
        && data.currentCommitHash
        && typeof data.remoteUrl === 'string'
        && data.remoteUrl
    );
    return {
        known,
        available: known ? !data.isUpToDate : null,
    };
}

export function readFreshCache(raw, version, now = Date.now()) {
    try {
        const value = typeof raw === 'string' ? JSON.parse(raw) : raw;
        if (!value || value.version !== version) return null;
        if (!Number.isFinite(value.checkedAt) || now - value.checkedAt >= UPDATE_CACHE_MS) return null;
        if (typeof value.available !== 'boolean') return null;
        return value;
    } catch {
        return null;
    }
}

export function installedVersionChanged(runtimeVersion, installedVersion) {
    return Boolean(installedVersion && installedVersion !== runtimeVersion);
}
