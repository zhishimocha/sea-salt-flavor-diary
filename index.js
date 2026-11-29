import {
    characters,
    eventSource,
    event_types,
    main_api,
    saveSettingsDebounced,
    this_chid,
} from '../../../../script.js';
import { extension_settings } from '../../../extensions.js';
import { getPresetManager } from '../../../preset-manager.js';
import { oai_settings, promptManager } from '../../../openai.js';
import {
    getScriptsByType,
    isPresetScriptsAllowed,
    isScopedScriptsAllowed,
    SCRIPT_TYPES,
} from '../../../extensions/regex/engine.js';
import {
    clone,
    exportData,
    findFlavor,
    importData,
    itemId,
    itemName,
    normalizeCharacterState,
    normalizeSettings,
    reconcileItems,
    snapshotFingerprint,
    snapshotItems,
    upsertFlavor,
} from './core.js';

const EXTENSION_KEY = 'seaSaltFlavorDiary';
const VERSION = '1.0.2';
const ROOT_ID = 'ssfd-root';
const MENU_ID = 'ssfd-menu-entry';
const FLOAT_ID = 'ssfd-floating-button';
const SETTINGS_ENTRY_ID = 'ssfd-settings-entry';
const POLL_MS = 900;

let currentCharacterKey = null;
let applying = false;
let pollTimer = null;
let draftSaveTimer = null;
let themeObserver = null;
let lastObservedFingerprint = '';

function settings() {
    extension_settings[EXTENSION_KEY] = normalizeSettings(extension_settings[EXTENSION_KEY]);
    return extension_settings[EXTENSION_KEY];
}

function persist() {
    saveSettingsDebounced();
}

function currentCharacter() {
    if (this_chid === undefined || this_chid === null || this_chid === '') return null;
    return Number.isInteger(Number(this_chid)) ? characters?.[Number(this_chid)] : null;
}

function characterKey(character = currentCharacter()) {
    if (!character) return null;
    return character.avatar || character.data?.avatar || character.name || null;
}

function characterState(create = true) {
    const character = currentCharacter();
    const key = characterKey(character);
    if (!key) return null;
    const all = settings().characters;
    if (!all[key] && !create) return null;
    all[key] = normalizeCharacterState(all[key], { name: character.name, avatar: character.avatar });
    return all[key];
}

function currentPresetInfo() {
    const apiId = main_api === 'koboldhorde' ? 'kobold' : main_api;
    const manager = getPresetManager(apiId);
    return {
        apiId,
        name: manager?.getSelectedPresetName?.() || '当前设置',
        manager,
    };
}

function promptReferences() {
    if (!promptManager?.activeCharacter) return [];
    const definitions = new Map((promptManager.serviceSettings?.prompts || []).map(prompt => [prompt.identifier, prompt]));
    const order = promptManager.getPromptOrderForCharacter(promptManager.activeCharacter) || [];
    return order.map(entry => ({
        id: String(entry.identifier || ''),
        name: definitions.get(entry.identifier)?.name || entry.identifier || '未命名条目',
        enabled: Boolean(entry.enabled),
    }));
}

function regexSource(type) {
    try {
        return getScriptsByType(type) || [];
    } catch (error) {
        console.warn('[海盐预设档案] 无法读取正则来源。', type, error);
        return [];
    }
}

function regexReferences(type) {
    return snapshotItems(regexSource(type), item => !item?.disabled);
}

function captureSnapshot() {
    const character = currentCharacter();
    const preset = currentPresetInfo();
    const scopedAllowed = character ? isScopedScriptsAllowed(character) : false;
    const presetAllowed = isPresetScriptsAllowed(preset.apiId, preset.name);
    return {
        apiId: preset.apiId,
        presetName: preset.name,
        prompts: promptReferences(),
        regex: {
            global: { allowed: true, items: regexReferences(SCRIPT_TYPES.GLOBAL) },
            scoped: { allowed: scopedAllowed, items: regexReferences(SCRIPT_TYPES.SCOPED) },
            preset: { allowed: presetAllowed, items: regexReferences(SCRIPT_TYPES.PRESET) },
        },
        capturedAt: new Date().toISOString(),
    };
}

function activeFlavor(state = characterState(false)) {
    return state ? findFlavor(state, state.activeFlavorId) : null;
}

