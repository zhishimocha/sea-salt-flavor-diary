import test from 'node:test';
import assert from 'node:assert/strict';
import {
    importData,
    normalizeSettings,
    reconcileItems,
    snapshotFingerprint,
    snapshotItems,
} from '../core.js';

test('reconcileItems keeps the latest bodies while restoring order and switches', () => {
    const current = [
        { id: 'a', scriptName: 'A', replaceString: 'new A', disabled: true },
        { id: 'b', scriptName: 'B', replaceString: 'new B', disabled: false },
        { id: 'c', scriptName: 'New item', replaceString: 'brand new', disabled: false },
    ];
    const saved = [
        { id: 'b', name: 'B', enabled: false },
        { id: 'a', name: 'A', enabled: true },
    ];
    const result = reconcileItems(current, saved, (item, enabled) => ({ ...item, disabled: !enabled }));
    assert.deepEqual(result.map(item => item.id), ['b', 'a', 'c']);
    assert.equal(result[0].replaceString, 'new B');
    assert.equal(result[0].disabled, true);
    assert.equal(result[1].replaceString, 'new A');
    assert.equal(result[1].disabled, false);
    assert.equal(result[2].replaceString, 'brand new');
});

test('name fallback survives regenerated IDs', () => {
    const result = reconcileItems(
        [{ id: 'new-id', scriptName: 'Same name', disabled: false }],
        [{ id: 'old-id', name: 'Same name', enabled: false }],
        (item, enabled) => ({ ...item, disabled: !enabled }),
    );
    assert.equal(result[0].id, 'new-id');
    assert.equal(result[0].disabled, true);
});

test('snapshotItems stores references, switches and order but no body', () => {
    const source = [{ id: 'r1', scriptName: 'Regex', findRegex: '/secret/', replaceString: 'body', disabled: false }];
    assert.deepEqual(snapshotItems(source), [{ id: 'r1', name: 'Regex', enabled: true }]);
});

test('fingerprint ignores timestamps', () => {
    const a = { presetName: 'A', capturedAt: '2026-01-01', prompts: [] };
    const b = { presetName: 'A', capturedAt: '2026-12-01', prompts: [] };
    assert.equal(snapshotFingerprint(a), snapshotFingerprint(b));
});

test('settings migration preserves data and fills safe defaults', () => {
    const value = normalizeSettings({ characters: { one: { flavors: [] } }, theme: 'unknown' });
    assert.equal(value.schemaVersion, 1);
    assert.equal(value.theme, 'day');
    assert.equal(value.autoReloadAfterUpdate, true);
    assert.ok(value.characters.one);
});

test('invalid import is rejected', () => {
    assert.throws(() => importData({ format: 'something-else' }), /不是/);
});
