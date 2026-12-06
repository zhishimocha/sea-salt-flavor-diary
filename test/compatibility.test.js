import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const reference = [
    path.resolve(root, '..', 'reference-src'),
    path.resolve(root, '..', '..', 'reference-src'),
].find(candidate => fs.existsSync(candidate)) || path.resolve(root, '..', 'reference-src');

test('manifest is installable by SillyTavern 1.16', () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
    assert.equal(manifest.js, 'index.js');
    assert.equal(manifest.css, 'style.css');
    assert.equal(manifest.minimum_client_version, '1.16.0');
    assert.equal(manifest.version, '1.2.3');
    assert.equal(manifest.display_name, '海盐预设档案');
});

test('night argyle keeps its checks and overlays dashed crossing lines', () => {
    const css = fs.readFileSync(path.join(root, 'style.css'), 'utf8');
    assert.match(css, /repeating-conic-gradient/);
    assert.match(css, /\.ssfd-window::before\s*\{[^}]*#bfa36b26[^}]*background-position:\s*34px 0, 34px 0;[^}]*mask-image:\s*repeating-linear-gradient\(90deg, #000 0 6px, transparent 6px 8px\)/s);
});

test('preset filter and pointer sorting are present without changing apply semantics', () => {
    const source = fs.readFileSync(path.join(root, 'index.js'), 'utf8');
    assert.match(source, /data-preset-filter/);
    assert.match(source, /label: '全部预设'/);
    assert.doesNotMatch(source, /全部预设（\$\{state\.flavors\.length\}）/);
    assert.doesNotMatch(source, /当前预设（/);
    assert.doesNotMatch(source, /我的风味收藏/);
    assert.doesNotMatch(source, /ssfd-current-card/);
    assert.match(source, /ssfd-active-badge/);
    assert.match(source, /ssfd-active-badge">\u4f7f\u7528\u4e2d/);
    assert.doesNotMatch(source, /\u2b50 \u5f53\u524d\u98ce\u5473/);
    assert.doesNotMatch(source, /fa-solid fa-check/);
    assert.doesNotMatch(source, /isDefault \? '★' : '♡'/);
    assert.match(source, /pointerdown/);
    assert.match(source, /setPointerCapture/);
    assert.match(source, /reorderVisibleFlavors/);
    assert.match(source, /applyFlavor\(card\.dataset\.flavorId\)/);
});

test('comparison, notes and character copy stay isolated from apply flow', () => {
    const source = fs.readFileSync(path.join(root, 'index.js'), 'utf8');
    assert.match(source, /data-compare/);
    assert.match(source, /compareFlavorSwitches/);
    assert.match(source, /data-note/);
    assert.match(source, /openCopyModal/);
    assert.match(source, /copyFlavorToCharacter/);
    assert.match(source, /presetPromptGroups/);
    assert.match(source, /getCompletionPresetByName/);
    assert.match(source, /arrangePromptDifferences/);
    assert.doesNotMatch(source, /ST-BaiBai-Tools|from ['"].*baibai/i);
    const comparisonBody = source.slice(source.indexOf('function openComparisonModal'), source.indexOf('function copyTargets'));
    assert.doesNotMatch(comparisonBody, /applySnapshot\(/);
});

test('cross-character copy uses tappable pressed-state rows instead of host-styled checkboxes', () => {
    const source = fs.readFileSync(path.join(root, 'index.js'), 'utf8');
    const css = fs.readFileSync(path.join(root, 'style.css'), 'utf8');
    assert.match(source, /data-copy-flavor[^>]*aria-pressed/);
    assert.match(source, /data-copy-role[^>]*aria-pressed/);
    assert.match(source, /addEventListener\('click'/);
    assert.doesNotMatch(source, /data-copy-(?:flavor|role) type="checkbox"/);
    assert.doesNotMatch(source, /ssfd-select-mark[^>]*>✓</);
    assert.match(css, /\.ssfd-copy-modal \.ssfd-select-row\.is-selected/);
    assert.match(css, /\.ssfd-select-row\.is-selected \.ssfd-select-mark/);
});

test('role selection keeps controls visible while only the role list scrolls', () => {
    const source = fs.readFileSync(path.join(root, 'index.js'), 'utf8');
    const css = fs.readFileSync(path.join(root, 'style.css'), 'utf8');
    assert.match(source, /ssfd-copy-modal is-role-step/);
    assert.match(css, /\.ssfd-copy-modal\.is-role-step\s*\{[^}]*display:\s*flex;[^}]*flex-direction:\s*column;[^}]*overflow:\s*hidden;/s);
    assert.match(css, /\.ssfd-copy-modal\.is-role-step \.ssfd-role-list\s*\{[^}]*flex:\s*1 1 auto;[^}]*min-height:\s*0;[^}]*overflow-y:\s*auto;/s);
    assert.match(css, /\.ssfd-copy-modal\.is-role-step \.ssfd-role-list\s*\{[^}]*align-content:\s*start;[^}]*grid-auto-rows:\s*max-content;/s);
});

test('comparison entry shares one row with the preset filter and stays on the left', () => {
    const source = fs.readFileSync(path.join(root, 'index.js'), 'utf8');
    const css = fs.readFileSync(path.join(root, 'style.css'), 'utf8');
    const markup = source.slice(source.indexOf('function presetFilterMarkup'), source.indexOf('function savedCards'));
    assert.ok(markup.indexOf('data-compare') < markup.indexOf('data-preset-filter'));
    assert.match(css, /\.ssfd-preset-filter-wrap\s*\{[^}]*display:\s*grid;[^}]*grid-template-columns:\s*minmax\(0, 1fr\) minmax\(0, 2fr\);/s);
});