function scheduleDraftCapture() {
    if (applying || !currentCharacterKey) return;
    clearTimeout(draftSaveTimer);
    draftSaveTimer = setTimeout(captureDraftIfChanged, 450);
}

function captureDraftIfChanged() {
    if (applying) return;
    const state = characterState(false);
    if (!state) return;
    const snapshot = captureSnapshot();
    const fingerprint = snapshotFingerprint(snapshot);
    if (fingerprint === lastObservedFingerprint) return;
    lastObservedFingerprint = fingerprint;
    const flavor = activeFlavor(state);
    if (flavor && fingerprint === snapshotFingerprint(flavor.snapshot)) return;
    if (state.draft && fingerprint === snapshotFingerprint(state.draft.snapshot)) return;
    state.draft = {
        snapshot,
        baseFlavorId: state.activeFlavorId || state.defaultFlavorId || null,
        savedAt: new Date().toISOString(),
    };
    persist();
    renderPanel();
}

function setAllowed(list, value, enabled) {
    if (!Array.isArray(list)) return;
    const index = list.indexOf(value);
    if (enabled && index < 0) list.push(value);
    if (!enabled && index >= 0) list.splice(index, 1);
}

function reconcileRegex(current, references) {
    return reconcileItems(current, references, (item, enabled) => ({ ...item, disabled: !enabled }));
}

async function applyPromptReferences(references = []) {
    if (!promptManager?.activeCharacter || !Array.isArray(references) || !references.length) return;
    const current = promptManager.getPromptOrderForCharacter(promptManager.activeCharacter) || [];
    const definitions = new Map((promptManager.serviceSettings?.prompts || []).map(prompt => [prompt.identifier, prompt]));
    const reconciled = reconcileItems(current, references, (entry, enabled) => ({ ...entry, enabled }));
    const valid = reconciled.filter(entry => definitions.has(entry.identifier));
    promptManager.removePromptOrderForCharacter(promptManager.activeCharacter);
    promptManager.addPromptOrderForCharacter(promptManager.activeCharacter, valid);
    saveSettingsDebounced();
    promptManager.renderDebounced?.();
}

function applyRegexReferences(snapshot) {
    const character = currentCharacter();
    const preset = currentPresetInfo();
    const globalItems = reconcileRegex(regexSource(SCRIPT_TYPES.GLOBAL), snapshot?.global?.items || []);
    extension_settings.regex = globalItems;

    if (character?.data) {
        character.data.extensions ||= {};
        const scopedItems = reconcileRegex(regexSource(SCRIPT_TYPES.SCOPED), snapshot?.scoped?.items || []);
        character.data.extensions.regex_scripts = scopedItems;
        extension_settings.character_allowed_regex ||= [];
        setAllowed(extension_settings.character_allowed_regex, character.avatar, Boolean(snapshot?.scoped?.allowed));
    }

    oai_settings.extensions ||= {};
    oai_settings.extensions.regex_scripts = reconcileRegex(regexSource(SCRIPT_TYPES.PRESET), snapshot?.preset?.items || []);
    extension_settings.preset_allowed_regex ||= {};
    extension_settings.preset_allowed_regex[preset.apiId] ||= [];
    setAllowed(extension_settings.preset_allowed_regex[preset.apiId], preset.name, Boolean(snapshot?.preset?.allowed));
    saveSettingsDebounced();
}

function waitForPreset(apiId, name, timeout = 3500) {
    return new Promise(resolve => {
        const manager = getPresetManager(apiId);
        if (manager?.getSelectedPresetName?.() === name) return resolve(true);
        let done = false;
        const finish = value => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            eventSource.removeListener?.(event_types.PRESET_CHANGED, onChanged);
            resolve(value);
        };
        const onChanged = data => {
            if (data?.apiId === apiId && data?.name === name) finish(true);
        };
        const timer = setTimeout(() => finish(manager?.getSelectedPresetName?.() === name), timeout);
        eventSource.on(event_types.PRESET_CHANGED, onChanged);
    });
}

async function selectPreset(snapshot) {
    const manager = getPresetManager(snapshot.apiId);
    if (!manager) throw new Error(`当前酒馆没有找到 ${snapshot.apiId} 预设管理器。`);
    if (manager.getSelectedPresetName() === snapshot.presetName) return;
    const value = manager.findPreset(snapshot.presetName);
    if (value === undefined || value === null) throw new Error(`预设「${snapshot.presetName}」已经不存在。`);
    const waiting = waitForPreset(snapshot.apiId, snapshot.presetName);
    manager.selectPreset(value);
    if (!await waiting) throw new Error(`切换到预设「${snapshot.presetName}」超时。`);
}

