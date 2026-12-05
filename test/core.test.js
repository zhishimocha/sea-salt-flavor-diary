import test from 'node:test';
import assert from 'node:assert/strict';
import {
    FILTER_CURRENT,
    FILTER_PRESET_PREFIX,
    arrangePromptDifferences,
    compareFlavorSwitches,
    copyFlavorToCharacter,
    exportData,
    filterFlavors,
    importData,
    normalizeCharacterState,
    normalizeSettings,
    presetCounts,
    reconcileItems,
    reorderVisibleFlavors,
    snapshotFingerprint,
    snapshotItems,
    upsertFlavor,
} from '../core.js';

function flavor(id, presetName) {
    return { id, name: id.toUpperCase(), snapshot: presetName ? { presetName } : {} };
}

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

test('preset filters are generated from saved snapshots and include legacy entries', () => {
    const flavors = [flavor('a', '预设一'), flavor('b', '预设一'), flavor('c', '预设二'), flavor('d')];
    assert.deepEqual([...presetCounts(flavors)], [['预设一', 2], ['预设二', 1], ['历史配置', 1]]);
    assert.deepEqual(filterFlavors(flavors, FILTER_CURRENT, '预设一').map(item => item.id), ['a', 'b']);
    assert.deepEqual(filterFlavors(flavors, `${FILTER_PRESET_PREFIX}预设二`, '预设一').map(item => item.id), ['c']);
});

test('filtered reorder preserves hidden preset positions and relative order', () => {
    const flavors = [flavor('a', '一'), flavor('x', '二'), flavor('b', '一'), flavor('y', '二'), flavor('c', '一')];
    const reordered = reorderVisibleFlavors(flavors, ['c', 'a', 'b']);
    assert.deepEqual(reordered.map(item => item.id), ['c', 'x', 'a', 'y', 'b']);
    assert.deepEqual(reordered.filter(item => item.snapshot.presetName === '二').map(item => item.id), ['x', 'y']);
});

test('full-list reorder and old array order remain directly serializable', () => {
    const flavors = [flavor('a', '一'), flavor('b', '二'), flavor('c', '一')];
    const reordered = reorderVisibleFlavors(flavors, ['c', 'b', 'a']);
    assert.deepEqual(reordered.map(item => item.id), ['c', 'b', 'a']);
    assert.deepEqual(normalizeSettings({ characters: { old: { flavors } } }).characters.old.flavors, flavors);
});

test('custom order survives export/import and remains character-local', () => {
    const first = [flavor('a', '一'), flavor('b', '二'), flavor('c', '一')];
    const second = [flavor('x', '三'), flavor('y', '三')];
    const settings = normalizeSettings({ characters: {
        first: { flavors: reorderVisibleFlavors(first, ['c', 'b', 'a']) },
        second: { flavors: second },
    } });
    const restored = importData(exportData(settings));
    assert.deepEqual(restored.characters.first.flavors.map(item => item.id), ['c', 'b', 'a']);
    assert.deepEqual(restored.characters.second.flavors.map(item => item.id), ['x', 'y']);
});

test('new flavors append to the end and deleting the final preset flavor removes its count', () => {
    const state = { flavors: [flavor('a', '一')] };
    const added = upsertFlavor(state, { name: '新风味', snapshot: { presetName: '二' } });
    assert.equal(state.flavors.at(-1), added);
    state.flavors = state.flavors.filter(item => item.id !== added.id);
    assert.deepEqual([...presetCounts(state.flavors)], [['一', 1]]);
});

test('legacy flavors gain an empty note without losing existing data', () => {
    const state = normalizeSettings({ characters: { old: { flavors: [{ id: 'a', name: 'A', snapshot: {} }] } } });
    const normalized = state.characters.old;
    // Character records are normalized lazily when opened, matching runtime behavior.
    const opened = normalizeCharacterState(normalized);
    assert.equal(opened.flavors[0].note, '');
    assert.equal(opened.flavors[0].name, 'A');
});

test('switch comparison reports only more and less enabled entries, not order', () => {
    const reference = { snapshot: {
        prompts: [{ id: 'a', name: '白月光文风', enabled: true }, { id: 'b', name: '慢热文风', enabled: false }],
        regex: { global: { items: [{ id: 'r', name: '身体反应 NSFW', enabled: true }] } },
    } };
    const target = { snapshot: {
        prompts: [{ id: 'b', name: '慢热文风', enabled: true }, { id: 'a', name: '白月光文风', enabled: false }],
        regex: { global: { items: [{ id: 'r', name: '身体反应 NSFW', enabled: false }] } },
    } };
    const result = compareFlavorSwitches(reference, target);
    assert.deepEqual({ more: result.prompts.more, less: result.prompts.less }, { more: ['慢热文风'], less: ['白月光文风'] });
    assert.deepEqual(result.regex[0].less, ['身体反应 NSFW']);
});