test('comparison modal is touch-scrollable within the compact parent window', () => {
    const css = fs.readFileSync(path.join(root, 'style.css'), 'utf8');
    assert.match(css, /\.ssfd-compare-modal,[\s\S]*?max-height:\s*calc\(100% - 24px\);[\s\S]*?overflow-y:\s*auto;[\s\S]*?touch-action:\s*pan-y;/);
});

test('mobile spacing and save modal stay centered', () => {
    const css = fs.readFileSync(path.join(root, 'style.css'), 'utf8');
    assert.match(css, /\.ssfd-collection \+ \.ssfd-save\s*\{[^}]*margin-top:\s*14px !important;/s);
    assert.match(css, /\.ssfd-modal:not\(\[hidden\]\)\s*\{[^}]*align-items:\s*center !important;[^}]*justify-content:\s*center !important;/s);
    assert.match(css, /\.ssfd-modal-card input\s*\{[^}]*text-align:\s*center;/s);
});

test('all expected 1.16 integration points exist in pinned source', { skip: !fs.existsSync(reference) }, () => {
    const script = fs.readFileSync(path.join(reference, 'st-1.16-script.js'), 'utf8');
    const extensions = fs.readFileSync(path.join(reference, 'st-1.16-extensions.js'), 'utf8');
    const presets = fs.readFileSync(path.join(reference, 'st-1.16-preset-manager.js'), 'utf8');
    const openai = fs.readFileSync(path.join(reference, 'st-1.16-openai.js'), 'utf8');
    const regex = fs.readFileSync(path.join(reference, 'st-1.16-regex-engine.js'), 'utf8');

    for (const symbol of ['characters', 'eventSource', 'event_types', 'getRequestHeaders', 'isGenerating', 'main_api', 'saveSettingsDebounced', 'this_chid']) {
        assert.match(script, new RegExp(`\\b${symbol}\\b`), `missing ${symbol}`);
    }
    assert.match(extensions, /export const extension_settings/);
    assert.match(presets, /export function getPresetManager/);
    assert.match(openai, /oai_settings/);
    assert.match(openai, /export let promptManager/);
    for (const symbol of ['getScriptsByType', 'isPresetScriptsAllowed', 'isScopedScriptsAllowed', 'SCRIPT_TYPES']) {
        assert.match(regex, new RegExp(`export (?:function|const) ${symbol}`), `missing ${symbol}`);
    }
});

test('native update watcher guards automatic reloads', () => {
    const source = fs.readFileSync(path.join(root, 'index.js'), 'utf8');
    assert.match(source, /bindNativeUpdateWatcher/);
    assert.match(source, /waitUntilGenerationEnds/);
    assert.match(source, /UPDATE_RELOAD_GUARD_KEY/);
    assert.doesNotMatch(source, /api\.github\.com|raw\.githubusercontent\.com/);
});

test('extension settings drawer entry is removed while user-facing names stay unified', () => {
    const source = fs.readFileSync(path.join(root, 'index.js'), 'utf8');
    assert.doesNotMatch(source, /ensureSettingsEntry|bindSettingsEntry|ssfd-extension-title/);
    assert.match(source, /removeLegacySettingsEntry/);
    assert.match(source, /<h2>海盐预设档案<\/h2>/);
    assert.match(source, /<span>海盐预设档案<\/span>/);
    assert.match(source, /☆ 海盐预设档案/);
});

test('removed floating shortcut does not leave runtime code behind', () => {
    const source = fs.readFileSync(path.join(root, 'index.js'), 'utf8');
    assert.doesNotMatch(source, /ssfd-floating-button|ensureFloatingButton|data-ssfd-pinned|data-pin/);
});

test('entry file never calls preset or character persistence writers', () => {
    const source = fs.readFileSync(path.join(root, 'index.js'), 'utf8');
    assert.doesNotMatch(source, /writePresetExtensionField/);
    assert.doesNotMatch(source, /writeExtensionField/);
    assert.doesNotMatch(source, /savePreset\s*\(/);
    assert.doesNotMatch(source, /deleteCharacter/);
});