async function applySnapshot(snapshot, { flavorId = null, toast = true } = {}) {
    if (!snapshot || applying) return;
    const before = captureSnapshot();
    applying = true;
    setBusy(true);
    try {
        await selectPreset(snapshot);
        await new Promise(resolve => setTimeout(resolve, 80));
        await applyPromptReferences(snapshot.prompts);
        applyRegexReferences(snapshot.regex);
        const state = characterState();
        state.activeFlavorId = flavorId || state.activeFlavorId;
        lastObservedFingerprint = snapshotFingerprint(captureSnapshot());
        persist();
        renderPanel();
        if (toast) toastr.success('风味已经换好啦。', '海盐预设档案');
    } catch (error) {
        console.error('[海盐预设档案] 应用失败。', error);
        try {
            await selectPreset(before);
            await applyPromptReferences(before.prompts);
            applyRegexReferences(before.regex);
        } catch (rollbackError) {
            console.error('[海盐预设档案] 回滚失败。', rollbackError);
        }
        toastr.error(error?.message || String(error), '风味应用失败');
        throw error;
    } finally {
        applying = false;
        setBusy(false);
    }
}

async function applyFlavor(id) {
    const state = characterState();
    const flavor = findFlavor(state, id);
    if (!flavor) return;
    await applySnapshot(flavor.snapshot, { flavorId: flavor.id });
}

async function restoreDraft() {
    const state = characterState();
    if (!state?.draft?.snapshot) return;
    await applySnapshot(state.draft.snapshot, { flavorId: state.draft.baseFlavorId, toast: false });
    toastr.success('小草稿已经恢复。', '海盐预设档案');
}

async function applyDefaultForCurrentCharacter() {
    const state = characterState();
    const flavor = findFlavor(state, state.defaultFlavorId);
    state.activeFlavorId = flavor?.id || null;
    if (!flavor) {
        lastObservedFingerprint = snapshotFingerprint(captureSnapshot());
        renderPanel();
        return;
    }
    await applySnapshot(flavor.snapshot, { flavorId: flavor.id, toast: false });
}

function escapeHtml(value) {
    return String(value ?? '').replace(/[&<>'"]/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' }[char]));
}

function formatTime(value) {
    if (!value) return '';
    try {
        return new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(new Date(value));
    } catch {
        return '';
    }
}

function currentTheme() {
    if (settings().theme !== 'auto') return settings().theme;
    const raw = getComputedStyle(document.documentElement).getPropertyValue('--SmartThemeBlurTintColor')
        || getComputedStyle(document.body).backgroundColor;
    const numbers = raw.match(/[\d.]+/g)?.slice(0, 3).map(Number) || [255, 255, 255];
    const luminance = (numbers[0] * 0.2126 + numbers[1] * 0.7152 + numbers[2] * 0.0722) / 255;
    return luminance < 0.48 ? 'night' : 'day';
}

function applyTheme() {
    const root = document.getElementById(ROOT_ID);
    if (root) root.dataset.theme = currentTheme();
}

function savedCards(state) {
    if (!state.flavors.length) {
        return '<div class="ssfd-empty">先把现在这套搭配保存下来，它就会住进这里。</div>';
    }
    return state.flavors.map(flavor => {
        const selected = flavor.id === state.activeFlavorId;
        const isDefault = flavor.id === state.defaultFlavorId;
        return `<button class="ssfd-flavor-chip ${selected ? 'is-active' : ''}" data-flavor-id="${escapeHtml(flavor.id)}" type="button">
            <span class="ssfd-chip-icon">${isDefault ? '★' : '♡'}</span>
            <span>${escapeHtml(flavor.name)}</span>
            ${selected ? '<i class="fa-solid fa-check" aria-hidden="true"></i>' : ''}
        </button>`;
    }).join('');
}