test('switch comparison falls back to names when saved item IDs change', () => {
    const reference = { snapshot: { prompts: [{ id: 'old', name: '同一条目', enabled: true }] } };
    const target = { snapshot: { prompts: [{ id: 'new', name: '同一条目', enabled: true }] } };
    const result = compareFlavorSwitches(reference, target).prompts;
    assert.deepEqual({ more: result.more, less: result.less }, { more: [], less: [] });
});

test('BaiBai prompt groups preserve group order and flatten single differences', () => {
    const diff = {
        entries: {
            more: [{ id: 'b', name: 'B', order: 1 }, { id: 'c', name: 'C', order: 2 }, { id: 'x', name: 'X', order: 3 }],
            less: [{ id: 'a', name: 'A', order: 0 }],
        },
    };
    const groups = {
        groups: [
            { id: 'later', name: '后组', order: 2 },
            { id: 'first', name: '先组', order: 0 },
        ],
        prompts: {
            a: { groupId: 'first' },
            b: { groupId: 'first' },
            c: { groupId: 'later' },
        },
    };
    const blocks = arrangePromptDifferences(diff, groups);
    assert.equal(blocks[0].type, 'group');
    assert.equal(blocks[0].name, '先组');
    assert.equal(blocks[0].count, 2);
    assert.deepEqual(blocks[0].items.map(item => item.name), ['A', 'B']);
    assert.deepEqual(blocks.slice(1).map(item => [item.type, item.name]), [['item', 'C'], ['item', 'X']]);
});

test('missing or invalid BaiBai grouping safely falls back', () => {
    const diff = { entries: { more: [{ id: 'a', name: 'A' }], less: [] } };
    assert.equal(arrangePromptDifferences(diff, null), null);
    assert.equal(arrangePromptDifferences(diff, { groups: [], prompts: {} }), null);
    assert.equal(arrangePromptDifferences(diff, { groups: [{ id: 'g', name: 'G' }], prompts: { a: { groupId: 'missing' } } }), null);
});

test('cross-character copy is independent and does not inherit status', () => {
    const source = { id: 'source', name: '少年感', note: '慢热剧情', snapshot: { prompts: [{ id: 'a', enabled: true }] } };
    const target = { defaultFlavorId: 'kept-default', activeFlavorId: 'kept-active', flavors: [] };
    const copied = copyFlavorToCharacter(target, source);
    assert.notEqual(copied.id, source.id);
    assert.deepEqual(copied.snapshot, source.snapshot);
    copied.snapshot.prompts[0].enabled = false;
    assert.equal(source.snapshot.prompts[0].enabled, true);
    assert.equal(target.defaultFlavorId, 'kept-default');
    assert.equal(target.activeFlavorId, 'kept-active');
});


test('cross-character copy skips only same-name same-configuration duplicates', () => {
    const original = {
        id: 'source',
        name: '少年感',
        note: '原备注',
        snapshot: {
            presetName: '预设一',
            prompts: [{ id: 'a', enabled: true }, { id: 'b', enabled: false }],
            regex: { global: { items: [{ id: 'r', enabled: true }] } },
            capturedAt: '2026-01-01T00:00:00.000Z',
        },
    };
    const target = { flavors: [{
        id: 'existing',
        name: '少年感',
        note: '不同备注',
        snapshot: {
            presetName: '预设一',
            prompts: [{ id: 'a', enabled: true }, { id: 'b', enabled: false }],
            regex: { global: { items: [{ id: 'r', enabled: true }] } },
            capturedAt: '2026-02-01T00:00:00.000Z',
        },
    }] };

    assert.equal(copyFlavorToCharacter(target, original), null);
    assert.equal(target.flavors.length, 1);

    const sameNameDifferentConfig = structuredClone(original);
    sameNameDifferentConfig.snapshot.prompts[0].enabled = false;
    assert.ok(copyFlavorToCharacter(target, sameNameDifferentConfig));

    const differentNameSameConfig = structuredClone(original);
    differentNameSameConfig.name = '少年感二';
    assert.ok(copyFlavorToCharacter(target, differentNameSameConfig));
    assert.equal(target.flavors.length, 3);
});
