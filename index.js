import {
    characters,
    eventSource,
    event_types,
    isGenerating,
    main_api,
    saveSettingsDebounced,
    saveSettings,
    getRequestHeaders,
    isChatSaving,
    this_chid,
} from '../../../../script.js';
import { extension_settings, extensionTypes } from '../../../extensions.js';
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
    arrangePromptDifferences,
    compareFlavorSwitches,
    copyFlavorToCharacter,
    exportData,
    FILTER_ALL,
    FILTER_PRESET_PREFIX,
    filterFlavors,
    findFlavor,
    importData,
    itemId,
    itemName,
    normalizeCharacterState,
    normalizeSettings,
    presetCounts,
    reconcileItems,
    reorderVisibleFlavors,
    snapshotFingerprint,
    snapshotItems,
    upsertFlavor,
} from './core.js';
import {
    installedVersionChanged,
} from './update.js';

const EXTENSION_KEY = 'seaSaltFlavorDiary';
const VERSION = '1.3.1';
const ROOT_ID = 'ssfd-root';
const MENU_ID = 'ssfd-menu-entry';
const EXTENSION_FOLDER = 'sea-salt-flavor-diary';
const UPDATE_RELOAD_GUARD_KEY = 'ssfd-update-reload-version';
const POLL_MS = 900;

let currentCharacterKey = null;
let applying = false;
let pollTimer = null;
let draftSaveTimer = null;
let lastObservedFingerprint = '';
let updateWatchPromise = null;
let completedUpdateVersion = '';
let updateReadyNoticeShown = false;
let updateBusy = false, updateReady = false, updateAvailable = false, updateMessage = '检查更新', updateLastCheck = 0;
let ssfdPresetFilter = FILTER_ALL;
let ssfdSuppressFlavorApplyUntil = 0;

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

function presetPromptGroups(presetName) {
    try {
        const manager = getPresetManager('openai');
        const preset = manager?.getCompletionPresetByName?.(presetName);
        const saved = preset?.extensions?.baibaiToolkit?.presetPromptGroups;
        if (saved && typeof saved === 'object') return saved;
        const selectedName = oai_settings?.preset_settings_openai || manager?.getSelectedPresetName?.();
        if (selectedName === presetName) {
            const live = oai_settings?.extensions?.baibaiToolkit?.presetPromptGroups;
            if (live && typeof live === 'object') return live;
        }
    } catch (error) {
        console.debug('[海盐预设档案] 读取预设分组失败，已回退普通对比。', error);
    }
    return null;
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
    return settings().theme;
}

function applyTheme() {
    const root = document.getElementById(ROOT_ID);
    if (root) root.dataset.theme = currentTheme();
}

function presetFilterMarkup(state) {
    const counts = presetCounts(state.flavors);
    const validFilters = new Set([
        FILTER_ALL,
        ...[...counts.keys()].map(name => `${FILTER_PRESET_PREFIX}${name}`),
    ]);
    if (!validFilters.has(ssfdPresetFilter)) ssfdPresetFilter = FILTER_ALL;

    const options = [
        { value: FILTER_ALL, label: '全部预设' },
        ...[...counts.entries()]
            .map(([name, count]) => ({ value: `${FILTER_PRESET_PREFIX}${name}`, label: `${name}（${count}）` })),
    ];
    return `<div class="ssfd-preset-filter-wrap"><button class="ssfd-copy-entry" data-copy-open type="button"><i class="fa-solid fa-copy"></i> 跨角色复制</button><select class="ssfd-preset-filter" data-preset-filter aria-label="按预设筛选风味">
        ${options.map(option => `<option value="${escapeHtml(option.value)}" ${option.value === ssfdPresetFilter ? 'selected' : ''}>${escapeHtml(option.label)}</option>`).join('')}
    </select></div>`;
}

function savedCards(state, currentPresetName) {
    if (!state.flavors.length) {
        return '<div class="ssfd-empty">先把现在这套搭配保存下来，它就会住进这里。</div>';
    }
    const visible = filterFlavors(state.flavors, ssfdPresetFilter, currentPresetName);
    if (!visible.length) {
        return '<div class="ssfd-empty">这个预设下还没有保存风味。</div>';
    }
    return visible.map(flavor => {
        const selected = flavor.id === state.activeFlavorId;
        const isDefault = flavor.id === state.defaultFlavorId;
        return `<div class="ssfd-flavor-chip ${selected ? 'is-active' : ''}" data-flavor-id="${escapeHtml(flavor.id)}" role="button" tabindex="0">
            ${selected ? '<span class="ssfd-active-badge">使用中</span>' : ''}
            ${isDefault ? '<span class="ssfd-chip-icon" aria-label="默认风味">★</span>' : ''}
            <span class="ssfd-chip-copy"><span class="ssfd-chip-name">${escapeHtml(flavor.name)}</span>${flavor.note ? `<small class="ssfd-chip-note" title="${escapeHtml(flavor.note)}">${escapeHtml(flavor.note)}</small>` : ''}</span>
            <button class="ssfd-drag-handle" type="button" aria-label="拖动排序" title="拖动排序"><i class="fa-solid fa-grip-lines" aria-hidden="true"></i></button>
        </div>`;
    }).join('');
}

let ssfdBatchMode = false;
let ssfdSelected = new Set();
let ssfdBatchOwner = null;

function managementRows(state) {
    if (!state.flavors.length) return '<p class="ssfd-muted">还没有已保存风味。</p>';
    return state.flavors.map(flavor => `<div class="ssfd-manage-row" data-manage-id="${escapeHtml(flavor.id)}">
        ${ssfdBatchMode ? '<input class="ssfd-batch-check" type="checkbox" aria-label="选择风味">' : ''}
        <div><strong>${escapeHtml(flavor.name)}</strong><small>${escapeHtml(flavor.snapshot?.presetName || '当前预设')}${flavor.note ? ` · ${escapeHtml(flavor.note)}` : ''}</small></div>
        <div class="ssfd-row-actions">
            <button type="button" data-action="default" title="设为默认">${flavor.id === state.defaultFlavorId ? '★' : '☆'}</button>
            <button type="button" data-action="edit" title="编辑风味"><i class="fa-solid fa-pen"></i></button>
            <button type="button" data-action="delete" title="删除"><i class="fa-solid fa-trash"></i></button>
        </div>
    </div>`).join('');
}