function managementRows(state) {
    if (!state.flavors.length) return '<p class="ssfd-muted">还没有已保存风味。</p>';
    return state.flavors.map(flavor => `<div class="ssfd-manage-row" data-manage-id="${escapeHtml(flavor.id)}">
        <div><strong>${escapeHtml(flavor.name)}</strong><small>${escapeHtml(flavor.snapshot?.presetName || '当前预设')}</small></div>
        <div class="ssfd-row-actions">
            <button type="button" data-action="default" title="设为默认">${flavor.id === state.defaultFlavorId ? '★' : '☆'}</button>
            <button type="button" data-action="rename" title="重命名"><i class="fa-solid fa-pen"></i></button>
            <button type="button" data-action="delete" title="删除"><i class="fa-solid fa-trash"></i></button>
        </div>
    </div>`).join('');
}

function panelMarkup() {
    const state = characterState(false);
    const character = currentCharacter();
    if (!state || !character) {
        return `<div class="ssfd-window"><header class="ssfd-topbar"><span>🧩 SillyTavern · 插件</span><button data-close type="button">×</button></header><div class="ssfd-no-character">打开一个角色聊天后，就可以整理它的风味啦。</div></div>`;
    }
    const flavor = activeFlavor(state);
    const defaultFlavor = findFlavor(state, state.defaultFlavorId);
    const preset = currentPresetInfo();
    const draft = state.draft;
    return `<div class="ssfd-window">
        <header class="ssfd-topbar">
            <span><i class="fa-solid fa-puzzle-piece"></i> SillyTavern · 插件</span>
            <div>
                <button data-pin class="${settings().pinned ? 'is-on' : ''}" title="固定入口" type="button"><i class="fa-solid fa-thumbtack"></i></button>
                <button data-settings title="管理" type="button"><i class="fa-solid fa-gear"></i></button>
                <button data-close title="关闭" type="button"><i class="fa-solid fa-xmark"></i></button>
            </div>
        </header>
        <main class="ssfd-main">
            <section class="ssfd-title-card">
                <div class="ssfd-bow">୨୧</div>
                <h2>海盐预设档案</h2>
                <p>Sea Salt Preset Archive</p>
                <span>♥ 海盐奶糖 · 蓝调版 ♥</span>
            </section>
            <section class="ssfd-current-card">
                <div class="ssfd-label">⭐ 当前风味</div>
                <h3>${escapeHtml(flavor?.name || '未保存的自由搭配')}</h3>
                <p>🐾 ${escapeHtml(character.name)} · ${escapeHtml(preset.name)}</p>
                <div class="ssfd-sleep-cat">ᓚᘏᗢ <span>zzz</span></div>
                ${defaultFlavor ? `<small>默认搭配：${escapeHtml(defaultFlavor.name)}${flavor && flavor.id !== defaultFlavor.id ? ' · 本次临时使用' : ''}</small>` : '<small>还没有设置默认搭配</small>'}
            </section>
            <section class="ssfd-collection">
                <h4>🐾 我的风味收藏</h4>
                <div class="ssfd-chips">${savedCards(state)}</div>
            </section>
            ${draft ? `<button class="ssfd-draft" data-restore-draft type="button"><span>📝 未保存的小草稿</span><small>${formatTime(draft.savedAt)} · 点我恢复</small><i class="fa-solid fa-chevron-right"></i></button>` : ''}
            <button class="ssfd-save" data-save type="button"><span>＋ 保存当前搭配</span><b>🐾</b></button>
            <p class="ssfd-footnote">只保存开关与顺序，提示词和正则正文始终使用最新版。</p>
        </main>
        <aside class="ssfd-settings-sheet" hidden>
            <header><button data-back type="button"><i class="fa-solid fa-chevron-left"></i></button><h3>风味管理</h3></header>
            <section><label>显示主题</label><div class="ssfd-theme-group">
                <button data-theme="auto" class="${settings().theme === 'auto' ? 'is-active' : ''}" type="button">跟随酒馆</button>
                <button data-theme="day" class="${settings().theme === 'day' ? 'is-active' : ''}" type="button">海盐日间</button>
                <button data-theme="night" class="${settings().theme === 'night' ? 'is-active' : ''}" type="button">复古墨绿</button>
            </div></section>
            <section><label>已保存风味</label><div class="ssfd-manage-list">${managementRows(state)}</div></section>
            <section class="ssfd-data-actions"><label>数据</label><button data-export type="button">导出备份</button><button data-import type="button">导入备份</button><input data-import-file type="file" accept="application/json" hidden></section>
            <footer>V${VERSION} · SillyTavern 1.16+</footer>
        </aside>
        <div class="ssfd-busy" hidden><i class="fa-solid fa-spinner fa-spin"></i><span>正在调配风味…</span></div>
        <div class="ssfd-modal" hidden></div>
    </div>`;
}

