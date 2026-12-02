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
    assert.equal(manifest.version, '1.0.12');
    assert.equal(manifest.display_name, '海盐预设档案');
});

test('night argyle lines cross the middle of the diamonds', () => {
    const css = fs.readFileSync(path.join(root, 'style.css'), 'utf8');
    assert.match(css, /background-position:\s*34px 0, 34px 0, 0 0 !important;/);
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
    assert.doesNotMatch(source, /fa-solid fa-check/);
    assert.doesNotMatch(source, /isDefault \? '★' : '♡'/);
    assert.match(source, /pointerdown/);
    assert.match(source, /setPointerCapture/);
    assert.match(source, /reorderVisibleFlavors/);
    assert.match(source, /applyFlavor\(card\.dataset\.flavorId\)/);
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