function panelMarkup() {
    const state = characterState();
    const character = currentCharacter();
    if (!state || !character) {
        return `<div class="ssfd-window"><header class="ssfd-topbar"><span><span class="ssfd-brand-line">🧩 SillyTavern · 插件</span><small class="ssfd-credit">discord抹茶 · 禁商</small></span><button data-close type="button">×</button></header><div class="ssfd-no-character">打开一个角色聊天后，就可以整理它的风味啦。</div></div>`;
    }
    const preset = currentPresetInfo();
    const draft = state.draft;
    return `<div class="ssfd-window">
        <header class="ssfd-topbar">
            <span><span class="ssfd-brand-line"><i class="fa-solid fa-puzzle-piece"></i> SillyTavern · 插件</span><small class="ssfd-credit">discord抹茶 · 禁商</small></span>
            <div>
                <button data-update title="版本更新" type="button"><i class="fa-solid fa-arrows-rotate"></i></button>
                <button data-compare title="风味对比" type="button"><i class="fa-solid fa-code-compare"></i></button>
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
            <section class="ssfd-collection">
                ${presetFilterMarkup(state)}
                <div class="ssfd-chips" data-sort-list>${savedCards(state, preset.name)}</div>
            </section>
            ${draft ? `<button class="ssfd-draft" data-restore-draft type="button"><span>📝 未保存的小草稿</span><small>${formatTime(draft.savedAt)} · 点我恢复</small><i class="fa-solid fa-chevron-right"></i></button>` : ''}
            <button class="ssfd-save" data-save type="button"><span>＋ 保存当前搭配</span><b>🐾</b></button>
            <p class="ssfd-footnote">只保存开关与顺序，提示词和正则正文始终使用最新版。</p>
        </main>
        <aside class="ssfd-settings-sheet" hidden>
            <header><button data-back type="button"><i class="fa-solid fa-chevron-left"></i></button><h3>风味管理</h3></header>
            <section><label>显示主题</label><div class="ssfd-theme-group">
                
                <button data-theme="day" class="${settings().theme === 'day' ? 'is-active' : ''}" type="button">海盐日间</button>
                <button data-theme="night" class="${settings().theme === 'night' ? 'is-active' : ''}" type="button">复古墨绿</button>
            </div><div class="ssfd-update-settings"><label class="ssfd-auto-reload"><input data-auto-prepare type="checkbox" ${settings().autoPrepareUpdate ? 'checked' : ''}><span>自动准备更新</span></label><p class="ssfd-update-status" data-update-status></p></div></section>
            <section>
        <div class="ssfd-manage-heading">
            <label>已保存风味</label>
            <button data-batch-toggle type="button">${ssfdBatchMode ? '取消' : '批量删除'}</button>
        </div>
        ${ssfdBatchMode ? '<div class="ssfd-batch-toolbar"><label><input data-batch-all type="checkbox"> 全选</label><span data-batch-count></span><button data-batch-delete type="button">删除所选</button></div>' : ''}
        <div class="ssfd-manage-list">${managementRows(state)}</div>
    </section>
            <section class="ssfd-data-actions"><label>数据</label><button data-export type="button">导出备份</button><button data-import type="button">导入备份</button><input data-import-file type="file" accept="application/json" hidden></section>
            <footer>V${VERSION} · SillyTavern 1.16+</footer>
        </aside>
        <div class="ssfd-busy" hidden><i class="fa-solid fa-spinner fa-spin"></i><span>正在调配风味…</span></div>
        <div class="ssfd-modal" hidden></div>
    </div>`;
}

function openPanel() {
    try {
        openPanelInternal();
    } catch (error) {
        document.getElementById(ROOT_ID)?.remove();
        console.error('[海盐] 面板打开失败', error);
        alert('海盐面板错误：' + error.message);
    }
}