function openPanel() {
    let root = document.getElementById(ROOT_ID);
    if (!root) {
        root = document.createElement('div');
        root.id = ROOT_ID;
        root.innerHTML = panelMarkup();
        document.body.append(root);
        bindPanel(root);
    } else {
        root.innerHTML = panelMarkup();
        bindPanel(root);
    }
    applyTheme();
    root.querySelector('.ssfd-window')?.focus?.();
}

function closePanel() {
    document.getElementById(ROOT_ID)?.remove();
}

function renderPanel() {
    const root = document.getElementById(ROOT_ID);
    if (!root) return;
    const sheetOpen = !root.querySelector('.ssfd-settings-sheet')?.hidden;
    root.innerHTML = panelMarkup();
    bindPanel(root);
    if (sheetOpen) root.querySelector('.ssfd-settings-sheet').hidden = false;
    applyTheme();
}

function setBusy(value) {
    const busy = document.querySelector(`#${ROOT_ID} .ssfd-busy`);
    if (busy) busy.hidden = !value;
}

function showModal({ title, value = '', placeholder = '', actions = [] }) {
    return new Promise(resolve => {
        const modal = document.querySelector(`#${ROOT_ID} .ssfd-modal`);
        if (!modal) return resolve(null);
        modal.hidden = false;
        modal.innerHTML = `<div class="ssfd-modal-card"><h3>${escapeHtml(title)}</h3>
            ${placeholder !== null ? `<input type="text" value="${escapeHtml(value)}" placeholder="${escapeHtml(placeholder)}" maxlength="36">` : ''}
            <div>${actions.map(action => `<button type="button" data-choice="${escapeHtml(action.value)}" class="${action.primary ? 'primary' : ''}">${escapeHtml(action.label)}</button>`).join('')}<button type="button" data-choice="cancel">取消</button></div></div>`;
        const input = modal.querySelector('input');
        input?.focus();
        input?.select();
        modal.querySelectorAll('[data-choice]').forEach(button => button.addEventListener('click', () => {
            const choice = button.dataset.choice;
            const text = input?.value?.trim() || '';
            modal.hidden = true;
            modal.innerHTML = '';
            resolve(choice === 'cancel' ? null : { choice, text });
        }));
    });
}

async function saveCurrent() {
    const state = characterState();
    const snapshot = captureSnapshot();
    const current = activeFlavor(state);
    if (current) {
        const result = await showModal({
            title: `保存「${current.name}」的改动`,
            value: current.name,
            placeholder: '给新风味取个名字',
            actions: [
                { value: 'overwrite', label: '覆盖保存', primary: true },
                { value: 'new', label: '另存新风味' },
            ],
        });
        if (!result) return;
        const flavor = result.choice === 'overwrite'
            ? upsertFlavor(state, { id: current.id, name: result.text || current.name, snapshot })
            : upsertFlavor(state, { name: result.text || `${current.name} · 新`, snapshot });
        state.activeFlavorId = flavor.id;
        state.defaultFlavorId ||= flavor.id;
    } else {
        const result = await showModal({ title: '保存当前搭配', value: '', placeholder: '例如：细腻日常', actions: [{ value: 'save', label: '收进风味收藏', primary: true }] });
        if (!result?.text) return toastr.warning('要先给这套风味取个名字。');
        const flavor = upsertFlavor(state, { name: result.text, snapshot });
        state.activeFlavorId = flavor.id;
        state.defaultFlavorId ||= flavor.id;
    }
    state.draft = null;
    lastObservedFingerprint = snapshotFingerprint(snapshot);
    persist();
    renderPanel();
    toastr.success('已经收进风味收藏。', '海盐预设档案');
}

