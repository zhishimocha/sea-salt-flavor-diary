import test from 'node:test';
import assert from 'node:assert/strict';
import {
    UPDATE_CACHE_MS,
    installedVersionChanged,
    parseVersionResponse,
    readFreshCache,
} from '../update.js';

test('native version response only becomes known for a real git installation', () => {
    assert.deepEqual(parseVersionResponse({
        isUpToDate: false,
        currentCommitHash: 'abc123',
        remoteUrl: 'https://github.com/example/repo',
    }), { known: true, available: true });
    assert.deepEqual(parseVersionResponse({
        isUpToDate: true,
        currentCommitHash: '',
        remoteUrl: '',
    }), { known: false, available: null });
});

test('update cache is version-scoped and expires', () => {
    const now = 10_000_000;
    const cache = { version: '1.0.11', checkedAt: now - 1000, available: true };
    assert.deepEqual(readFreshCache(cache, '1.0.11', now), cache);
    assert.equal(readFreshCache(cache, '1.0.7', now), null);
    assert.equal(readFreshCache({ ...cache, checkedAt: now - UPDATE_CACHE_MS }, '1.0.11', now), null);
});

test('reload is considered only after the installed manifest changes', () => {
    assert.equal(installedVersionChanged('1.0.10', '1.0.11'), true);
    assert.equal(installedVersionChanged('1.0.7', '1.0.7'), false);
    assert.equal(installedVersionChanged('1.0.7', ''), false);
});