function openPanelInternal() {
    ssfdPresetFilter = FILTER_ALL;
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
    if (!root || root.querySelector('.ssfd-modal:not([hidden])')) return;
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

function showModal({ title, value = '', placeholder = '', note = null, notePlaceholder = '备注（选填）', actions = [] }) {
    return new Promise(resolve => {
        const modal = document.querySelector(`#${ROOT_ID} .ssfd-modal`);
        if (!modal) return resolve(null);
        modal.hidden = false;
        modal.innerHTML = `<div class="ssfd-modal-card"><h3>${escapeHtml(title)}</h3>
            ${placeholder !== null ? `<input type="text" value="${escapeHtml(value)}" placeholder="${escapeHtml(placeholder)}" maxlength="36">` : ''}
            ${note !== null ? `<textarea data-note placeholder="${escapeHtml(notePlaceholder)}" maxlength="500">${escapeHtml(note)}</textarea>` : ''}
            <div>${actions.map(action => `<button type="button" data-choice="${escapeHtml(action.value)}" class="${action.primary ? 'primary' : ''}">${escapeHtml(action.label)}</button>`).join('')}<button type="button" data-choice="cancel">取消</button></div></div>`;
        const input = modal.querySelector('input');
        input?.focus();
        input?.select();
        modal.querySelectorAll('[data-choice]').forEach(button => button.addEventListener('click', event => {
            event.preventDefault();
            event.stopPropagation();
            const choice = button.dataset.choice;
            const text = input?.value?.trim() || '';
            const noteText = modal.querySelector('[data-note]')?.value?.trim() || '';
            modal.hidden = true;
            modal.innerHTML = '';
            resolve(choice === 'cancel' ? null : { choice, text, note: noteText });
        }));
    });
}

function uniqueNamesMarkup(names = []) {
    return names.map(name => `<div class="ssfd-unique-item">${escapeHtml(name)}</div>`).join('');
}

function uniqueItemRow(item) {
    return `<div class="ssfd-unique-item">${escapeHtml(item.name)}</div>`;
}

function promptUniqueMarkup(diff, rawGroups, side) {
    const isLeft = side === 'left';
    const selected = {
        more: isLeft ? [] : diff.more,
        less: isLeft ? diff.less : [],
        entries: {
            more: isLeft ? [] : diff.entries.more,
            less: isLeft ? diff.entries.less : [],
        },
    };
    const blocks = arrangePromptDifferences(selected, rawGroups);
    if (!blocks) return uniqueNamesMarkup(isLeft ? diff.less : diff.more);
    return blocks.map(block => {
        if (block.type === 'item') return uniqueItemRow(block);
        return `<details class="ssfd-prompt-diff-group" open>
            <summary><span>${escapeHtml(block.name)}</span><b>${block.count} 项</b></summary>
            <div>${block.items.map(uniqueItemRow).join('')}</div>
        </details>`;
    }).join('');
}

function flavorUniqueCount(diff, side) {
    const key = side === 'left' ? 'less' : 'more';
    return (diff.prompts?.[key]?.length || 0)
        + (diff.regex || []).reduce((total, group) => total + (group[key]?.length || 0), 0);
}

function flavorUniqueCard(flavor, diff, promptGroups, side) {
    const key = side === 'left' ? 'less' : 'more';
    const promptRows = promptUniqueMarkup(diff.prompts, promptGroups, side);
    const regexRows = diff.regex.map(group => {
        const rows = uniqueNamesMarkup(group[key]);
        return rows ? `<div class="ssfd-diff-group"><h5>${escapeHtml(group.label)}</h5>${rows}</div>` : '';
    }).join('');
    const count = flavorUniqueCount(diff, side);
    const body = promptRows || regexRows
        ? `${promptRows ? `<div class="ssfd-diff-group"><h5>预设条目</h5>${promptRows}</div>` : ''}${regexRows}`
        : '<p class="ssfd-no-diff">没有独有开启项</p>';
    return `<article class="ssfd-diff-card"><div class="ssfd-diff-card-title"><h4>${escapeHtml(flavor.name)}</h4><b>${count} 项独有开启</b></div>${body}</article>`;
}

function openComparisonModal() {
    const modal = document.querySelector(`#${ROOT_ID} .ssfd-modal`);
    const state = characterState();
    if (!modal || !state) return;
    const counts = presetCounts(state.flavors);
    const filteredPreset = ssfdPresetFilter.startsWith(FILTER_PRESET_PREFIX)
        ? ssfdPresetFilter.slice(FILTER_PRESET_PREFIX.length)
        : '';
    let presetName = counts.has(filteredPreset) ? filteredPreset : [...counts.keys()][0] || '';
    let leftId = '';
    let rightId = '';

    const draw = () => {
        const flavors = state.flavors.filter(flavor => String(flavor.snapshot?.presetName || '历史配置') === presetName);
        if (!flavors.some(flavor => flavor.id === leftId)) leftId = flavors[0]?.id || '';
        if (!flavors.some(flavor => flavor.id === rightId) || rightId === leftId) {
            rightId = flavors.find(flavor => flavor.id !== leftId)?.id || '';
        }
        const left = findFlavor(state, leftId);
        const right = findFlavor(state, rightId);
        const enough = Boolean(left && right);
        const diff = enough ? compareFlavorSwitches(left, right) : null;
        const promptGroups = presetPromptGroups(presetName);
        const leftCount = diff ? flavorUniqueCount(diff, 'left') : 0;
        const rightCount = diff ? flavorUniqueCount(diff, 'right') : 0;
        const cards = enough
            ? `${flavorUniqueCard(left, diff, promptGroups, 'left')}${flavorUniqueCard(right, diff, promptGroups, 'right')}`
            : '<p class="ssfd-no-diff">这个预设至少需要两份风味才能对比。</p>';

        modal.innerHTML = `<div class="ssfd-modal-card ssfd-compare-modal">
            <header><h3>风味差异对比</h3><button data-modal-close type="button" aria-label="关闭">×</button></header>
            <label>选择预设<select data-compare-preset>${[...counts.keys()].map(name => `<option value="${escapeHtml(name)}" ${name === presetName ? 'selected' : ''}>${escapeHtml(name)}</option>`).join('')}</select></label>
            <label>风味一<select data-compare-left>${flavors.map(flavor => `<option value="${escapeHtml(flavor.id)}" ${flavor.id === leftId ? 'selected' : ''} ${flavor.id === rightId ? 'disabled' : ''}>${escapeHtml(flavor.name)}</option>`).join('')}</select></label>
            <label>风味二<select data-compare-right>${flavors.map(flavor => `<option value="${escapeHtml(flavor.id)}" ${flavor.id === rightId ? 'selected' : ''} ${flavor.id === leftId ? 'disabled' : ''}>${escapeHtml(flavor.name)}</option>`).join('')}</select></label>
            ${enough ? `<p class="ssfd-diff-summary">共 ${leftCount + rightCount} 处差异 · 两份风味各自独有的开启项</p>` : ''}
            <div class="ssfd-diff-list">${cards}</div>
        </div>`;
        modal.querySelector('[data-modal-close]')?.addEventListener('click', () => { modal.hidden = true; modal.innerHTML = ''; });
        modal.querySelector('[data-compare-preset]')?.addEventListener('change', event => {
            presetName = event.target.value;
            leftId = '';
            rightId = '';
            draw();
        });
        modal.querySelector('[data-compare-left]')?.addEventListener('change', event => {
            leftId = event.target.value;
            if (leftId === rightId) rightId = flavors.find(flavor => flavor.id !== leftId)?.id || '';
            draw();
        });
        modal.querySelector('[data-compare-right]')?.addEventListener('change', event => {
            rightId = event.target.value;
            if (rightId === leftId) leftId = flavors.find(flavor => flavor.id !== rightId)?.id || '';
            draw();
        });
    };
    modal.hidden = false;
    draw();
}

function copyTargets() {
    const ownerKey = characterKey();
    const seen = new Set();
    return (characters || []).map(character => {
        const key = characterKey(character);
        if (!key || key === ownerKey || seen.has(key)) return null;
        seen.add(key);
        return { key, name: character.name || key, avatar: character.avatar || '' };
    }).filter(Boolean);
}

function openCopyModal() {
    const modal = document.querySelector(`#${ROOT_ID} .ssfd-modal`);
    const state = characterState();
    if (!modal || !state) return;
    const targets = copyTargets();
    const selectedFlavorIds = new Set();
    const selectedRoleKeys = new Set();

    const close = () => {
        modal.hidden = true;
        modal.innerHTML = '';
    };

    const setSelectedRow = (row, selected) => {
        row.classList.toggle('is-selected', selected);
        row.setAttribute('aria-pressed', String(selected));
    };

    const drawFlavorStep = () => {
        modal.innerHTML = `<div class="ssfd-modal-card ssfd-copy-modal"><header><h3>跨角色复制 · 选择风味</h3><button data-modal-close type="button">×</button></header>
            <p class="ssfd-step-hint">第一步：选择需要复制的风味，可多选</p>
            <div class="ssfd-copy-flavor-list">${state.flavors.length ? state.flavors.map(flavor => {
                const selected = selectedFlavorIds.has(flavor.id);
                return `<button class="ssfd-select-row ${selected ? 'is-selected' : ''}" data-copy-flavor type="button" value="${escapeHtml(flavor.id)}" aria-pressed="${selected}"><span class="ssfd-select-mark" aria-hidden="true"></span><span class="ssfd-select-copy"><b>${escapeHtml(flavor.name)}</b><small>${escapeHtml(flavor.snapshot?.presetName || '历史配置')}</small></span></button>`;
            }).join('') : '<p class="ssfd-no-diff">当前角色还没有可复制的风味。</p>'}</div>
            <div class="ssfd-modal-actions"><button class="primary" data-copy-next type="button">下一步</button><button data-modal-close type="button">取消</button></div></div>`;
        modal.querySelectorAll('[data-modal-close]').forEach(button => button.addEventListener('click', close));
        modal.querySelectorAll('[data-copy-flavor]').forEach(row => row.addEventListener('click', () => {
            const selected = !selectedFlavorIds.has(row.value);
            if (selected) selectedFlavorIds.add(row.value);
            else selectedFlavorIds.delete(row.value);
            setSelectedRow(row, selected);
        }));
        modal.querySelector('[data-copy-next]')?.addEventListener('click', () => {
            if (!selectedFlavorIds.size) return toastr.warning('请至少选择一份风味。');
            drawRoleStep();
        });
    };

    const drawRoleStep = () => {
        modal.innerHTML = `<div class="ssfd-modal-card ssfd-copy-modal is-role-step"><header><h3>跨角色复制 · 选择角色</h3><button data-modal-close type="button">×</button></header>
            <p class="ssfd-step-hint">第二步：选择目标角色，可搜索及多选</p>
            <input data-role-search type="search" placeholder="搜索角色" autocomplete="off">
            <div class="ssfd-role-list">${targets.length ? targets.map(target => {
                const selected = selectedRoleKeys.has(target.key);
                return `<button class="ssfd-select-row ${selected ? 'is-selected' : ''}" data-copy-role data-role-name="${escapeHtml(target.name.toLowerCase())}" type="button" value="${escapeHtml(target.key)}" aria-pressed="${selected}"><span class="ssfd-select-mark" aria-hidden="true"></span><span class="ssfd-select-copy">${escapeHtml(target.name)}</span></button>`;
            }).join('') : '<p class="ssfd-no-diff">暂时没有其他角色可复制。</p>'}</div>
            <p class="ssfd-copy-count" data-copy-count></p>
            <div class="ssfd-modal-actions"><button class="primary" data-copy-confirm type="button">确认复制</button><button data-copy-back type="button">上一步</button><button data-modal-close type="button">取消</button></div></div>`;

        const updateCount = () => {
            const count = modal.querySelector('[data-copy-count]');
            if (count) count.textContent = `将 ${selectedFlavorIds.size} 份风味复制至 ${selectedRoleKeys.size} 个角色`;
        };
        modal.querySelectorAll('[data-modal-close]').forEach(button => button.addEventListener('click', close));
        modal.querySelector('[data-copy-back]')?.addEventListener('click', drawFlavorStep);
        modal.querySelector('[data-role-search]')?.addEventListener('input', event => {
            const query = event.target.value.trim().toLowerCase();
            modal.querySelectorAll('[data-role-name]').forEach(row => {
                row.hidden = Boolean(query && !row.dataset.roleName.includes(query));
            });
        });
        modal.querySelectorAll('[data-copy-role]').forEach(row => row.addEventListener('click', () => {
            const selected = !selectedRoleKeys.has(row.value);
            if (selected) selectedRoleKeys.add(row.value);
            else selectedRoleKeys.delete(row.value);
            setSelectedRow(row, selected);
            updateCount();
        }));
        modal.querySelector('[data-copy-confirm]')?.addEventListener('click', () => {
            if (!selectedRoleKeys.size) return toastr.warning('请至少选择一个目标角色。');
            let copiedCount = 0;
            let skippedCount = 0;
            for (const key of selectedRoleKeys) {
                const meta = targets.find(target => target.key === key) || {};
                const targetState = normalizeCharacterState(settings().characters[key], meta);
                settings().characters[key] = targetState;
                for (const flavorId of selectedFlavorIds) {
                    const flavor = findFlavor(state, flavorId);
                    if (!flavor) continue;
                    if (copyFlavorToCharacter(targetState, flavor)) copiedCount += 1;
                    else skippedCount += 1;
                }
            }
            persist();
            close();
            toastr.success(`成功复制 ${copiedCount} 份，重复跳过 ${skippedCount} 份。`, '海盐预设档案');
        });
        updateCount();
    };

    modal.hidden = false;
    drawFlavorStep();
}

let saveCurrentPending = false;

async function saveCurrent(event) {
    event?.preventDefault?.();
    event?.stopPropagation?.();
    if (saveCurrentPending || applying) return;
    const state = characterState();
    if (!state) return;
    saveCurrentPending = true;
    const owner = characterKey();
    const snapshot = captureSnapshot();
    const current = activeFlavor(state);
    const liveState = () => characterKey() === owner && characterState(false) === state ? state : null;
    try {
        let targetId = current?.id || null;
        let choice = 'new';
        if (state.flavors.length) {
            const result = await showModal({
                title: '保存当前搭配',
                placeholder: null,
                actions: [
                    { value: 'overwrite', label: current ? '覆盖保存：' + current.name : '覆盖已有风味', primary: true },
                    { value: 'new', label: '另存新风味' },
                ],
            });
            if (!result || !liveState()) return;
            choice = result.choice;
        }

        if (choice === 'overwrite') {
            if (!targetId) {
                const result = await showModal({
                    title: '选择要覆盖的风味',
                    placeholder: null,
                    actions: state.flavors.map((f, i) => ({
                        value: 'target:' + f.id,
                        label: (i + 1) + '. ' + f.name + ' · ' + (f.snapshot?.presetName || '历史配置'),
                    })),
                });
                if (!result || !liveState() || !result.choice.startsWith('target:')) return;
                targetId = result.choice.slice(7);
            }
            const target = findFlavor(state, targetId);
            if (!target || !liveState()) return toastr.warning('原风味不存在，未保存。');
            const beforeCount = state.flavors.length;
            const result = await showModal({
                title: '覆盖「' + target.name + '」？',
                placeholder: null,
                actions: [{ value: 'confirm-overwrite', label: '确认覆盖', primary: true }],
            });
            if (result?.choice !== 'confirm-overwrite' || !liveState()) return;
            const existing = findFlavor(state, targetId);
            if (!existing || state.flavors.length !== beforeCount) return toastr.warning('档案已变化，请重新保存。');
            existing.snapshot = clone(snapshot);
            existing.updatedAt = new Date().toISOString();
            state.activeFlavorId = existing.id;
            state.draft = null;
            lastObservedFingerprint = snapshotFingerprint(snapshot);
            persist();
            renderPanel();
            toastr.success('已覆盖原风味，档案仍为 ' + beforeCount + ' 份。', '海盐预设档案 V' + VERSION);
            return;
        }
        if (choice !== 'new') return;
        const result = await showModal({
            title: '另存新风味',
            value: '',
            placeholder: '给新风味取个名字',
            note: current?.note || '',
            actions: [{ value: 'confirm-new', label: '新建风味', primary: true }],
        });
        if (result?.choice !== 'confirm-new' || !liveState()) return;
        if (!result.text) return toastr.warning('要先给这套风味取个名字。');
        if (state.flavors.some(f => f.name === result.text && f.snapshot?.presetName === snapshot.presetName)) {
            return toastr.warning('已有同名风味，请换个名字或使用覆盖保存。');
        }
        const flavor = upsertFlavor(state, { name: result.text, snapshot, note: result.note });
        state.activeFlavorId = flavor.id;
        state.defaultFlavorId ||= flavor.id;
        state.draft = null;
        lastObservedFingerprint = snapshotFingerprint(snapshot);
        persist();
        renderPanel();
        toastr.success('已新建风味。', '海盐预设档案 V' + VERSION);
    } finally {
        saveCurrentPending = false;
    }
}

function downloadJson(data, name) {
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = name;
    anchor.style.display = 'none';
    document.body.appendChild(anchor);
    try {
        anchor.click();
    } finally {
        setTimeout(() => {
            anchor.remove();
            URL.revokeObjectURL(url);
        }, 60000);
    }
}

function exportBackup(event) {
    event?.preventDefault();
    event?.stopPropagation();
    try {
        const now = new Date();
        const stamp = [now.getFullYear(), String(now.getMonth() + 1).padStart(2, '0'), String(now.getDate()).padStart(2, '0')].join('-')
            + '_' + [now.getHours(), now.getMinutes(), now.getSeconds()].map(n => String(n).padStart(2, '0')).join('');
        downloadJson(exportData(settings()), '海盐预设档案-' + stamp + '.json');
        toastr.info('已请求下载备份，请查看下载目录。', '海盐预设档案');
    } catch (error) {
        toastr.error(error?.message || String(error), '备份导出失败');
    }
}

function animateSortMove(list, mutate) {
    const before = new Map([...list.querySelectorAll('.ssfd-flavor-chip')].map(card => [card.dataset.flavorId, card.getBoundingClientRect()]));
    mutate();
    list.querySelectorAll('.ssfd-flavor-chip').forEach(card => {
        const previous = before.get(card.dataset.flavorId);
        if (!previous) return;
        const next = card.getBoundingClientRect();
        const x = previous.left - next.left;
        const y = previous.top - next.top;
        if (!x && !y) return;
        card.animate?.([
            { transform: `translate(${x}px, ${y}px)` },
            { transform: 'translate(0, 0)' },
        ], { duration: 180, easing: 'ease-out' });
    });
}

function bindFlavorSorting(root) {
    const list = root.querySelector('[data-sort-list]');
    if (!list) return;
    const main = root.querySelector('.ssfd-main');

    list.querySelectorAll('.ssfd-drag-handle').forEach(handle => {
        handle.addEventListener('click', event => {
            event.preventDefault();
            event.stopPropagation();
        });
        handle.addEventListener('pointerdown', event => {
            if (!event.isPrimary || (event.pointerType === 'mouse' && event.button !== 0)) return;
            event.preventDefault();
            event.stopPropagation();

            const card = handle.closest('.ssfd-flavor-chip');
            if (!card) return;
            const startX = event.clientX;
            const startY = event.clientY;
            let sorting = false;
            let finished = false;
            let timer = null;

            const activate = () => {
                if (finished || sorting) return;
                sorting = true;
                card.classList.add('is-sorting');
                list.classList.add('is-sorting');
            };
            const cleanup = save => {
                if (finished) return;
                finished = true;
                clearTimeout(timer);
                handle.removeEventListener('pointermove', onMove);
                handle.removeEventListener('pointerup', onEnd);
                handle.removeEventListener('pointercancel', onCancel);
                try { handle.releasePointerCapture(event.pointerId); } catch {}
                card.classList.remove('is-sorting');
                list.classList.remove('is-sorting');
                if (!sorting || !save) return;
                ssfdSuppressFlavorApplyUntil = Date.now() + 350;
                const state = characterState();
                const orderedVisibleIds = [...list.querySelectorAll('.ssfd-flavor-chip')].map(item => item.dataset.flavorId);
                state.flavors = reorderVisibleFlavors(state.flavors, orderedVisibleIds);
                persist();
            };
            const onMove = moveEvent => {
                if (!sorting) {
                    if (Math.hypot(moveEvent.clientX - startX, moveEvent.clientY - startY) > 9) cleanup(false);
                    return;
                }
                moveEvent.preventDefault();
                if (main) {
                    const bounds = main.getBoundingClientRect();
                    if (moveEvent.clientY < bounds.top + 48) main.scrollTop -= 10;
                    if (moveEvent.clientY > bounds.bottom - 48) main.scrollTop += 10;
                }
                const target = document.elementFromPoint(moveEvent.clientX, moveEvent.clientY)?.closest('.ssfd-flavor-chip');
                if (!target || target === card || target.parentElement !== list) return;
                const cards = [...list.querySelectorAll('.ssfd-flavor-chip')];
                const from = cards.indexOf(card);
                const to = cards.indexOf(target);
                animateSortMove(list, () => from < to ? target.after(card) : target.before(card));
            };
            const onEnd = () => cleanup(true);
            const onCancel = () => cleanup(false);

            handle.setPointerCapture?.(event.pointerId);
            handle.addEventListener('pointermove', onMove);
            handle.addEventListener('pointerup', onEnd);
            handle.addEventListener('pointercancel', onCancel);
            if (event.pointerType === 'touch' || event.pointerType === 'pen') timer = setTimeout(activate, 360);
            else activate();
        });
    });
}

function bindPanel(root) {
    if (ssfdBatchOwner !== characterKey()) {
        ssfdSelected.clear();
        ssfdBatchOwner = characterKey();
    }

    function updateBatch() {
        const checks = [...root.querySelectorAll('.ssfd-batch-check')];
        checks.forEach(check => {
            check.checked = ssfdSelected.has(
                check.closest('.ssfd-manage-row').dataset.manageId
            );
        });

        const count = root.querySelector('[data-batch-count]');
        if (count) count.textContent = '已选 ' + ssfdSelected.size + ' 套';

        const all = root.querySelector('[data-batch-all]');
        if (all) all.checked = checks.length > 0 &&
            checks.every(check => check.checked);

        const del = root.querySelector('[data-batch-delete]');
        if (del) del.disabled = ssfdSelected.size === 0;
    }

    root.querySelector('[data-batch-toggle]')?.addEventListener('click', () => {
        ssfdBatchMode = !ssfdBatchMode;
        ssfdSelected.clear();
        renderPanel();
    });

    root.querySelectorAll('.ssfd-batch-check').forEach(check => {
        check.addEventListener('change', () => {
            const id = check.closest('.ssfd-manage-row').dataset.manageId;
            if (check.checked) ssfdSelected.add(id);
            else ssfdSelected.delete(id);
            updateBatch();
        });
    });

    root.querySelector('[data-batch-all]')?.addEventListener('change', event => {
        ssfdSelected.clear();
        if (event.target.checked) {
            root.querySelectorAll('.ssfd-manage-row').forEach(row => {
                ssfdSelected.add(row.dataset.manageId);
            });
        }
        updateBatch();
    });

    root.querySelector('[data-batch-delete]')?.addEventListener('click', async () => {
        const state = characterState();
        if (!state || !ssfdSelected.size) return;

        const ids = new Set(ssfdSelected);
        const owner = characterKey();
        const extra = ids.has(state.defaultFlavorId)
            ? '（包含默认搭配）' : '';

        const result = await showModal({
            title: '删除选中的 ' + ids.size + ' 套风味？' + extra,
            placeholder: null,
            actions: [{value:'delete',label:'确认删除'}]
        });

        if (!result || characterKey() !== owner) return;

        state.flavors = state.flavors.filter(f => !ids.has(f.id));

        if (ids.has(state.defaultFlavorId)) state.defaultFlavorId = null;
        if (ids.has(state.activeFlavorId)) state.activeFlavorId = null;

        if (state.draft && ids.has(state.draft.baseFlavorId)) {
            state.draft.baseFlavorId = null;
        }

        ssfdSelected.clear();
        ssfdBatchMode = false;
        persist();
        renderPanel();
    });

    updateBatch();

    root.querySelector('[data-close]')?.addEventListener('click', closePanel);
    root.querySelector('[data-settings]')?.addEventListener('click', () => { root.querySelector('.ssfd-settings-sheet').hidden = false; });
    root.querySelector('[data-back]')?.addEventListener('click', () => { root.querySelector('.ssfd-settings-sheet').hidden = true; });
    root.querySelector('[data-save]')?.addEventListener('click', saveCurrent);
    root.querySelector('[data-compare]')?.addEventListener('click', openComparisonModal);
    root.querySelector('[data-copy-open]')?.addEventListener('click', openCopyModal);
    root.querySelector('[data-restore-draft]')?.addEventListener('click', restoreDraft);
    root.querySelector('[data-preset-filter]')?.addEventListener('change', event => {
        ssfdPresetFilter = event.target.value;
        renderPanel();
    });
    root.querySelectorAll('[data-flavor-id]').forEach(card => {
        card.addEventListener('click', event => {
            if (event.target.closest('.ssfd-drag-handle') || Date.now() < ssfdSuppressFlavorApplyUntil) return;
            applyFlavor(card.dataset.flavorId);
        });
        card.addEventListener('keydown', event => {
            if (event.target.closest('.ssfd-drag-handle')) return;
            if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                applyFlavor(card.dataset.flavorId);
            }
        });
    });
    bindFlavorSorting(root);
    root.querySelectorAll('[data-theme]').forEach(button => button.addEventListener('click', () => {
        settings().theme = button.dataset.theme;
        persist();
        renderPanel();
    }));
    root.querySelector('[data-update]')?.addEventListener('click', handlePreparedUpdate);
    root.querySelector('[data-auto-prepare]')?.addEventListener('change', event => {
        settings().autoPrepareUpdate = event.target.checked;
        persist();
        if (event.target.checked) {
            if (updateAvailable) void prepareUpdate();
            else void checkPreparedUpdate(true);
        }
    });
    refreshUpdateControl();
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
        if (action === 'edit') {
            const result = await showModal({ title: '编辑风味', value: flavor.name, placeholder: '风味名称', note: flavor.note || '', actions: [{ value: 'edit', label: '保存修改', primary: true }] });
            if (result?.text) {
                flavor.name = result.text;
                flavor.note = result.note;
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
    root.querySelector('[data-export]')?.addEventListener('click', exportBackup);
    root.querySelector('[data-import]')?.addEventListener('click', () => root.querySelector('[data-import-file]')?.click());
    root.querySelector('[data-import-file]')?.addEventListener('change', async event => {
        const file = event.target.files?.[0];
        if (!file) return;
        try {
            extension_settings[EXTENSION_KEY] = importData(JSON.parse(await file.text()));
            persist();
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
    entry.onclick = event => {
        event.preventDefault();
        event.stopPropagation();
        openPanel();
    };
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

function removeLegacySettingsEntry() {
    document.getElementById('ssfd-settings-entry')?.remove();
    return true;
}

async function installedManifestVersion() {
    const url = new URL('./manifest.json', import.meta.url);
    url.searchParams.set('ssfd_refresh', String(Date.now()));
    const response = await fetch(url, { cache: 'no-store' });
    if (!response.ok) throw new Error(`读取本地插件清单失败：${response.status}`);
    return String((await response.json()).version || '');
}

function wait(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

async function waitForInstalledVersionChange(timeout = 60_000, pollInterval = 1000) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
        try {
            const installed = await installedManifestVersion();
            if (installedVersionChanged(VERSION, installed)) return installed;
        } catch (error) {
            console.debug('[海盐预设档案] 等待更新文件落盘。', error);
        }
        await wait(pollInterval);
    }
    return '';
}

function waitUntilGenerationEnds(callback) {
    if (!isGenerating()) {
        callback();
        return;
    }
    let finished = false;
    const finish = () => {
        if (finished || isGenerating()) return;
        finished = true;
        clearInterval(poll);
        eventSource.removeListener?.(event_types.GENERATION_ENDED, finish);
        eventSource.removeListener?.(event_types.GENERATION_STOPPED, finish);
        callback();
    };
    const poll = setInterval(finish, 500);
    eventSource.on(event_types.GENERATION_ENDED, finish);
    eventSource.on(event_types.GENERATION_STOPPED, finish);
}

function refreshUpdateControl() {
    const root = document.getElementById(ROOT_ID);
    const button = root?.querySelector('[data-update]');
    if (button) {
        button.title = updateMessage;
        button.setAttribute('aria-label', updateMessage);
        const icon = button.querySelector('i');
        if (icon) icon.className = 'fa-solid ' + (updateReady ? 'fa-check' : 'fa-arrows-rotate') + (updateBusy ? ' fa-spin' : '');
        button.style.color = updateReady ? '#4ca879' : updateAvailable ? '#d69a45' : '';
    }
    const status = root?.querySelector('[data-update-status]');
    if (status) status.textContent = updateMessage;
}

async function extensionRequest(action) {
    const id = Object.keys(extensionTypes).find(x => x.split('/').pop() === EXTENSION_FOLDER);
    if (!id) throw Error('未找到安装目录');
    const response = await fetch('/api/extensions/' + action, {
        method: 'POST', headers: getRequestHeaders(),
        body: JSON.stringify({ extensionName: id.split('/').pop(), global: extensionTypes[id] === 'global' }),
    });
    if (!response.ok) throw Error(response.statusText);
    return response.json();
}

function showUpdateReadyNotice(installedVersion) {
    if (updateReadyNoticeShown) return;
    updateReadyNoticeShown = true;
    toastr.success('新版已下载完成，待刷新。', `海盐预设档案 V${String(installedVersion).replace(/^[vV]/, '')}`, {
        timeOut: 12000,
        extendedTimeOut: 3000,
        closeButton: true,
        progressBar: true,
        tapToDismiss: true,
    });
}

function markUpdateComplete(installedVersion) {
    if (!installedVersion || completedUpdateVersion === installedVersion) return;
    completedUpdateVersion = installedVersion;
    updateReady = true;
    updateAvailable = false;
    updateMessage = '新版已就绪，点击更新按钮刷新';
    refreshUpdateControl();
    showUpdateReadyNotice(installedVersion);
}

async function checkPreparedUpdate(force = false) {
    if (updateReady || updateBusy || (!force && Date.now() - updateLastCheck < 30000)) return;
    updateLastCheck = Date.now();
    updateBusy = true;
    updateMessage = '正在检查更新';
    refreshUpdateControl();
    try {
        const installed = await installedManifestVersion();
        if (installedVersionChanged(VERSION, installed)) {
            markUpdateComplete(installed);
            return;
        }
        const result = await extensionRequest('version');
        if (!result.remoteUrl || typeof result.isUpToDate !== 'boolean') throw Error('未找到可更新的仓库');
        updateAvailable = !result.isUpToDate;
        updateMessage = updateAvailable ? (settings().autoPrepareUpdate ? '发现新版，准备下载' : '发现新版，点击下载') : '当前已是最新版本';
    } catch (error) {
        updateMessage = '检查更新失败，可重试';
    } finally {
        updateBusy = false;
        refreshUpdateControl();
    }
    if (settings().autoPrepareUpdate && updateAvailable && !updateReady) await prepareUpdate();
}

async function prepareUpdate() {
    if (updateBusy || updateReady || !updateAvailable) return;
    updateBusy = true;
    updateMessage = '正在下载安装，可以继续聊天';
    refreshUpdateControl();
    toastr.info(updateMessage, '海盐预设档案');
    try {
        await saveSettings();
        const result = await extensionRequest('update');
        if (typeof result.isUpToDate !== 'boolean' || !result.shortCommitHash) throw Error('无法确认更新结果');
        const installed = await installedManifestVersion();
        updateReady = true;
        updateAvailable = false;
        updateMessage = '新版已就绪，点击更新按钮刷新';
        completedUpdateVersion = installed;
        showUpdateReadyNotice(installed);
    } catch (error) {
        updateMessage = '更新失败，可再次尝试';
        toastr.error(error.message, '海盐预设档案');
    } finally {
        updateBusy = false;
        refreshUpdateControl();
    }
}

async function handlePreparedUpdate() {
    if (updateBusy) return toastr.info(updateMessage);
    if (updateReady) {
        if (isGenerating() || isChatSaving || applying) return toastr.info('请先等待生成、聊天保存或风味切换完成。');
        updateBusy = true;
        refreshUpdateControl();
        try {
            await saveSettings();
            if (isGenerating() || isChatSaving || applying) throw Error('当前仍有操作进行中，请稍后刷新');
            location.reload();
        } catch (error) {
            updateBusy = false;
            refreshUpdateControl();
            toastr.error(error.message);
        }
        return;
    }
    if (updateAvailable) return prepareUpdate();
    await checkPreparedUpdate(true);
    if (!updateBusy && !updateReady) toastr.info(updateMessage);
}

function watchForNativeUpdate() {
    if (updateWatchPromise) return updateWatchPromise;
    updateWatchPromise = waitForInstalledVersionChange(120_000, 2000)
        .then(installed => {
            if (installed) markUpdateComplete(installed);
            return installed;
        })
        .finally(() => { updateWatchPromise = null; });
    return updateWatchPromise;
}

function bindNativeUpdateWatcher() {
    document.addEventListener('click', event => {
        const control = event.target.closest?.('button, .menu_button, [role="button"]');
        if (!control) return;
        const label = (control.textContent || '') + ' ' + (control.title || '');
        const row = control.closest?.('.extension_block');
        const rowName = String(row?.dataset?.name || '').split('/').pop();
        if ((control.classList.contains('btn_update') && rowName === EXTENSION_FOLDER) || /Update all|Update enabled|更新全部|更新已启用/i.test(label)) watchForNativeUpdate();
    }, true);
}

function ensurePresetEntry() {
    const select = document.getElementById('settings_preset_openai');
    if (!select || !select.parentElement) return;
    if (document.getElementById('ssfd-preset-quick')) return;

    const row = document.createElement('div');
    row.id = 'ssfd-preset-quick';
    row.style.cssText = 'display:flex;gap:6px;flex-wrap:wrap;margin:8px 0;';

    const save = document.createElement('button');
    save.type = 'button';
    save.className = 'menu_button';
    save.textContent = '＋ 保存当前搭配';
    save.onclick = async event => {
        event.preventDefault();
        event.stopPropagation();
        if (!currentCharacter()) {
            alert('请先打开角色聊天');
            return;
        }
        try {
            openPanelInternal();
            await saveCurrent();
        } catch (error) {
            alert('保存失败：' + error.message);
        }
    };

    const open = document.createElement('button');
    open.type = 'button';
    open.className = 'menu_button';
    open.textContent = '☆ 海盐预设档案';
    open.onclick = event => {
        event.preventDefault();
        event.stopPropagation();
        openPanel();
    };

    row.append(save, open);
    select.parentElement.insertAdjacentElement('afterend', row);
}

function ensureExtensionSurfaces() {
    for (const fn of [ensureMenuEntry, removeLegacySettingsEntry, ensurePresetEntry]) {
        try { fn(); }
        catch (error) { console.warn('[海盐]', error); }
    }
}


async function onContextMaybeChanged() {
    const nextKey = characterKey();
    if (!nextKey || nextKey === currentCharacterKey) {
        renderPanel();
        return;
    }
    currentCharacterKey = nextKey;
    ssfdPresetFilter = FILTER_ALL;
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
    bindNativeUpdateWatcher();
}

function init() {
    settings();
    // SillyTavern can rebuild extension surfaces after plugins load. Rechecking also
    // reattaches the handlers when a visible entry is replaced by a fresh node.
    setInterval(ensureExtensionSurfaces, 1000);
    ensureExtensionSurfaces();
    bindEvents();
    currentCharacterKey = characterKey();
    if (currentCharacterKey) applyDefaultForCurrentCharacter().catch(console.error);
    startPolling();
    void checkPreparedUpdate();
    setInterval(() => { if (!document.hidden) void checkPreparedUpdate(); }, 60000);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) void checkPreparedUpdate(true); });
    window.addEventListener('online', () => void checkPreparedUpdate(true));
    console.info(`[海盐预设档案] V${VERSION} 已加载。`);
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, { once: true });
else init();