function downloadJson(data, name) {
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = name;
    anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function bindPanel(root) {
    root.querySelector('[data-close]')?.addEventListener('click', closePanel);
    root.querySelector('[data-pin]')?.addEventListener('click', () => {
        settings().pinned = !settings().pinned;
        persist();
        ensureFloatingButton();
        renderPanel();
    });
    root.querySelector('[data-settings]')?.addEventListener('click', () => { root.querySelector('.ssfd-settings-sheet').hidden = false; });
    root.querySelector('[data-back]')?.addEventListener('click', () => { root.querySelector('.ssfd-settings-sheet').hidden = true; });
    root.querySelector('[data-save]')?.addEventListener('click', saveCurrent);
    root.querySelector('[data-restore-draft]')?.addEventListener('click', restoreDraft);
    root.querySelectorAll('[data-flavor-id]').forEach(button => button.addEventListener('click', () => applyFlavor(button.dataset.flavorId)));
    root.querySelectorAll('[data-theme]').forEach(button => button.addEventListener('click', () => {
        settings().theme = button.dataset.theme;
        persist();
        renderPanel();
    }));
    root.querySelectorAll('.ssfd-manage-row').forEach(row => row.addEventListener('click', async event => {
        const action = event.target.closest('[data-action]')?.dataset.action;
        if (!action) return;
        const state = characterState();
        const flavor = findFlavor(state, row.dataset.manageId);
        if (!flavor) return;
        if (action === 'default') {
            state.defaultFlavorId = flavor.id;
            persist();
            renderPanel();
        }
        if (action === 'rename') {
            const result = await showModal({ title: '给风味换个名字', value: flavor.name, placeholder: '风味名称', actions: [{ value: 'rename', label: '保存名字', primary: true }] });
            if (result?.text) {
                flavor.name = result.text;
                flavor.updatedAt = new Date().toISOString();
                persist();
                renderPanel();
            }
        }
        if (action === 'delete') {
            const result = await showModal({ title: `删除「${flavor.name}」？`, placeholder: null, actions: [{ value: 'delete', label: '确认删除' }] });
            if (!result) return;
            state.flavors = state.flavors.filter(item => item.id !== flavor.id);
            if (state.defaultFlavorId === flavor.id) state.defaultFlavorId = state.flavors[0]?.id || null;
            if (state.activeFlavorId === flavor.id) state.activeFlavorId = null;
            persist();
            renderPanel();
        }
    }));
    root.querySelector('[data-export]')?.addEventListener('click', () => downloadJson(exportData(settings()), `海盐预设档案-${new Date().toISOString().slice(0, 10)}.json`));
    root.querySelector('[data-import]')?.addEventListener('click', () => root.querySelector('[data-import-file]')?.click());
    root.querySelector('[data-import-file]')?.addEventListener('change', async event => {
        const file = event.target.files?.[0];
        if (!file) return;
        try {
            extension_settings[EXTENSION_KEY] = importData(JSON.parse(await file.text()));
            persist();
            ensureFloatingButton();
            renderPanel();
            toastr.success('风味档案已经导入。');
        } catch (error) {
            toastr.error(error?.message || String(error), '导入失败');
        } finally {
            event.target.value = '';
        }
    });
}

function bindMenuEntry(entry) {
    entry.onclick = openPanel;
    entry.onkeydown = event => {
        if (event.key === 'Enter' || event.key === ' ') openPanel();
    };
}

function ensureMenuEntry() {
    const existing = document.getElementById(MENU_ID);
    if (existing) {
        bindMenuEntry(existing);
        return true;
    }
    const menu = document.getElementById('extensionsMenu');
    if (!menu) return false;
    const container = document.createElement('div');
    container.className = 'extension_container';
    container.innerHTML = `<div id="${MENU_ID}" class="list-group-item flex-container flexGap5" tabindex="0" role="button"><i class="fa-solid fa-cookie-bite"></i><span>海盐预设档案</span></div>`;
    bindMenuEntry(container.querySelector(`#${MENU_ID}`));
    menu.append(container);
    const button = document.getElementById('extensionsMenuButton');
    if (button) button.style.display = 'flex';
    return true;
}

function bindSettingsEntry(entry) {
    const openButton = entry.querySelector('[data-ssfd-open]');
    if (openButton) openButton.onclick = openPanel;

    const themeSelect = entry.querySelector('[data-ssfd-theme]');
    if (themeSelect) {
        themeSelect.value = settings().theme;
        themeSelect.onchange = () => {
            settings().theme = themeSelect.value;
            persist();
            applyTheme();
        };
    }

    const pinnedToggle = entry.querySelector('[data-ssfd-pinned]');
    if (pinnedToggle) {
        pinnedToggle.checked = settings().pinned;
        pinnedToggle.onchange = () => {
            settings().pinned = pinnedToggle.checked;
            persist();
            ensureFloatingButton();
        };
    }

    const context = entry.querySelector('[data-ssfd-context]');
    const character = currentCharacter();
    if (context) {
        context.textContent = character
            ? `当前角色：${character.name} · ${currentPresetInfo().name}`
            : '打开角色聊天后即可保存和切换预设搭配。';
    }
}

function ensureSettingsEntry() {
    const host = document.getElementById('extensions_settings2')
        || document.getElementById('extensions_settings');
    if (!host) return false;

    let entry = document.getElementById(SETTINGS_ENTRY_ID);
    if (!entry) {
        entry = document.createElement('div');
        entry.id = SETTINGS_ENTRY_ID;
        entry.className = 'extension_container';
        entry.innerHTML = `<div class="inline-drawer">
            <div class="inline-drawer-toggle inline-drawer-header">
                <div><i class="fa-solid fa-box-archive"></i> 海盐预设档案</div>
                <div class="fa-solid fa-circle-chevron-down inline-drawer-icon down"></div>
            </div>
            <div class="inline-drawer-content">
                <div class="ssfd-extension-quick">
                    <p data-ssfd-context></p>
                    <button type="button" class="menu_button menu_button_icon" data-ssfd-open>
                        <i class="fa-solid fa-folder-open"></i><span>打开预设档案</span>
                    </button>
                    <label class="ssfd-extension-field"><span>显示主题</span><select data-ssfd-theme>
                        <option value="auto">跟随酒馆</option>
                        <option value="day">海盐日间</option>
                        <option value="night">复古墨绿</option>
                    </select></label>
                    <label class="checkbox_label"><input type="checkbox" data-ssfd-pinned><span>固定右下角“盐”入口</span></label>
                </div>
            </div>
        </div>`;
        host.append(entry);
    }
    bindSettingsEntry(entry);
    return true;
}

function ensureExtensionSurfaces() {
    ensureMenuEntry();
    ensureSettingsEntry();
}

function ensureFloatingButton() {
    document.getElementById(FLOAT_ID)?.remove();
    if (!settings().pinned) return;
    const button = document.createElement('button');
    button.id = FLOAT_ID;
    button.type = 'button';
    button.title = '海盐预设档案';
    button.innerHTML = '<span>盐</span><i class="fa-solid fa-star"></i>';
    button.addEventListener('click', openPanel);
    document.body.append(button);
}

async function onContextMaybeChanged() {
    const nextKey = characterKey();
    if (!nextKey || nextKey === currentCharacterKey) {
        renderPanel();
        return;
    }
    currentCharacterKey = nextKey;
    lastObservedFingerprint = '';
    try {
        await applyDefaultForCurrentCharacter();
    } catch {
        // The detailed error is already shown by applySnapshot.
    }
}

function startPolling() {
    clearInterval(pollTimer);
    pollTimer = setInterval(() => {
        const nextKey = characterKey();
        if (nextKey !== currentCharacterKey) onContextMaybeChanged();
        else scheduleDraftCapture();
    }, POLL_MS);
}

function bindEvents() {
    eventSource.on(event_types.CHAT_CHANGED, () => setTimeout(onContextMaybeChanged, 80));
    eventSource.on(event_types.PRESET_CHANGED, () => setTimeout(scheduleDraftCapture, 120));
    eventSource.on(event_types.SETTINGS_UPDATED, scheduleDraftCapture);
}

function observeTheme() {
    themeObserver?.disconnect();
    themeObserver = new MutationObserver(applyTheme);
    themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'style'] });
    if (document.body) themeObserver.observe(document.body, { attributes: true, attributeFilter: ['class', 'style'] });
}

function init() {
    settings();
    // SillyTavern can rebuild extension surfaces after plugins load. Rechecking also
    // reattaches the handlers when a visible entry is replaced by a fresh node.
    setInterval(ensureExtensionSurfaces, 1000);
    ensureExtensionSurfaces();
    ensureFloatingButton();
    bindEvents();
    observeTheme();
    currentCharacterKey = characterKey();
    if (currentCharacterKey) applyDefaultForCurrentCharacter().catch(console.error);
    startPolling();
    console.info(`[海盐预设档案] V${VERSION} 已加载。`);
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, { once: true });
else init();
