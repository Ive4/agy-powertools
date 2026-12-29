import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import vm from 'node:vm';
import {
  UI_SLOTS_FILENAME,
  discoverCompanionSlotProviders,
  isValidCompanionSlotKey,
  isValidCompanionSlotPluginId,
  listCompanionMods,
  scanInstalledCompanionMods,
  validateUiSlotsManifest
} from '../lib/companion-mods.mjs';
import {
  callCompanionSlotProvider,
  sanitizeComposerSlotResponse,
  sanitizeOverviewSlotResponse,
  sanitizeSlotActionResponse,
  sanitizeSlotPickerResponse,
  sanitizeSlotText,
  shutdownCompanionSlotWorkers
} from '../lib/companion-slots-bridge.mjs';
import {
  DEFAULT_SETTINGS,
  NON_PORTABLE_SETTING_KEYS,
  createSettingsStore,
  exportSettingsPayload,
  sanitizeImportedSettings
} from '../lib/settings.mjs';
import { startNativeIntegration } from '../lib/native-host.mjs';
import { getLocalePack } from '../lib/locales/index.mjs';
import { toZhTw } from '../lib/zh-tw.mjs';

const FORBIDDEN_DOTS = /[\u00b7\u2022\u2027\u30fb]/;

function makeTempDir(prefix = 'agy-slots-test-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return { dir, clean: () => rmSync(dir, { recursive: true, force: true }) };
}

function writeMockSlotWorker(filePath) {
  writeFileSync(filePath, `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', line => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.op === 'render' && req.slot === 'overview') {
    process.stdout.write(JSON.stringify({
      id: req.id,
      ok: true,
      title: '仓库与分支',
      badge: '未提交 2 · ↑1',
      badgeTone: 'warning',
      defaultOpen: true,
      headerActions: [
        { id: 'batch-commit', label: '一键提交', icon: 'commit', tone: 'active' },
        { id: 'refresh', label: '', icon: 'refresh', tooltip: '刷新' }
      ],
      rows: [{
        id: req.workspacePaths?.[0] || '',
        title: 'demo-repo',
        icon: 'folder',
        titleActionId: 'open-folder',
        tooltip: req.workspacePaths?.[0] || '',
        badges: [
          { text: '未提交 2', tone: 'warn', tooltip: 'staged 1 • unstaged 1' },
          { text: '未推 ↑1', tone: 'info' }
        ],
        picker: { id: 'branch', label: 'main', actionId: 'switch-branch' },
        actions: [
          { id: 'commit', label: '提交', icon: 'commit', tone: 'active' },
          { id: 'push', label: '推送', icon: 'push' }
        ]
      }]
    }) + '\\n');
    return;
  }
  if (req.op === 'render' && req.slot === 'composer') {
    process.stdout.write(JSON.stringify({
      id: req.id,
      ok: true,
      items: [{
        id: 'summary',
        icon: 'git',
        label: 'demo-repo',
        sublabel: 'main',
        tags: [{ text: '未提交 2', tone: 'warn' }],
        popover: {
          title: '仓库汇总',
          headerActions: [{ id: 'refresh', icon: 'refresh', tooltip: '刷新' }],
          rows: [{
            id: req.workspacePaths?.[0] || '',
            title: 'demo-repo',
            icon: 'folder',
            badges: [{ text: '未提交 2', tone: 'warn' }],
            actions: [{ id: 'commit', label: '一键提交', icon: 'commit', tone: 'active' }]
          }]
        }
      }]
    }) + '\\n');
    return;
  }
  if (req.op === 'picker' && req.pickerId === 'branch') {
    process.stdout.write(JSON.stringify({
      id: req.id,
      ok: true,
      options: [
        { id: 'local:main', label: 'main', group: '本地分支', current: true, disabled: false },
        { id: 'local:dev', label: 'dev', group: '本地分支', current: false, disabled: false },
        { id: 'local:wt-x', label: 'wt-x', sublabel: '已在其他工作树检出', group: '本地分支', current: false, disabled: true }
      ]
    }) + '\\n');
    return;
  }
  if (req.op === 'action') {
    if (req.actionId === 'open-outside') {
      process.stdout.write(JSON.stringify({ id: req.id, ok: true, openPath: req.value, refresh: false }) + '\\n');
      return;
    }
    if (req.actionId === 'open-folder') {
      process.stdout.write(JSON.stringify({ id: req.id, ok: true, openPath: req.rowId, refresh: false }) + '\\n');
      return;
    }
    process.stdout.write(JSON.stringify({
      id: req.id,
      ok: true,
      message: 'OK:' + req.actionId + ':' + (req.value || ''),
      refresh: true
    }) + '\\n');
    return;
  }
  process.stdout.write(JSON.stringify({ id: req.id, ok: false, error: 'Unsupported op' }) + '\\n');
});
`, 'utf8');
}

function createPanelsHarness(initialOpts = {}, envOverrides = {}) {
  const componentStates = new Map();
  let activeComponent = 'default';
  let hookIdx = 0;
  const effectRecords = new Map();
  const pendingEffects = [];
  const React = {
    Component: class Component {
      constructor(props) { this.props = props; this.state = {}; }
    },
    createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
    Fragment: 'fragment',
    useId: () => 'tip-slots',
    useRef: initial => {
      if (!componentStates.has(activeComponent)) componentStates.set(activeComponent, []);
      return componentStates.get(activeComponent)[hookIdx++] ??= { current: initial };
    },
    useState: init => {
      if (!componentStates.has(activeComponent)) componentStates.set(activeComponent, []);
      const states = componentStates.get(activeComponent);
      const i = hookIdx++;
      if (!(i in states)) states[i] = typeof init === 'function' ? init() : init;
      return [states[i], val => { states[i] = typeof val === 'function' ? val(states[i]) : val; }];
    },
    useEffect: (fn, deps) => {
      const key = `${activeComponent}:${hookIdx++}`;
      const prev = effectRecords.get(key);
      const changed = !prev || !Array.isArray(deps) || !Array.isArray(prev.deps)
        || deps.length !== prev.deps.length
        || deps.some((d, i) => !Object.is(d, prev.deps[i]));
      if (changed) {
        effectRecords.set(key, { deps: Array.isArray(deps) ? [...deps] : null, cleanup: prev?.cleanup });
        pendingEffects.push({ key, fn });
      }
    },
    useSyncExternalStore: (_, getSnap) => getSnap()
  };

  const dashboardCode = readFileSync(new URL('../lib/dashboard.mjs', import.meta.url), 'utf8').replaceAll('export function', 'function');
  const helperCode = readFileSync(new URL('../lib/account-helpers.mjs', import.meta.url), 'utf8').replaceAll('export function', 'function');
  const i18nCode = readFileSync(new URL('../lib/native-i18n.js', import.meta.url), 'utf8');
  const panelsCode = readFileSync(new URL('../lib/native-panels.js', import.meta.url), 'utf8');
  const currentOpts = { ...DEFAULT_SETTINGS, enabled: true, language: 'zh-CN', ...initialOpts };

  const context = vm.createContext({
    React,
    Intl,
    URL,
    Set,
    Map,
    Date,
    Math,
    JSON,
    Object,
    Array,
    Number,
    String,
    Boolean,
    Promise,
    RegExp,
    NodeFilter: { SHOW_TEXT: 4 },
    MutationObserver: class { observe() {} disconnect() {} },
    __agyToZhTw: toZhTw,
    __agyLocalePack: getLocalePack(currentOpts.language),
    window: { addEventListener() {}, removeEventListener() {} },
    location: { pathname: '/' },
    localStorage: { getItem: () => null, setItem() {} },
    document: {
      nodeType: 9,
      createTreeWalker: () => ({ nextNode: () => null }),
      createElement: () => ({ dataset: {}, remove() {} }),
      head: { append() {} },
      querySelector: () => null,
      querySelectorAll: () => []
    },
    setInterval: () => 1,
    clearInterval: () => {},
    setTimeout: () => 1,
    clearTimeout: () => {},
    navigator: { clipboard: { writeText: async () => {} } },
    UP: 'row', TP: 'card', VP: 'section', Uy: 'button', XP: 'switch', k0: 'disclosure',
    dq: props => ({ type: 'icon', props, children: [] }),
    Sy: 'tooltip', HC: 'popover', IC: 'popover-trigger', JC: 'popover-content',
    kT: 'select', lT: 'select-trigger', mT: 'select-menu', nT: 'select-item'
  });

  vm.runInContext(`(() => {
    ${dashboardCode}
    ${helperCode}
    globalThis.__agyDashboard = { modelIdentity, timestampToMs, resolveWeeklyQuotaWindow, dateRange, summarizeRequests, subscriptionIdentity, distributionModels, summarizeDevices, distributionDevices, projectIdentity, summarizeProjects, distributionProjects };
    globalThis.__agyAccounts = { resolveCurrentAccount, quotaGroupMeta, resolveModelQuotaGroup, accountBucketStatus, summarizeAccountQuota, formatRelativeTime, formatResetCountdown, formatCompactCountdown, accountInitials, selectAutoSwitchCandidate, weeklyPaceSummary };
    globalThis.__agyQuota = { weeklyPaceSummary };
  })();`, context);
  vm.runInContext(i18nCode, context);
  vm.runInContext(panelsCode, context);

  const patches = [];
  const panels = context.__agyPanels({
    version: '2.38.0',
    platform: 'linux',
    t: v => v,
    defaults: DEFAULT_SETTINGS,
    options: () => currentOpts,
    settingsError: () => '',
    state: () => ({ conversationId: 'conv-slots-1', contextWindow: { maxTokens: 200000 } }),
    currentState: () => ({ conversationId: 'conv-slots-1' }),
    currentConversationId: () => 'conv-slots-1',
    isRemoteSsh: () => false,
    accounts: () => null,
    account: () => null,
    dashboard: () => null,
    proxyStatus: () => null,
    capabilities: () => ({}),
    estimates: () => [],
    subscribe: () => () => {},
    revision: () => 0,
    request: async () => ({ ok: true }),
    change: async patch => {
      patches.push(patch);
      Object.assign(currentOpts, patch);
    },
    betaProviders: () => [],
    betaProvidersList: async () => ({ ok: true, providers: [] }),
    listExternalWorkers: async () => ({ ok: true }),
    ...envOverrides
  });

  const renderNode = (node, path = 'root') => {
    if (node == null || typeof node !== 'object') return node;
    if (Array.isArray(node)) return node.map((c, idx) => renderNode(c, `${path}[${idx}]`));
    if (typeof node.type === 'function') {
      const prevComp = activeComponent;
      const prevIdx = hookIdx;
      activeComponent = `${path}:${node.type.name || 'fn'}:${node.props?.key ?? ''}`;
      hookIdx = 0;
      const out = node.type({ ...node.props, children: node.children });
      activeComponent = prevComp;
      hookIdx = prevIdx;
      return renderNode(out, `${path}>${node.type.name || 'fn'}`);
    }
    return {
      ...node,
      props: node.props ? Object.fromEntries(Object.entries(node.props).map(([k, v]) => [k, (v && typeof v === 'object' && ('type' in v || Array.isArray(v))) ? renderNode(v, `${path}.${k}`) : v])) : {},
      children: (node.children || []).map((c, idx) => renderNode(c, `${path}.${idx}`))
    };
  };

  const find = (node, testId) => {
    if (!node || typeof node !== 'object') return null;
    if (Array.isArray(node)) {
      for (const c of node) { const hit = find(c, testId); if (hit) return hit; }
      return null;
    }
    if (node.props?.['data-testid'] === testId) return node;
    if (node.props) {
      for (const v of Object.values(node.props)) {
        if (v && typeof v === 'object') {
          const hit = find(v, testId);
          if (hit) return hit;
        }
      }
    }
    return find(node.children, testId);
  };

  const collectText = node => {
    if (node == null || typeof node === 'boolean') return '';
    if (typeof node === 'string' || typeof node === 'number') return String(node);
    if (Array.isArray(node)) return node.map(collectText).join(' ');
    const parts = [];
    for (const k of ['label', 'description', 'title', 'rightElement']) {
      if (node.props?.[k]) parts.push(collectText(node.props[k]));
    }
    if (node.children) parts.push(collectText(node.children));
    return parts.filter(Boolean).join(' ');
  };

  const flushEffects = async () => {
    const items = pendingEffects.splice(0, pendingEffects.length);
    for (const { key, fn } of items) {
      const rec = effectRecords.get(key);
      if (typeof rec?.cleanup === 'function') { try { rec.cleanup(); } catch {} rec.cleanup = null; }
      const cleanup = fn();
      if (typeof cleanup === 'function' && rec) rec.cleanup = cleanup;
    }
    await new Promise(r => setImmediate(r));
  };

  return {
    options: currentOpts,
    patches,
    renderOverviewSlots: () => renderNode(React.createElement(panels.OverviewCompanionSlots), 'OverviewCompanionSlots'),
    renderSettings: () => renderNode(React.createElement(panels.Settings), 'Settings'),
    find,
    collectText,
    flushEffects,
    dispose: () => panels.dispose?.()
  };
}

test('powertools-slots.json validation & discovery accept standard plugins, reject traversal/symlinks/spoofs, and ignore unrelated plugins', t => {
  const tmp = makeTempDir('agy-slot-disc-');
  t.after(tmp.clean);

  assert.equal(isValidCompanionSlotPluginId('antigravity-git-worktree'), true);
  assert.equal(isValidCompanionSlotPluginId('agy-powertools'), false);
  assert.equal(isValidCompanionSlotPluginId('../bad'), false);
  assert.equal(isValidCompanionSlotKey('antigravity-git-worktree:overview'), true);
  assert.equal(isValidCompanionSlotKey('antigravity-git-worktree:composer'), true);
  assert.equal(isValidCompanionSlotKey('antigravity-git-worktree:sidebar'), false);
  assert.equal(isValidCompanionSlotKey('agy-powertools:overview'), false);

  const pluginsDir = join(tmp.dir, 'plugins');
  const outsideDir = join(tmp.dir, 'outside');
  mkdirSync(pluginsDir, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });

  // 1. Valid non-agy-powertools-mods-* plugin declaring powertools-slots.json
  const gwDir = join(pluginsDir, 'antigravity-git-worktree');
  mkdirSync(join(gwDir, 'sidecars', 'panel'), { recursive: true });
  writeFileSync(join(gwDir, 'plugin.json'), JSON.stringify({ name: 'antigravity-git-worktree', displayName: 'Git Graph', version: '0.1.0' }));
  writeFileSync(join(gwDir, 'sidecars', 'panel', 'slot.mjs'), '// slot entry\n');
  writeFileSync(join(gwDir, UI_SLOTS_FILENAME), JSON.stringify({
    schemaVersion: 1,
    id: 'git-worktree',
    displayName: { 'zh-CN': 'Git 仓库', en: 'Git Repos' },
    runtime: 'node',
    entry: 'sidecars/panel/slot.mjs',
    slots: ['overview', 'composer'],
    permissions: ['workspace-read', 'workspace-write']
  }));

  // 2. Unrelated plugin without powertools-slots.json -> must stay ignored silently
  mkdirSync(join(pluginsDir, 'unrelated-plugin'), { recursive: true });
  writeFileSync(join(pluginsDir, 'unrelated-plugin', 'plugin.json'), JSON.stringify({ name: 'unrelated-plugin', version: '1.0.0' }));

  // 3. Invalid traversal entry -> rejected with entry-path-escape
  const badDir = join(pluginsDir, 'bad-slots-plugin');
  mkdirSync(badDir, { recursive: true });
  writeFileSync(join(badDir, 'plugin.json'), JSON.stringify({ name: 'bad-slots-plugin', version: '1.0.0' }));
  writeFileSync(join(badDir, UI_SLOTS_FILENAME), JSON.stringify({
    schemaVersion: 1,
    id: 'bad-slots',
    entry: '../escape.mjs',
    slots: ['overview']
  }));

  // 4. Spoofed plugin.json name -> skipped
  const spoofDir = join(pluginsDir, 'spoof-slots-plugin');
  mkdirSync(spoofDir, { recursive: true });
  writeFileSync(join(spoofDir, 'plugin.json'), JSON.stringify({ name: 'agy-powertools', version: '9.9.9' }));
  writeFileSync(join(spoofDir, 'entry.mjs'), '// ok\n');
  writeFileSync(join(spoofDir, UI_SLOTS_FILENAME), JSON.stringify({ schemaVersion: 1, id: 'spoof', entry: 'entry.mjs', slots: ['overview'] }));

  // 5. Symlinked plugin dir -> ignored
  const extPlugin = join(outsideDir, 'ext-slot-plugin');
  mkdirSync(extPlugin, { recursive: true });
  writeFileSync(join(extPlugin, 'plugin.json'), JSON.stringify({ name: 'ext-slot-plugin', version: '1.0.0' }));
  writeFileSync(join(extPlugin, 'entry.mjs'), '// ok\n');
  writeFileSync(join(extPlugin, UI_SLOTS_FILENAME), JSON.stringify({ schemaVersion: 1, id: 'ext-slot', entry: 'entry.mjs', slots: ['overview'] }));
  try {
    symlinkSync(extPlugin, join(pluginsDir, 'ext-slot-plugin'), process.platform === 'win32' ? 'junction' : 'dir');
  } catch { /* ignore if platform forbids symlink */ }

  const scan = scanInstalledCompanionMods({ pluginsDir });
  assert.deepEqual(scan.installed.map(m => m.id), ['antigravity-git-worktree', 'bad-slots-plugin']);
  assert.equal(scan.installed[0].uiSlots?.id, 'git-worktree');
  assert.deepEqual(scan.installed[0].uiSlots?.slots, ['overview', 'composer']);
  assert.equal(scan.installed[1].uiSlotsError, 'entry-path-escape');

  const disc = discoverCompanionSlotProviders({
    pluginsDir,
    trustedModIds: ['antigravity-git-worktree'],
    disabledSlots: ['antigravity-git-worktree:composer']
  });
  assert.equal(disc.providers.length, 1);
  assert.equal(disc.providers[0].trusted, true);
  assert.deepEqual(disc.providers[0].enabledSlots, ['overview']);

  const listed = listCompanionMods({ pluginsDir, registryPath: join(tmp.dir, 'missing-reg.json') });
  const gwMod = listed.mods.find(m => m.id === 'antigravity-git-worktree');
  assert.ok(gwMod?.uiSlots);
  assert.equal('entryPath' in gwMod.uiSlots, false, 'entryPath must not leak to renderer');

  assert.equal(validateUiSlotsManifest({ schemaVersion: 1, id: 'x', entry: 'a.txt', slots: ['overview'] }, { realModRoot: gwDir }).ok, false);
});

test('trustedCompanionSlots and disabledCompanionSlots default empty, validate strictly, and stay non-portable', t => {
  const tmp = makeTempDir('agy-slot-settings-');
  t.after(tmp.clean);

  assert.deepEqual(DEFAULT_SETTINGS.trustedCompanionSlots, []);
  assert.deepEqual(DEFAULT_SETTINGS.disabledCompanionSlots, []);
  assert.equal(NON_PORTABLE_SETTING_KEYS.has('trustedCompanionSlots'), true);
  assert.equal(NON_PORTABLE_SETTING_KEYS.has('disabledCompanionSlots'), true);

  const store = createSettingsStore(tmp.dir);
  store.set({
    trustedCompanionSlots: ['antigravity-git-worktree', 'antigravity-git-worktree'],
    disabledCompanionSlots: ['antigravity-git-worktree:composer']
  });
  assert.deepEqual(store.get().trustedCompanionSlots, ['antigravity-git-worktree']);
  assert.deepEqual(store.get().disabledCompanionSlots, ['antigravity-git-worktree:composer']);

  // Invalid values rejected by settings store
  assert.throws(() => store.set({ trustedCompanionSlots: ['agy-powertools'] }));
  assert.throws(() => store.set({ disabledCompanionSlots: ['bad:slot'] }));
  assert.deepEqual(store.get().trustedCompanionSlots, ['antigravity-git-worktree']);
  assert.deepEqual(store.get().disabledCompanionSlots, ['antigravity-git-worktree:composer']);

  // Non-portable: excluded from export & stripped on import
  const exported = exportSettingsPayload({
    ...DEFAULT_SETTINGS,
    trustedCompanionSlots: ['antigravity-git-worktree'],
    disabledCompanionSlots: ['antigravity-git-worktree:overview']
  });
  assert.equal('trustedCompanionSlots' in exported.settings, false);
  assert.equal('disabledCompanionSlots' in exported.settings, false);

  const imported = sanitizeImportedSettings({
    ...exported,
    settings: {
      ...exported.settings,
      trustedCompanionSlots: ['antigravity-git-worktree'],
      disabledCompanionSlots: ['antigravity-git-worktree:overview']
    }
  });
  assert.equal('trustedCompanionSlots' in imported.patch, false);
  assert.equal('disabledCompanionSlots' in imported.patch, false);
});

test('companionSlots bridge sanitizes forbidden dots and native-host RPCs enforce zero-I/O DISABLED, SSH skip, worker round-trip, and openPath containment', async t => {
  assert.equal(FORBIDDEN_DOTS.test(sanitizeSlotText('a · b • c ‧ d ・ e')), false);
  const ovSan = sanitizeOverviewSlotResponse({ title: 'T · 1', badge: '未提交 2 • ↑1', badgeTone: 'bad', rows: [{ id: 'r1', title: 'Repo', icon: 'evil', badges: [{ text: 'ok · 1', tone: 'ok' }] }] });
  assert.equal(FORBIDDEN_DOTS.test(ovSan.title + ovSan.badge), false);
  assert.equal(ovSan.badgeTone, 'neutral');
  assert.equal('icon' in ovSan.rows[0], false);
  assert.equal(sanitizeComposerSlotResponse({ hidden: true }).hidden, true);
  assert.equal(sanitizeSlotPickerResponse({ ok: true, options: [{ id: '1', label: 'a · b' }] }).options[0].label.includes('·'), false);
  assert.equal(sanitizeSlotActionResponse({ ok: true, message: 'done • ok', refresh: false }).refresh, false);

  const tmp = makeTempDir('agy-slot-host-');
  const home = join(tmp.dir, 'home');
  const pluginsDir = join(home, '.gemini', 'config', 'plugins');
  const modDir = join(pluginsDir, 'antigravity-git-worktree');
  const wsDir = join(tmp.dir, 'ws-a');
  const outsideDir = join(tmp.dir, 'outside');
  mkdirSync(modDir, { recursive: true });
  mkdirSync(wsDir, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });

  const workerPath = join(modDir, 'slot-worker.mjs');
  writeMockSlotWorker(workerPath);
  writeFileSync(join(modDir, 'plugin.json'), JSON.stringify({ name: 'antigravity-git-worktree', displayName: 'Git Graph', version: '0.1.0' }));
  writeFileSync(join(modDir, UI_SLOTS_FILENAME), JSON.stringify({
    schemaVersion: 1,
    id: 'git-worktree',
    displayName: { 'zh-CN': 'Git 仓库', en: 'Git Repos' },
    runtime: 'node',
    entry: 'slot-worker.mjs',
    slots: ['overview', 'composer'],
    permissions: ['workspace-read', 'workspace-write']
  }));

  const portFile = join(tmp.dir, 'DevToolsActivePort');
  writeFileSync(portFile, '54996');
  const origin = 'https://127.0.0.1:54996';
  const target = { id: 'hub', type: 'page', url: origin, title: 'Antigravity', webSocketDebuggerUrl: 'ws://127.0.0.1:54996/devtools/page/hub' };
  t.mock.method(globalThis, 'fetch', async () => ({ json: async () => [target] }));

  let trustedCompanionSlots = [];
  let disabledCompanionSlots = [];
  let isSsh = false;
  let receive;
  let reqId = 0;
  const replies = new Map();
  const host = startNativeIntegration({
    dataDir: tmp.dir,
    home,
    portFile,
    wsl: false,
    settings: { get: () => ({ enabled: true, language: 'zh-CN', trustedCompanionSlots, disabledCompanionSlots }) },
    parseSessionData: () => ({
      conversationId: 'conv-slot-1',
      workspace: { name: 'ws-a', path: wsDir },
      workspaceDetails: { primaryPath: wsDir, folders: [{ name: 'ws-a', path: wsDir }] }
    }),
    onStatus() {},
    discover: async () => [],
    connect: async () => ({
      socket: { addEventListener() {}, close() {} },
      onEvent(fn) { receive = fn; },
      async send(method, params = {}) {
        if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'f1' } } };
        if (method === 'Runtime.enable') {
          await receive({ method: 'Runtime.executionContextCreated', params: { context: { id: 1, origin, auxData: { isDefault: true, frameId: 'f1' } } } });
        }
        if (method === 'Page.addScriptToEvaluateOnNewDocument') return { identifier: 's1' };
        if (method === 'Runtime.evaluate' && params.expression.includes('const isHub=')) {
          return { result: { value: { isHub: true, remoteSsh: isSsh } } };
        }
        if (method === 'Runtime.evaluate' && params.expression.startsWith('globalThis.__agyPowertoolsReceive?.(')) {
          vm.runInNewContext(params.expression, {
            __agyPowertoolsReceive: (id, value) => replies.set(id, JSON.parse(JSON.stringify(value)))
          });
        }
        return { result: { value: false } };
      }
    })
  });
  t.after(async () => {
    shutdownCompanionSlotWorkers();
    await host();
    tmp.clean();
  });
  await host.ready;
  const rpc = async (method, payload = {}) => {
    const id = ++reqId;
    await receive({ method: 'Runtime.bindingCalled', params: { name: '__agyPowertoolsHost', executionContextId: 1, payload: JSON.stringify({ id, method, ...payload }) } });
    return replies.get(id);
  };

  // Untrusted -> DISABLED
  const offRes = await rpc('companionSlots.render', { slot: 'overview', conversationId: 'conv-slot-1' });
  assert.equal(offRes.enabled, false);
  assert.equal(offRes.code, 'DISABLED');

  // Trusted + overview disabled -> DISABLED for overview, active for composer
  trustedCompanionSlots = ['antigravity-git-worktree'];
  disabledCompanionSlots = ['antigravity-git-worktree:overview'];
  const ovDisabled = await rpc('companionSlots.render', { slot: 'overview', conversationId: 'conv-slot-1' });
  assert.equal(ovDisabled.enabled, false);
  assert.equal(ovDisabled.code, 'DISABLED');
  const compRes = await rpc('companionSlots.render', { slot: 'composer', conversationId: 'conv-slot-1' });
  assert.equal(compRes.enabled, true);
  assert.equal(compRes.providers.length, 1);
  assert.equal(compRes.providers[0].items[0].label, 'demo-repo');

  // Both enabled -> overview render + picker + action + forbidden-dot sanitization
  disabledCompanionSlots = [];
  const ovRes = await rpc('companionSlots.render', { slot: 'overview', conversationId: 'conv-slot-1' });
  assert.equal(ovRes.enabled, true);
  assert.equal(ovRes.providers[0].title, '仓库与分支');
  assert.equal(FORBIDDEN_DOTS.test(ovRes.providers[0].badge), false);
  assert.equal(FORBIDDEN_DOTS.test(ovRes.providers[0].rows[0].badges[0].tooltip), false);

  const pickRes = await rpc('companionSlots.picker', { slot: 'overview', modId: 'antigravity-git-worktree', pickerId: 'branch', rowId: wsDir, conversationId: 'conv-slot-1' });
  assert.equal(pickRes.ok, true);
  assert.equal(pickRes.options.length, 3);
  assert.equal(pickRes.options[2].disabled, true);

  const actRes = await rpc('companionSlots.action', { slot: 'overview', modId: 'antigravity-git-worktree', actionId: 'switch-branch', rowId: wsDir, value: 'local:dev', conversationId: 'conv-slot-1' });
  assert.equal(actRes.ok, true);
  assert.equal(actRes.message, 'OK:switch-branch:local:dev');

  // Out-of-workspace openPath must be blocked
  const escRes = await rpc('companionSlots.action', { slot: 'overview', modId: 'antigravity-git-worktree', actionId: 'open-outside', rowId: wsDir, value: outsideDir, conversationId: 'conv-slot-1' });
  assert.equal(escRes.ok, false);
  assert.equal(escRes.code, 'WORKSPACE_NOT_FOUND');

  // Direct callCompanionSlotProvider sanity check
  const direct = await callCompanionSlotProvider({ modId: 'antigravity-git-worktree', id: 'git-worktree', entryPath: workerPath }, { op: 'render', slot: 'overview', workspacePaths: [wsDir] });
  assert.equal(direct.ok, true);
  assert.equal(direct.title, '仓库与分支');
});

test('OverviewCompanionSlots and CompanionModsSection render slot cards, picker, actions, and per-slot trust switches cleanly', async () => {
  const actionCalls = [];
  const refreshCalls = [];
  const snapshot = {
    providers: [{
      modId: 'antigravity-git-worktree',
      providerId: 'git-worktree',
      displayName: { 'zh-CN': 'Git 仓库', en: 'Git Repos' },
      hidden: false,
      title: '仓库与分支',
      badge: '未提交 2',
      badgeTone: 'warning',
      defaultOpen: true,
      headerActions: [{ id: 'batch-commit', label: '一键提交', icon: 'commit', tone: 'active' }],
      rows: [{
        id: '/w/demo',
        title: 'demo',
        icon: 'folder',
        titleActionId: 'open-folder',
        tooltip: '/w/demo',
        badges: [{ text: '未提交 2', tone: 'warn' }],
        picker: { id: 'branch', label: 'main', actionId: 'switch-branch' },
        actions: [{ id: 'pull', label: '拉取', icon: 'pull' }, { id: 'push', label: '推送', icon: 'push' }]
      }]
    }]
  };

  const ui = createPanelsHarness(
    { trustedCompanionSlots: ['antigravity-git-worktree'], disabledCompanionSlots: [] },
    {
      companionSlotsForConversation: () => snapshot,
      refreshCompanionSlots: async (...args) => { refreshCalls.push(args); return snapshot; },
      companionSlotPicker: async () => ({
        ok: true,
        options: [
          { id: 'local:main', label: 'main', group: '本地分支', current: true, disabled: false },
          { id: 'local:feat', label: 'feat', group: '本地分支', current: false, disabled: false }
        ]
      }),
      runCompanionSlotAction: async payload => {
        actionCalls.push(payload);
        return { ok: true, message: '操作完成', refresh: true };
      },
      listCompanionMods: async () => ({
        ok: true,
        docsUrl: 'https://github.com/WhiteBr1ck/agy-powertools/blob/main/docs/COMPANION_PLUGINS.md',
        mods: [{
          id: 'antigravity-git-worktree',
          name: 'Git Graph',
          source: 'local',
          installed: true,
          installedVersion: '0.1.0',
          summary: { 'zh-CN': 'Git 面板', en: 'Git panel' },
          uiSlots: { schemaVersion: 1, id: 'git-worktree', slots: ['overview', 'composer'], permissions: ['workspace-read', 'workspace-write'] }
        }]
      })
    }
  );

  // 1. OverviewCompanionSlots renders rows, badges, picker, and runs actions
  let tree = ui.renderOverviewSlots();
  assert.ok(tree);
  const fullText = ui.collectText(tree);
  assert.match(fullText, /仓库与分支/);
  assert.match(fullText, /未提交 2/);
  assert.match(fullText, /拉取/);
  assert.match(fullText, /推送/);
  assert.equal(FORBIDDEN_DOTS.test(fullText), false);

  ui.find(tree, 'agy-slot-ov-act-antigravity-git-worktree-0-pull').props.onClick();
  await new Promise(r => setImmediate(r));
  assert.equal(actionCalls[0].actionId, 'pull');
  assert.equal(refreshCalls.length > 0, true);

  ui.find(tree, 'agy-slot-ov-picker-antigravity-git-worktree-0').props.onClick();
  await new Promise(r => setImmediate(r));
  tree = ui.renderOverviewSlots();
  assert.ok(ui.find(tree, 'agy-companion-slot-picker'));
  ui.find(tree, 'agy-slot-picker-opt-local:feat').props.onClick();
  await new Promise(r => setImmediate(r));
  assert.equal(actionCalls[1].actionId, 'switch-branch');
  assert.equal(actionCalls[1].value, 'local:feat');

  // Whole-row click triggers titleActionId while ignoring nested button targets
  const rowNode = ui.find(tree, 'agy-slot-ov-row-antigravity-git-worktree-0');
  assert.equal(rowNode.props['data-clickable'], 'true');
  const callsBeforeRow = actionCalls.length;
  rowNode.props.onClick({ target: { closest: sel => (sel.includes('button') ? {} : null) } });
  await new Promise(r => setImmediate(r));
  assert.equal(actionCalls.length, callsBeforeRow, 'Nested button click inside row must be ignored by row handler');
  rowNode.props.onClick({ target: { closest: () => null } });
  await new Promise(r => setImmediate(r));
  assert.equal(actionCalls.length, callsBeforeRow + 1);
  assert.equal(actionCalls[actionCalls.length - 1].actionId, 'open-folder');

  // 2. CompanionModsSection exposes master trust + per-slot overview/composer toggles
  let sTree = ui.renderSettings();
  ui.find(sTree, 'agy-settings-cat-beta').props.onClick();
  sTree = ui.renderSettings();
  await ui.flushEffects();
  sTree = ui.renderSettings();
  assert.ok(ui.find(sTree, 'agy-mod-slots-badge-antigravity-git-worktree'));
  ui.find(sTree, 'agy-mod-action-antigravity-git-worktree').props.onClick();
  sTree = ui.renderSettings();
  assert.ok(ui.find(sTree, 'agy-mod-slots-trust-antigravity-git-worktree'));
  const compToggle = ui.find(sTree, 'agy-mod-slot-toggle-antigravity-git-worktree-composer');
  assert.ok(compToggle);
  compToggle.props.onCheckedChange(false);
  assert.deepEqual(Array.from(ui.options.disabledCompanionSlots), ['antigravity-git-worktree:composer']);
  ui.dispose();
});

test('sidecar metadata validation, openSidecar action response, and ComposerGitPill / ComposerCompanionSlots sidebar routing', async t => {
  // 1. validateUiSlotsManifest validates and sanitizes sidecar metadata
  const tmp = makeTempDir('agy-slots-sidecar-');
  t.after(tmp.clean);
  const workerPath = join(tmp.dir, 'slot-worker.mjs');
  writeMockSlotWorker(workerPath);
  const validSidecar = validateUiSlotsManifest({
    schemaVersion: 1,
    id: 'git-worktree',
    runtime: 'node',
    entry: 'slot-worker.mjs',
    slots: ['overview', 'composer'],
    permissions: ['workspace-read'],
    sidecar: {
      title: 'Git Graph',
      id: 'panel',
      handles: ['GIT', 'git', '../bad', 'valid_handle', '1invalid']
    }
  }, { realModRoot: tmp.dir });
  assert.equal(validSidecar.ok, true);
  assert.deepEqual(validSidecar.uiSlots.sidecar, {
    title: 'Git Graph',
    id: 'panel',
    handles: ['git', 'valid_handle']
  });

  // 2. sanitizeSlotActionResponse parses boolean and object openSidecar cleanly
  assert.deepEqual(sanitizeSlotActionResponse({ ok: true, openSidecar: true }).openSidecar, { title: '', sidecarId: '' });
  assert.deepEqual(
    sanitizeSlotActionResponse({ ok: true, openSidecar: { title: 'Git · Graph', sidecarId: 'panel' } }).openSidecar,
    { title: 'Git - Graph', sidecarId: 'panel' }
  );
  assert.equal(sanitizeSlotActionResponse({ ok: true }).openSidecar, null);

  // 3. native-host companionSlots.action returns openSidecar without calling openLocalFile
  const homeDir = join(tmp.dir, 'home');
  const pluginsDir = join(homeDir, '.gemini', 'config', 'plugins');
  const modDir = join(pluginsDir, 'antigravity-git-worktree');
  const wsDir = join(tmp.dir, 'ws');
  mkdirSync(modDir, { recursive: true });
  mkdirSync(wsDir, { recursive: true });
  writeFileSync(join(modDir, 'plugin.json'), JSON.stringify({ name: 'antigravity-git-worktree', displayName: 'Git Graph', version: '0.2.0' }));
  writeFileSync(join(modDir, UI_SLOTS_FILENAME), JSON.stringify({
    schemaVersion: 1,
    id: 'git-worktree',
    runtime: 'node',
    entry: 'worker.mjs',
    slots: ['overview', 'composer'],
    permissions: ['workspace-read'],
    sidecar: { title: 'Git Graph', id: 'panel', handles: ['git'] }
  }));
  writeFileSync(join(modDir, 'worker.mjs'), `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', line => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.op === 'action' && req.actionId === 'open-panel') {
    process.stdout.write(JSON.stringify({ id: req.id, ok: true, openSidecar: { title: 'Git Graph', sidecarId: 'panel' }, openPath: req.rowId, refresh: false }) + '\\n');
    return;
  }
  process.stdout.write(JSON.stringify({ id: req.id, ok: true, hidden: true }) + '\\n');
});
`);
  let openFileCalls = 0;
  const portFile = join(tmp.dir, 'DevToolsActivePort');
  writeFileSync(portFile, '54995');
  const origin = 'https://127.0.0.1:54995';
  const target = { id: 'hub', type: 'page', url: origin, title: 'Antigravity', webSocketDebuggerUrl: 'ws://127.0.0.1:54995/devtools/page/hub' };
  t.mock.method(globalThis, 'fetch', async () => ({ json: async () => [target] }));
  let receive;
  let reqId = 0;
  const replies = new Map();
  const host = startNativeIntegration({
    dataDir: tmp.dir,
    home: homeDir,
    portFile,
    wsl: false,
    settings: {
      get: () => ({ enabled: true, language: 'zh-CN', trustedCompanionSlots: ['antigravity-git-worktree'], disabledCompanionSlots: [] })
    },
    openLocalFile: async () => { openFileCalls += 1; return { ok: true }; },
    parseSessionData: () => ({
      conversationId: 'conv-sidecar-1',
      workspace: { name: 'ws', path: wsDir },
      workspaceDetails: { primaryPath: wsDir, folders: [{ name: 'ws', path: wsDir }] }
    }),
    onStatus() {},
    discover: async () => [],
    connect: async () => ({
      socket: { addEventListener() {}, close() {} },
      onEvent(fn) { receive = fn; },
      async send(method, params = {}) {
        if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'f1' } } };
        if (method === 'Runtime.enable') {
          await receive({ method: 'Runtime.executionContextCreated', params: { context: { id: 1, origin, auxData: { isDefault: true, frameId: 'f1' } } } });
        }
        if (method === 'Page.addScriptToEvaluateOnNewDocument') return { identifier: 's1' };
        if (method === 'Runtime.evaluate' && params.expression.includes('const isHub=')) {
          return { result: { value: { isHub: true, remoteSsh: false } } };
        }
        if (method === 'Runtime.evaluate' && params.expression.startsWith('globalThis.__agyPowertoolsReceive?.(')) {
          vm.runInNewContext(params.expression, {
            __agyPowertoolsReceive: (id, value) => replies.set(id, JSON.parse(JSON.stringify(value)))
          });
        }
        return { result: { value: false } };
      }
    })
  });
  t.after(async () => {
    shutdownCompanionSlotWorkers();
    await host();
  });
  await host.ready;
  const rpc = async (method, payload = {}) => {
    const id = ++reqId;
    await receive({ method: 'Runtime.bindingCalled', params: { name: '__agyPowertoolsHost', executionContextId: 1, payload: JSON.stringify({ id, method, ...payload }) } });
    return replies.get(id);
  };
  const sidecarAct = await rpc('companionSlots.action', {
    slot: 'composer',
    modId: 'antigravity-git-worktree',
    actionId: 'open-panel',
    rowId: wsDir,
    conversationId: 'conv-sidecar-1'
  });
  assert.equal(sidecarAct.ok, true);
  assert.equal(openFileCalls, 0, 'openSidecar must never call openLocalFile');
  assert.deepEqual(sidecarAct.openSidecar, {
    modId: 'antigravity-git-worktree',
    displayName: 'Git Graph',
    title: 'Git Graph',
    sidecarId: 'panel'
  });

  // 4. native-ui.js: ComposerCompanionSlots mounts with composerGitBar:false & opens sidebar tab on openSidecar;
  //    ComposerGitPill routes clicks to sidebar tab when git companion exists, else falls back to git.openFolder
  const uiSrc = readFileSync(new URL('../lib/native-ui.js', import.meta.url), 'utf8');
  const findAll = (node, pred, acc = []) => {
    if (!node || typeof node !== 'object') return acc;
    if (Array.isArray(node)) { node.forEach(c => findAll(c, pred, acc)); return acc; }
    if (pred(node)) acc.push(node);
    if (Array.isArray(node.children)) node.children.forEach(c => findAll(c, pred, acc));
    return acc;
  };
  const findTid = (node, tid) => findAll(node, n => n?.props?.['data-testid'] === tid)[0] || null;
  const runUiScenario = async ({ settingsObj, slotProviders, gitData }) => {
    const rpcCalls = [];
    let sidecarTabClicks = 0;
    const auxTab = {
      tagName: 'BUTTON',
      textContent: 'Git Graph',
      dataset: {},
      children: [],
      getAttribute: k => (k === 'role' ? 'tab' : ''),
      hasAttribute: () => false,
      querySelector: () => null,
      querySelectorAll: () => [],
      getBoundingClientRect: () => ({ width: 90, height: 28, left: 800, right: 890 }),
      click: () => { sidecarTabClicks += 1; }
    };
    const tabStrip = {
      children: [auxTab],
      getAttribute: () => '',
      hasAttribute: () => false,
      removeAttribute: () => {},
      setAttribute: () => {},
      querySelector: () => null,
      querySelectorAll: () => []
    };
    const tabBar = {
      children: [tabStrip],
      nextElementSibling: { children: [], setAttribute: () => {}, removeAttribute: () => {}, querySelector: () => null, querySelectorAll: () => [] },
      addEventListener: () => {},
      removeEventListener: () => {},
      querySelector: sel => (sel === '.overflow-x-auto' ? tabStrip : null),
      querySelectorAll: () => []
    };
    const nativeAux = {
      offsetWidth: 420,
      clientWidth: 420,
      getBoundingClientRect: () => ({ width: 420, left: 700, right: 1120 }),
      querySelector: sel => (sel.includes('border-b') ? tabBar : null),
      querySelectorAll: () => []
    };
    const auxSplit = {
      clientWidth: 1120,
      children: [{}, {}, nativeAux],
      getBoundingClientRect: () => ({ width: 1120, left: 0, right: 1120 }),
      querySelector: () => null,
      querySelectorAll: () => []
    };
    const makeDomNode = (tag = 'div') => {
      const node = {
        tagName: tag.toUpperCase(),
        isConnected: true,
        childNodes: [],
        children: [],
        dataset: {},
        style: { setProperty: () => {}, removeProperty: () => {}, getPropertyValue: () => '' },
        parentElement: null,
        nextSibling: null,
        _queries: {},
        get firstChild() { return this.childNodes[0] || null; },
        insertBefore(child, ref) {
          child.parentElement = this;
          child.isConnected = true;
          const idx = ref ? this.childNodes.indexOf(ref) : -1;
          if (idx >= 0) this.childNodes.splice(idx, 0, child);
          else this.childNodes.push(child);
          this.children = this.childNodes;
          for (let i = 0; i < this.childNodes.length; i++) this.childNodes[i].nextSibling = this.childNodes[i + 1] || null;
          return child;
        },
        append(...nodes) {
          for (const n of nodes) if (n && typeof n === 'object') this.insertBefore(n, null);
        },
        appendChild(n) {
          return this.insertBefore(n, null);
        },
        remove() {
          this.isConnected = false;
          if (!this.parentElement) return;
          this.parentElement.childNodes = this.parentElement.childNodes.filter(c => c !== this);
          this.parentElement.children = this.parentElement.childNodes;
        },
        setAttribute(k, v) { if (k.startsWith('data-')) this.dataset[k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = String(v); },
        getAttribute(k) { if (k === 'data-agy-powertools-root') return this.dataset.agyPowertoolsRoot || ''; return ''; },
        hasAttribute: () => false,
        removeAttribute: () => {},
        matches: sel => sel === '.surface-composer-card' && node === card,
        closest: sel => (sel === '.surface-composer-card' ? card : null),
        querySelector: sel => node._queries[sel]?.[0] || null,
        querySelectorAll: sel => node._queries[sel] || []
      };
      return node;
    };
    const pane = makeDomNode('div');
    const card = makeDomNode('div');
    const footer = makeDomNode('div');
    const anchor = makeDomNode('div');
    const modelTrigger = makeDomNode('button');
    modelTrigger.textContent = 'Model';
    card._queries['[data-testid="model-selector-trigger"]'] = [modelTrigger];
    footer.insertBefore(anchor, null);
    anchor.insertBefore(modelTrigger, null);
    card.insertBefore(footer, null);
    pane.insertBefore(card, null);
    const renderedByMount = new Map();
    const states = new Map();
    let curKey = 'root';
    let hookI = 0;
    const renderTree = (key, el) => {
      if (!el || typeof el !== 'object') return el;
      if (Array.isArray(el)) return el.map((c, i) => renderTree(`${key}[${i}]`, c));
      if (typeof el.type === 'function') {
        const prevKey = curKey;
        const prevI = hookI;
        curKey = `${key}:${el.type.name || 'fn'}`;
        hookI = 0;
        let out;
        try { out = el.type({ ...(el.props || {}), children: el.children }); }
        finally { curKey = prevKey; hookI = prevI; }
        return renderTree(`${key}:out`, out);
      }
      return { ...el, children: (el.children || []).map((c, i) => renderTree(`${key}.${i}`, c)) };
    };
    const effectQueue = [];
    const doc = {
      readyState: 'complete',
      visibilityState: 'visible',
      documentElement: {
        style: { setProperty: () => {}, removeProperty: () => {} },
        setAttribute: () => {},
        removeAttribute: () => {},
        getAttribute: () => '',
        toggleAttribute: () => {},
        hasAttribute: () => false
      },
      body: makeDomNode('body'),
      head: makeDomNode('head'),
      createElement: t => makeDomNode(t),
      createElementNS: (_, t) => makeDomNode(t),
      createTextNode: t => ({ textContent: t }),
      getElementById: () => null,
      addEventListener: () => {},
      removeEventListener: () => {},
      querySelector: sel => {
        if (sel === '[data-testid="aux-pane-split"]') return auxSplit;
        if (sel === '[data-testid="overview-panel"]') return null;
        return null;
      },
      querySelectorAll: sel => {
        if (sel === '[data-testid="model-selector-trigger"]') return [modelTrigger];
        return [];
      }
    };
    const ctx = vm.createContext({
      document: doc,
      window: null,
      location: { pathname: '/c/conv-ui-1', href: 'app://local/c/conv-ui-1', search: '' },
      navigator: { language: 'zh-CN' },
      localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
      MutationObserver: class { observe() {} disconnect() {} },
      ResizeObserver: class { observe() {} disconnect() {} },
      getComputedStyle: () => ({ display: 'flex', flexDirection: 'column', visibility: 'visible' }),
      AbortController,
      setTimeout,
      clearTimeout,
      setInterval: () => 0,
      clearInterval: () => {},
      queueMicrotask,
      Date,
      JSON,
      Map,
      Set,
      WeakMap,
      Symbol,
      Promise,
      URL,
      Math,
      Number,
      String,
      Boolean,
      Array,
      Object,
      RegExp,
      Error,
      console,
      HC: props => ({ type: 'popover', props, children: props.children }),
      IC: props => ({ type: 'popover-trigger', props, children: props.children }),
      JC: props => ({ type: 'popover-content', props, children: props.children }),
      React: {
        Fragment: Symbol('Fragment'),
        createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat() }),
        useState: init => {
          const sk = `${curKey}:s:${hookI++}`;
          if (!states.has(sk)) states.set(sk, typeof init === 'function' ? init() : init);
          return [states.get(sk), next => states.set(sk, typeof next === 'function' ? next(states.get(sk)) : next)];
        },
        useRef: init => {
          const rk = `${curKey}:r:${hookI++}`;
          if (!states.has(rk)) states.set(rk, { current: init });
          return states.get(rk);
        },
        useMemo: fn => fn(),
        useSyncExternalStore: (_, snap) => snap(),
        useEffect: fn => { effectQueue.push(fn); }
      },
      ReactDOM: {
        createRoot: mountEl => ({
          render: tree => { renderedByMount.set(mountEl, renderTree(mountEl.dataset.agyPowertoolsRoot || 'r', tree)); },
          unmount: () => { renderedByMount.delete(mountEl); }
        })
      },
      __agyNativeAdapter: {
        wrap: el => el,
        fiber: () => null,
        composerCascadeId: () => 'conv-ui-1',
        installPage: () => true,
        router: () => ({ navigate: async () => {} }),
        overview: () => null
      },
      __agyInitialSettings: settingsObj,
      __agyPowertoolsHost: raw => {
        const req = JSON.parse(raw);
        rpcCalls.push(req);
        queueMicrotask(() => {
          let reply = { ok: true };
          if (req.method === 'settings.get') reply = settingsObj;
          else if (req.method === 'state') reply = { conversationId: 'conv-ui-1', workspace: { path: wsDir }, turns: [], requests: [] };
          else if (req.method === 'companionSlots.list') reply = { ok: true, providers: slotProviders, skipped: [] };
          else if (req.method === 'companionSlots.render' && req.slot === 'composer') {
            reply = {
              enabled: true,
              ok: true,
              providers: [{
                modId: 'antigravity-git-worktree',
                providerId: 'git-worktree',
                hidden: false,
                items: [{
                  id: 'git-summary',
                  icon: 'branch',
                  label: 'repo-a',
                  sublabel: 'main',
                  tags: [{ text: '未提交 1', tone: 'warn' }],
                  popover: {
                    title: '仓库与分支',
                    headerActions: [{ id: 'open-panel', label: '打开面板', icon: 'panel' }],
                    rows: [{ id: wsDir, title: 'repo-a', icon: 'folder', titleActionId: 'open-panel', badges: [], actions: [] }]
                  }
                }]
              }]
            };
          } else if (req.method === 'companionSlots.action') {
            reply = {
              enabled: true,
              ok: true,
              refresh: false,
              openSidecar: { modId: 'antigravity-git-worktree', displayName: 'Git Graph', title: 'Git Graph', sidecarId: 'panel' }
            };
          } else if (req.method === 'git.context') {
            reply = gitData;
          }
          ctx.__agyPowertoolsReceive?.(req.id, reply);
        });
      }
    });
    ctx.window = ctx;
    vm.runInContext(uiSrc, ctx);
    for (let i = 0; i < 6; i++) {
      await new Promise(r => setImmediate(r));
      while (effectQueue.length) effectQueue.shift()();
    }
    const rerenderAll = () => {
      const trees = [...renderedByMount.values()];
      return trees;
    };
    return {
      ctx,
      rpcCalls,
      getSidecarTabClicks: () => sidecarTabClicks,
      rerenderAll,
      dispose: () => ctx.__agyPowertools?.dispose?.()
    };
  };

  // 4a. ComposerCompanionSlots mounts with composerGitBar:false and contextRing:false, and open-panel clicks aux tab
  const slotOnly = await runUiScenario({
    settingsObj: { enabled: true, language: 'zh-CN', contextRing: false, composerGitBar: false, trustedCompanionSlots: ['antigravity-git-worktree'], disabledCompanionSlots: [] },
    slotProviders: [{ modId: 'antigravity-git-worktree', id: 'git-worktree', modName: 'Git Graph', trusted: true, sidecar: { title: 'Git Graph', id: 'panel', handles: ['git'] } }],
    gitData: { enabled: false, git: null }
  });
  try {
    const trees = slotOnly.rerenderAll();
    const slotItem = trees.map(tr => findTid(tr, 'agy-composer-slot-item-antigravity-git-worktree-git-summary')).find(Boolean);
    assert.ok(slotItem, 'ComposerCompanionSlots must mount when composerGitBar and contextRing are false');
    const popBtns = trees.flatMap(tr => findAll(tr, n => n?.props?.className === 'agy-composer-slot-pop-name'));
    assert.ok(popBtns.length >= 1, 'Expected slot popover row button');
    popBtns[0].props.onClick();
    await new Promise(r => setImmediate(r));
    await new Promise(r => setImmediate(r));
    assert.equal(slotOnly.getSidecarTabClicks(), 1, 'openSidecar action must click sidebar plugin tab');
    assert.equal(slotOnly.rpcCalls.some(c => c.method === 'git.openFolder'), false);
  } finally {
    slotOnly.dispose();
  }

  // 4b. ComposerGitPill WITH git companion plugin opens sidebar tab and sends 0 git.openFolder RPCs
  const dirtyGitObj = {
    available: true,
    missing: false,
    isWorktree: false,
    repoName: 'ws',
    folderName: 'ws',
    branch: 'main',
    detached: false,
    headSha: '',
    operation: '',
    path: wsDir,
    gitRootPath: wsDir,
    statusAvailable: true,
    uncommitted: 1,
    staged: 0,
    unstaged: 1,
    untracked: 0,
    conflicted: 0,
    upstream: 'origin/main',
    hasUpstream: true,
    ahead: 0,
    behind: 0
  };
  const gitWithPlugin = await runUiScenario({
    settingsObj: { enabled: true, language: 'zh-CN', composerGitBar: true, trustedCompanionSlots: [], disabledCompanionSlots: [] },
    slotProviders: [{ modId: 'antigravity-git-worktree', id: 'git-worktree', modName: 'Git Graph', trusted: false, sidecar: { title: 'Git Graph', id: 'panel', handles: ['git'] } }],
    gitData: {
      enabled: true,
      gitSig: 'sig-1',
      workspace: {
        path: wsDir,
        folders: [{ name: 'ws', path: wsDir, git: dirtyGitObj }],
        git: dirtyGitObj
      },
      git: dirtyGitObj
    }
  });
  try {
    const trees = gitWithPlugin.rerenderAll();
    const folderBtn = trees.map(tr => findTid(tr, 'agy-composer-git-folder')).find(Boolean);
    assert.ok(folderBtn, 'Expected agy-composer-git-folder button');
    folderBtn.props.onClick();
    await new Promise(r => setImmediate(r));
    assert.equal(gitWithPlugin.getSidecarTabClicks(), 1, 'Single-folder click must focus sidebar plugin tab');
    assert.equal(gitWithPlugin.rpcCalls.some(c => c.method === 'git.openFolder'), false, 'Must send 0 git.openFolder RPCs when git companion exists');
  } finally {
    gitWithPlugin.dispose();
  }

  // 4b-multi. Multi-folder ComposerGitPill WITH git companion plugin opens sidebar tab from popover rows
  const wsDir2 = join(wsDir, 'sub-repo');
  const secondGitObj = { ...dirtyGitObj, repoName: 'sub-repo', folderName: 'sub-repo', path: wsDir2, gitRootPath: wsDir2 };
  const gitMultiWithPlugin = await runUiScenario({
    settingsObj: { enabled: true, language: 'zh-CN', composerGitBar: true, trustedCompanionSlots: [], disabledCompanionSlots: [] },
    slotProviders: [{ modId: 'antigravity-git-worktree', id: 'git-worktree', modName: 'Git Graph', trusted: false, sidecar: { title: 'Git Graph', id: 'panel', handles: ['git'] } }],
    gitData: {
      enabled: true,
      gitSig: 'sig-multi',
      workspace: {
        path: wsDir,
        folders: [
          { name: 'ws', path: wsDir, git: dirtyGitObj },
          { name: 'sub-repo', path: wsDir2, git: secondGitObj }
        ],
        git: dirtyGitObj
      },
      git: dirtyGitObj
    }
  });
  try {
    const trees = gitMultiWithPlugin.rerenderAll();
    const rows = trees.flatMap(tr => findAll(tr, n => n?.props?.className === 'agy-git-branch-row'));
    assert.ok(rows.length >= 2, 'Expected multi-folder popover rows');
    rows[1].props.onClick();
    await new Promise(r => setImmediate(r));
    assert.equal(gitMultiWithPlugin.getSidecarTabClicks(), 1, 'Multi-folder row click must focus sidebar plugin tab');
    assert.equal(gitMultiWithPlugin.rpcCalls.some(c => c.method === 'git.openFolder'), false, 'Must send 0 git.openFolder RPCs for multi-folder row when git companion exists');
  } finally {
    gitMultiWithPlugin.dispose();
  }

  // 4b-trusted. Multi-folder ComposerGitPill WITH trusted git companion sends open-panel rowId AND opens sidebar tab
  const gitMultiTrusted = await runUiScenario({
    settingsObj: { enabled: true, language: 'zh-CN', composerGitBar: true, trustedCompanionSlots: ['antigravity-git-worktree'], disabledCompanionSlots: [] },
    slotProviders: [{ modId: 'antigravity-git-worktree', id: 'git-worktree', modName: 'Git Graph', trusted: true, slots: ['overview'], sidecar: { title: 'Git Graph', id: 'panel', handles: ['git'] } }],
    gitData: {
      enabled: true,
      gitSig: 'sig-multi-trusted',
      workspace: {
        path: wsDir,
        folders: [
          { name: 'ws', path: wsDir, git: dirtyGitObj },
          { name: 'sub-repo', path: wsDir2, git: secondGitObj }
        ],
        git: dirtyGitObj
      },
      git: dirtyGitObj
    }
  });
  try {
    const trees = gitMultiTrusted.rerenderAll();
    const rows = trees.flatMap(tr => findAll(tr, n => n?.props?.className === 'agy-git-branch-row'));
    assert.ok(rows.length >= 2, 'Expected multi-folder popover rows for trusted companion');
    rows[1].props.onClick();
    await new Promise(r => setImmediate(r));
    await new Promise(r => setImmediate(r));
    assert.equal(gitMultiTrusted.getSidecarTabClicks(), 1, 'Trusted multi-folder row click must focus sidebar plugin tab');
    const openPanelCall = gitMultiTrusted.rpcCalls.find(c => c.method === 'companionSlots.action' && c.actionId === 'open-panel');
    assert.ok(openPanelCall, 'Trusted git companion must receive companionSlots.action open-panel');
    assert.equal(openPanelCall.rowId, wsDir2, 'open-panel rowId must match clicked folder path');
    assert.equal(openPanelCall.slot, 'overview');
    assert.equal(openPanelCall.modId, 'antigravity-git-worktree');
    assert.equal(openPanelCall.providerId, 'git-worktree');
    assert.equal(gitMultiTrusted.rpcCalls.some(c => c.method === 'git.openFolder'), false, 'Must send 0 git.openFolder RPCs when trusted git companion exists');
  } finally {
    gitMultiTrusted.dispose();
  }

  // 4c. ComposerGitPill WITHOUT git companion plugin keeps git.openFolder fallback
  const cleanGitObj = { ...dirtyGitObj, uncommitted: 0, unstaged: 0 };
  const gitNoPlugin = await runUiScenario({
    settingsObj: { enabled: true, language: 'zh-CN', composerGitBar: true, trustedCompanionSlots: [], disabledCompanionSlots: [] },
    slotProviders: [],
    gitData: {
      enabled: true,
      gitSig: 'sig-2',
      workspace: {
        path: wsDir,
        folders: [{ name: 'ws', path: wsDir, git: cleanGitObj }],
        git: cleanGitObj
      },
      git: cleanGitObj
    }
  });
  try {
    const trees = gitNoPlugin.rerenderAll();
    const folderBtn = trees.map(tr => findTid(tr, 'agy-composer-git-folder')).find(Boolean);
    assert.ok(folderBtn);
    folderBtn.props.onClick();
    await new Promise(r => setImmediate(r));
    assert.equal(gitNoPlugin.rpcCalls.some(c => c.method === 'git.openFolder'), true, 'Vanilla mode without git companion must keep git.openFolder');
  } finally {
    gitNoPlugin.dispose();
  }
});

test('inline composer slot overrides, zero insertBefore flicker, and hardened openCompanionSidecarPane matching', async t => {
  // 1. sanitizeComposerSlotResponse preserves & sanitizes inline overrides and allows tags-only items
  const sanitized = sanitizeComposerSlotResponse({
    ok: true,
    items: [
      {
        id: 'git-summary',
        icon: 'branch',
        label: 'PrismKit',
        sublabel: 'main',
        inline: { icon: '', label: '2仓 · ok', sublabel: '' },
        tags: [{ text: '已同步', tone: 'ok' }]
      },
      {
        id: 'tag-only',
        tags: [{ text: 'clean', tone: 'ok' }]
      }
    ]
  });
  assert.equal(sanitized.hidden, false);
  assert.equal(sanitized.items.length, 2);
  assert.deepEqual(sanitized.items[0].inline, { icon: '', label: '2仓 - ok', sublabel: '' });
  assert.equal(sanitized.items[1].id, 'tag-only');

  const tmp = makeTempDir('agy-slots-inline-');
  t.after(tmp.clean);
  const wsDir = join(tmp.dir, 'PrismKit');
  mkdirSync(wsDir, { recursive: true });
  const uiSrc = readFileSync(resolve('lib/native-ui.js'), 'utf8');

  const findAll = (node, pred, out = []) => {
    if (!node) return out;
    if (Array.isArray(node)) { for (const c of node) findAll(c, pred, out); return out; }
    if (typeof node === 'object') {
      if (pred(node)) out.push(node);
      for (const c of node.children || []) findAll(c, pred, out);
    }
    return out;
  };
  const findTid = (node, tid) => findAll(node, n => n?.props?.['data-testid'] === tid)[0] || null;
  const collectText = node => {
    if (node == null || node === false) return '';
    if (typeof node === 'string' || typeof node === 'number') return String(node);
    if (Array.isArray(node)) return node.map(collectText).join('');
    return collectText(node.children || []);
  };

  // 2. Single-row inline ComposerCompanionSlots inside ComposerGitPill + 0 insertBefore ping-pong
  const runInlineTest = async ({ mode }) => {
    let menuClicks = 0;
    let tabClicks = 0;
    let insertMoves = 0;
    let menuOpened = false;
    let menuItemNode = null;
    const svgNoise = Array.from({ length: 30 }, () => ({ tagName: 'PATH', children: [], getAttribute: () => null }));
    const svgEl = { tagName: 'SVG', children: svgNoise, getAttribute: () => null };
    const textSpan = { tagName: 'SPAN', textContent: 'extensionGit Graph', children: [], getAttribute: () => null };
    const ligatureTab = {
      tagName: 'BUTTON',
      textContent: '',
      children: [svgEl, textSpan],
      getAttribute: k => (k === 'role' ? 'tab' : null),
      hasAttribute: () => false,
      querySelector: () => null,
      querySelectorAll: () => [],
      click: () => { tabClicks += 1; }
    };
    const plusSvg = { tagName: 'SVG', className: 'lucide-plus', children: [], getAttribute: () => null };
    const newTabBtn = {
      tagName: 'BUTTON',
      textContent: '',
      children: [plusSvg],
      getAttribute: k => (k === 'aria-haspopup' ? 'menu' : (k === 'data-state' ? (menuOpened ? 'open' : 'closed') : null)),
      hasAttribute: () => false,
      querySelector: sel => (sel.includes('plus') ? plusSvg : null),
      querySelectorAll: () => [],
      dispatchEvent: ev => {
        if (ev?.type === 'pointerdown') {
          menuOpened = true;
          menuItemNode = {
            tagName: 'BUTTON',
            textContent: 'Git Graph',
            children: [],
            getAttribute: k => (k === 'role' ? 'menuitem' : null),
            hasAttribute: () => false,
            querySelector: () => null,
            querySelectorAll: () => [],
            click: () => { menuClicks += 1; }
          };
        }
      },
      click: () => { menuOpened = true; }
    };
    const tabStrip = {
      children: mode === 'svg-ligature' ? [ligatureTab] : [],
      querySelectorAll: () => []
    };
    const tabBar = {
      nextElementSibling: {},
      querySelector: sel => {
        if (sel.includes('overflow-x-auto')) return tabStrip;
        return null;
      },
      querySelectorAll: sel => (mode === 'radix-plus' && sel.includes('button') ? [newTabBtn] : [])
    };
    const nativeAux = {
      offsetWidth: 420,
      clientWidth: 420,
      getBoundingClientRect: () => ({ width: 420, left: 700, right: 1120 }),
      querySelector: sel => (sel.includes('border-b') ? tabBar : null),
      querySelectorAll: () => []
    };
    const auxSplit = {
      clientWidth: 1120,
      children: [{}, {}, nativeAux],
      getBoundingClientRect: () => ({ width: 1120, left: 0, right: 1120 }),
      querySelector: () => null,
      querySelectorAll: () => []
    };

    let trackMoves = false;
    const makeDomNode = (tag = 'div') => {
      const node = {
        tagName: tag.toUpperCase(),
        isConnected: true,
        childNodes: [],
        children: [],
        dataset: {},
        style: { setProperty: () => {}, removeProperty: () => {}, getPropertyValue: () => '' },
        parentElement: null,
        nextSibling: null,
        _queries: {},
        get firstChild() { return this.childNodes[0] || null; },
        insertBefore(child, ref) {
          if (trackMoves && node === pane) insertMoves += 1;
          const prevIdx = this.childNodes.indexOf(child);
          if (prevIdx >= 0) this.childNodes.splice(prevIdx, 1);
          child.parentElement = this;
          child.isConnected = true;
          const idx = ref ? this.childNodes.indexOf(ref) : -1;
          if (idx >= 0) this.childNodes.splice(idx, 0, child);
          else this.childNodes.push(child);
          this.children = this.childNodes;
          for (let i = 0; i < this.childNodes.length; i++) this.childNodes[i].nextSibling = this.childNodes[i + 1] || null;
          return child;
        },
        append(...nodes) { for (const n of nodes) if (n && typeof n === 'object') this.insertBefore(n, null); },
        appendChild(n) { return this.insertBefore(n, null); },
        remove() {
          this.isConnected = false;
          if (!this.parentElement) return;
          this.parentElement.childNodes = this.parentElement.childNodes.filter(c => c !== this);
          this.parentElement.children = this.parentElement.childNodes;
          for (let i = 0; i < this.parentElement.childNodes.length; i++) {
            this.parentElement.childNodes[i].nextSibling = this.parentElement.childNodes[i + 1] || null;
          }
        },
        setAttribute(k, v) { if (k.startsWith('data-')) this.dataset[k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = String(v); },
        getAttribute(k) { if (k === 'data-agy-powertools-root') return this.dataset.agyPowertoolsRoot || ''; return ''; },
        hasAttribute: () => false,
        removeAttribute: () => {},
        matches: sel => sel === '.surface-composer-card' && node === card,
        closest: sel => (sel === '.surface-composer-card' ? card : null),
        querySelector: sel => node._queries[sel]?.[0] || null,
        querySelectorAll: sel => node._queries[sel] || []
      };
      return node;
    };
    const pane = makeDomNode('div');
    const card = makeDomNode('div');
    const footer = makeDomNode('div');
    const anchor = makeDomNode('div');
    const modelTrigger = makeDomNode('button');
    modelTrigger.textContent = 'Model';
    card._queries['[data-testid="model-selector-trigger"]'] = [modelTrigger];
    footer.insertBefore(anchor, null);
    anchor.insertBefore(modelTrigger, null);
    card.insertBefore(footer, null);
    pane.insertBefore(card, null);

    const renderedByMount = new Map();
    const states = new Map();
    const effectQueue = [];
    let curKey = 'root';
    let hookI = 0;
    const renderTree = (key, el) => {
      if (!el || typeof el !== 'object') return el;
      if (Array.isArray(el)) return el.map((c, i) => renderTree(`${key}[${i}]`, c));
      if (typeof el.type === 'function') {
        const prevKey = curKey;
        const prevI = hookI;
        curKey = `${key}:${el.type.name || 'fn'}`;
        hookI = 0;
        let out;
        try { out = el.type({ ...(el.props || {}), children: el.children }); }
        finally { curKey = prevKey; hookI = prevI; }
        return renderTree(`${key}:out`, out);
      }
      return { ...el, children: (el.children || []).map((c, i) => renderTree(`${key}.${i}`, c)) };
    };
    class FakeEvent {
      constructor(type, init = {}) { this.type = type; Object.assign(this, init); }
    }
    const dirtyGitObj = {
      available: true, missing: false, isWorktree: false,
      repoName: 'PrismKit', folderName: 'PrismKit', branch: 'main',
      detached: false, headSha: '', operation: '', path: wsDir, gitRootPath: wsDir
    };
    const settingsObj = {
      enabled: true, language: 'zh-CN', contextRing: false, composerGitBar: true,
      trustedCompanionSlots: ['antigravity-git-worktree'], disabledCompanionSlots: []
    };
    const doc = {
      readyState: 'complete', visibilityState: 'visible',
      documentElement: { style: { setProperty: () => {}, removeProperty: () => {} }, setAttribute: () => {}, removeAttribute: () => {}, getAttribute: () => '', toggleAttribute: () => {}, hasAttribute: () => false },
      body: makeDomNode('body'), head: makeDomNode('head'),
      createElement: t => makeDomNode(t), createElementNS: (_, t) => makeDomNode(t),
      createTextNode: t => ({ textContent: t }), getElementById: () => null,
      addEventListener: () => {}, removeEventListener: () => {},
      querySelector: sel => (sel === '[data-testid="aux-pane-split"]' ? auxSplit : null),
      querySelectorAll: sel => {
        if (sel === '[data-testid="model-selector-trigger"]') return [modelTrigger];
        if (mode === 'radix-plus' && sel.includes('[role="menuitem"]') && menuOpened && menuItemNode) return [menuItemNode];
        return [];
      }
    };
    const ctx = vm.createContext({
      document: doc, window: null,
      PointerEvent: FakeEvent, MouseEvent: FakeEvent,
      location: { pathname: '/c/conv-inline-1', href: 'app://local/c/conv-inline-1', search: '' },
      navigator: { language: 'zh-CN' },
      localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
      MutationObserver: class { observe() {} disconnect() {} },
      ResizeObserver: class { observe() {} disconnect() {} },
      getComputedStyle: () => ({ display: 'flex', flexDirection: 'column', visibility: 'visible' }),
      AbortController, setTimeout, clearTimeout, setInterval: () => 0, clearInterval: () => {}, queueMicrotask,
      Date, JSON, Map, Set, WeakMap, Symbol, Promise, URL, Math, Number, String, Boolean, Array, Object, RegExp, Error, console,
      HC: props => ({ type: 'popover', props, children: props.children }),
      IC: props => ({ type: 'popover-trigger', props, children: props.children }),
      JC: props => ({ type: 'popover-content', props, children: props.children }),
      React: {
        Fragment: Symbol('Fragment'),
        createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat() }),
        useState: init => {
          const sk = `${curKey}:s:${hookI++}`;
          if (!states.has(sk)) states.set(sk, typeof init === 'function' ? init() : init);
          return [states.get(sk), next => states.set(sk, typeof next === 'function' ? next(states.get(sk)) : next)];
        },
        useRef: init => {
          const rk = `${curKey}:r:${hookI++}`;
          if (!states.has(rk)) states.set(rk, { current: init });
          return states.get(rk);
        },
        useMemo: fn => fn(),
        useSyncExternalStore: (_, snap) => snap(),
        useEffect: fn => { effectQueue.push(fn); }
      },
      ReactDOM: {
        createRoot: mountEl => ({
          render: tree => { renderedByMount.set(mountEl, renderTree(mountEl.dataset.agyPowertoolsRoot || 'r', tree)); },
          unmount: () => { renderedByMount.delete(mountEl); }
        })
      },
      __agyNativeAdapter: {
        wrap: el => el, fiber: () => null, composerCascadeId: () => 'conv-inline-1',
        installPage: () => true, router: () => ({ navigate: async () => {} }), overview: () => null
      },
      __agyInitialSettings: settingsObj,
      __agyPowertoolsHost: raw => {
        const req = JSON.parse(raw);
        queueMicrotask(() => {
          let reply = { ok: true };
          if (req.method === 'settings.get') reply = settingsObj;
          else if (req.method === 'state') reply = { conversationId: 'conv-inline-1', workspace: { path: wsDir }, turns: [], requests: [] };
          else if (req.method === 'companionSlots.list') reply = {
            ok: true,
            providers: [{ modId: 'antigravity-git-worktree', id: 'git-worktree', modName: 'Git Graph', trusted: true, sidecar: { title: 'Git Graph', id: 'panel', handles: ['git'] } }],
            skipped: []
          };
          else if (req.method === 'companionSlots.render' && req.slot === 'composer') reply = {
            enabled: true, ok: true,
            providers: [{
              modId: 'antigravity-git-worktree', providerId: 'git-worktree', hidden: false,
              items: [{
                id: 'git-summary', icon: 'branch', label: 'PrismKit', sublabel: 'main',
                inline: { icon: '', label: '', sublabel: '' },
                tags: [{ text: '已同步', tone: 'ok' }],
                popover: { title: '仓库与分支', headerActions: [{ id: 'open-panel', label: '打开面板', icon: 'panel' }], rows: [] }
              }]
            }]
          };
          else if (req.method === 'git.context') reply = {
            enabled: true, gitSig: 'sig-inline',
            workspace: { path: wsDir, folders: [{ name: 'PrismKit', path: wsDir, git: dirtyGitObj }], git: dirtyGitObj },
            git: dirtyGitObj
          };
          ctx.__agyPowertoolsReceive?.(req.id, reply);
        });
      }
    });
    ctx.window = ctx;
    vm.runInContext(uiSrc, ctx);
    for (let i = 0; i < 6; i++) {
      await new Promise(r => setImmediate(r));
      while (effectQueue.length) effectQueue.shift()();
    }
    const mountedKinds = [...renderedByMount.keys()].map(m => m.dataset.agyPowertoolsRoot);
    const composerBarKinds = mountedKinds.filter(k => k.startsWith('composer-'));
    const gitTree = [...renderedByMount.entries()].find(([m]) => m.dataset.agyPowertoolsRoot === 'composer-git')?.[1];
    assert.deepEqual(composerBarKinds, ['composer-git'], 'Must mount only 1 unified composer-git root (no standalone slot bar)');
    assert.ok(gitTree);
    assert.match(gitTree.props.className, /\bhas-inline-slots\b/, 'ComposerGitPill must enable single-line has-inline-slots layout');
    const inlineSlotPill = findTid(gitTree, 'agy-composer-companion-slots');
    assert.ok(inlineSlotPill, 'ComposerCompanionSlots must render inline inside ComposerGitPill');
    assert.match(inlineSlotPill.props.className, /\bis-inline\b/);
    assert.equal(collectText(findTid(inlineSlotPill, 'agy-composer-slot-item-antigravity-git-worktree-git-summary')), '已同步', 'Inline override must suppress duplicate repo/branch text');

    // Repeated mount() cycles via syncSettings must cause zero insertBefore moves on pane
    trackMoves = true;
    for (let i = 0; i < 4; i++) {
      await ctx.__agyPowertools.syncSettings({ compactMode: i % 2 === 0 });
      await new Promise(r => setImmediate(r));
    }
    assert.equal(insertMoves, 0, 'Repeated mount cycles must perform 0 insertBefore moves');

    // Trigger openCompanionSidecarPane via ComposerGitPill folder click
    const folderBtn = findTid(gitTree, 'agy-composer-git-folder');
    folderBtn.props.onClick();
    await new Promise(r => setTimeout(r, 120));
    if (mode === 'svg-ligature') {
      assert.equal(tabClicks, 1, 'SVG-heavy tab with ligature prefix must match and be clicked');
    } else {
      assert.equal(menuClicks, 1, 'Radix Lucide-plus menu trigger must receive pointerdown and click menuitem');
    }
    ctx.__agyPowertools.dispose();
  };

  await runInlineTest({ mode: 'svg-ligature' });
  await runInlineTest({ mode: 'radix-plus' });
});

test('sanitizeOverviewSlotResponse preserves valid row iconTone and OverviewSlotCard renders compact single-line rows', async () => {
  const sanitized = sanitizeOverviewSlotResponse({
    title: 'Repos',
    rows: [
      { id: 'r-ok', title: 'ok', icon: 'folder', iconTone: 'ok', badges: [], actions: [] },
      { id: 'r-warn', title: 'warn', icon: 'folder', iconTone: 'warn', badges: [], actions: [] },
      { id: 'r-info', title: 'info', icon: 'folder', iconTone: 'info', badges: [], actions: [] },
      { id: 'r-err', title: 'err', icon: 'folder', iconTone: 'error', badges: [], actions: [] },
      { id: 'r-neutral', title: 'neutral', icon: 'folder', iconTone: 'neutral', badges: [], actions: [] },
      { id: 'r-bad', title: 'bad', icon: 'folder', iconTone: 'rainbow', badges: [], actions: [] }
    ]
  });
  assert.equal(sanitized.rows[0].iconTone, 'ok');
  assert.equal(sanitized.rows[1].iconTone, 'warn');
  assert.equal(sanitized.rows[2].iconTone, 'info');
  assert.equal(sanitized.rows[3].iconTone, 'error');
  assert.equal(Object.hasOwn(sanitized.rows[4], 'iconTone'), false);
  assert.equal(Object.hasOwn(sanitized.rows[5], 'iconTone'), false);

  const actionCalls = [];
  const ui = createPanelsHarness(
    {
      enabled: true,
      language: 'zh-CN',
      trustedCompanionSlots: ['antigravity-git-worktree'],
      disabledCompanionSlots: []
    },
    {
      companionSlotsForConversation: () => ({
        providers: [{
          modId: 'antigravity-git-worktree',
          providerId: 'git-worktree',
          displayName: { 'zh-CN': 'Git 仓库', en: 'Git Repos' },
          hidden: false,
          title: '仓库与分支',
          badge: '未提交 2',
          badgeTone: 'warning',
          defaultOpen: true,
          headerActions: [],
          rows: [{
            id: '/repo/demo',
            title: 'demo',
            icon: 'folder',
            iconTone: 'warn',
            titleActionId: 'open-panel',
            tooltip: '未提交 2',
            badges: [],
            picker: { id: 'branch', actionId: 'switch-branch', label: 'main', disabled: false },
            actions: [{ id: 'commit', label: '', icon: 'commit', tone: 'active', tooltip: '一键提交' }]
          }],
          emptyText: '',
          notice: ''
        }]
      }),
      runCompanionSlotAction: async payload => {
        actionCalls.push(payload);
        return { ok: true, message: 'ok', refresh: false };
      },
      listCompanionMods: async () => ({ ok: true, mods: [] })
    }
  );

  const tree = ui.renderOverviewSlots();
  assert.ok(tree);
  const findByClass = (node, cls) => {
    if (!node || typeof node !== 'object') return null;
    if (String(node.props?.className || '').split(/\s+/).includes(cls)) return node;
    const kids = Array.isArray(node.children) ? node.children : (node.props?.children ? [].concat(node.props.children) : []);
    for (const k of kids) {
      const hit = findByClass(k, cls);
      if (hit) return hit;
    }
    return null;
  };

  const rowNode = ui.find(tree, 'agy-slot-ov-row-antigravity-git-worktree-0');
  assert.match(rowNode.props.className, /\bis-compact\b/);
  const icoNode = findByClass(rowNode, 'pt-ov-slot-ico');
  assert.equal(icoNode?.props['data-tone'], 'warn');
  const rightNode = findByClass(rowNode, 'pt-ov-slot-right');
  assert.ok(rightNode, 'Picker and inline icon actions must sit in .pt-ov-slot-right');
  assert.equal(findByClass(rowNode, 'pt-ov-slot-meta'), null, 'Compact row must omit .pt-ov-slot-meta');
  const actBtn = ui.find(rightNode, 'agy-slot-ov-act-antigravity-git-worktree-0-commit');
  assert.ok(actBtn);
  assert.match(actBtn.props.className, /\bis-icon\b/);

  let stopped = false;
  actBtn.props.onClick({ stopPropagation: () => { stopped = true; } });
  await new Promise(r => setImmediate(r));
  assert.equal(stopped, true, 'Inline icon action click must stop propagation so row titleActionId does not fire');
  assert.equal(actionCalls.length, 1);
  assert.equal(actionCalls[0].actionId, 'commit');
  ui.dispose();
});

test('openCompanionSidecarPane opens sidecar in one step via Overview Plugins hover, async Radix + without double-toggle, and More actions Plugins submenu', async () => {
  const uiSrc = readFileSync(new URL('../lib/native-ui.js', import.meta.url), 'utf8');

  const runScenario = async scenario => {
    let toggleAuxClicks = 0;
    let sidecarClicks = 0;
    let newTabDirectClicks = 0;
    let hoverEvents = 0;
    let pointerDownEvents = 0;
    let overviewPluginsMenuOpen = false;
    let moreMenuOpen = false;
    let morePluginsSubOpen = false;
    let radixMenuOpen = false;
    let radixMenuState = 'closed';

    class FakeEvent {
      constructor(type, init = {}) { this.type = type; Object.assign(this, init); }
    }

    const makeEl = (tag = 'div', props = {}) => {
      const attrs = props.attrs || {};
      const el = {
        tagName: tag.toUpperCase(),
        textContent: props.textContent || '',
        children: props.children || [],
        childNodes: props.children || [],
        dataset: props.dataset || {},
        style: { setProperty: () => {}, removeProperty: () => {}, getPropertyValue: () => '' },
        parentElement: null,
        isConnected: true,
        getAttribute: props.getAttribute || (k => (Object.hasOwn(attrs, k) ? attrs[k] : null)),
        hasAttribute: k => Object.hasOwn(attrs, k) && attrs[k] !== false && attrs[k] !== null,
        setAttribute: (k, v) => { attrs[k] = String(v); },
        removeAttribute: k => { delete attrs[k]; },
        toggleAttribute: (k, force) => { const on = force !== undefined ? Boolean(force) : !Object.hasOwn(attrs, k); if (on) attrs[k] = ''; else delete attrs[k]; return on; },
        addEventListener: () => {},
        removeEventListener: () => {},
        classList: { add: () => {}, remove: () => {}, toggle: () => false, contains: () => false },
        matches: props.matches || (() => false),
        closest: props.closest || (() => null),
        querySelector: props.querySelector || (() => null),
        querySelectorAll: props.querySelectorAll || (() => []),
        append: () => {},
        appendChild: () => {},
        insertBefore: c => c,
        remove: () => {},
        dispatchEvent: props.dispatchEvent || (() => true),
        click: props.click || (() => {})
      };
      return el;
    };

    const gitGraphItem = makeEl('div', {
      attrs: { role: 'menuitem', 'data-radix-collection-item': '' },
      textContent: 'Git Graph',
      click: () => { sidecarClicks += 1; }
    });

    const toggleAuxBtn = makeEl('button', {
      attrs: { 'data-testid': 'toggle-aux-sidebar' },
      click: () => { toggleAuxClicks += 1; }
    });

    const pluginsRow = makeEl('div', {
      attrs: { 'data-testid': 'overview-panel-row-plugins', role: 'button' },
      textContent: 'extension插件',
      dispatchEvent: ev => {
        if (ev?.type === 'pointerenter' || ev?.type === 'mouseover' || ev?.type === 'mouseenter') {
          hoverEvents += 1;
          if (scenario === 'overview-plugins-hover') overviewPluginsMenuOpen = true;
        }
        return true;
      }
    });

    const overviewPanel = makeEl('div', {
      attrs: { 'data-testid': 'overview-panel' },
      querySelectorAll: sel => (scenario === 'overview-plugins-hover' && sel.includes('overview-panel-row-') ? [pluginsRow] : [])
    });

    const morePluginsItem = makeEl('div', {
      attrs: { role: 'menuitem', 'data-radix-collection-item': '' },
      textContent: '插件',
      dispatchEvent: ev => {
        if (ev?.type === 'pointerenter' || ev?.type === 'mouseover' || ev?.type === 'mouseenter') {
          hoverEvents += 1;
          if (scenario === 'more-actions-plugins') morePluginsSubOpen = true;
        }
        return true;
      }
    });

    const moreBtn = makeEl('button', {
      attrs: { 'data-testid': 'titlebar-more-actions', 'aria-haspopup': 'menu', 'data-state': 'closed' },
      dispatchEvent: ev => {
        if (ev?.type === 'pointerdown') {
          pointerDownEvents += 1;
          if (scenario === 'more-actions-plugins') {
            moreBtn.setAttribute('data-state', 'open');
            moreMenuOpen = true;
          }
        }
        return true;
      }
    });

    const pathH = makeEl('path', { attrs: { d: 'M5 12h14' } });
    const pathV = makeEl('path', { attrs: { d: 'M12 5v14' } });
    const plusSvg = makeEl('svg', {
      children: [pathH, pathV],
      querySelectorAll: sel => (sel === 'path' ? [pathH, pathV] : [])
    });
    const newTabBtn = makeEl('button', {
      attrs: { 'aria-haspopup': 'menu', 'data-state': 'closed' },
      children: [plusSvg],
      getAttribute: k => (k === 'aria-haspopup' ? 'menu' : (k === 'data-state' ? radixMenuState : null)),
      querySelector: sel => (sel === 'svg' ? plusSvg : null),
      dispatchEvent: ev => {
        if (ev?.type === 'pointerdown') {
          pointerDownEvents += 1;
          setTimeout(() => {
            radixMenuState = 'open';
            newTabBtn.setAttribute('data-state', 'open');
            radixMenuOpen = true;
          }, 25);
        }
        return true;
      },
      click: () => { newTabDirectClicks += 1; }
    });

    const tabStrip = makeEl('div', { children: [] });
    const tabBar = makeEl('div', {
      querySelector: sel => (sel.includes('overflow-x-auto') ? tabStrip : null),
      querySelectorAll: sel => (scenario === 'radix-async-plus' && sel.includes('button') ? [newTabBtn] : [])
    });
    const isAuxOpen = scenario === 'radix-async-plus';
    const nativeAux = makeEl('div', {
      querySelector: sel => (sel.includes('border-b') ? tabBar : null)
    });
    nativeAux.offsetWidth = isAuxOpen ? 420 : 0;
    nativeAux.clientWidth = isAuxOpen ? 420 : 0;
    nativeAux.getBoundingClientRect = () => ({ width: isAuxOpen ? 420 : 0, left: isAuxOpen ? 700 : 1120, right: 1120 });

    const auxSplit = makeEl('div', { children: [{}, {}, nativeAux] });
    auxSplit.clientWidth = 1120;
    auxSplit.getBoundingClientRect = () => ({ width: 1120, left: 0, right: 1120 });

    const docBody = makeEl('body', {
      querySelectorAll: sel => {
        if (scenario === 'more-actions-plugins' && moreMenuOpen && !morePluginsSubOpen && sel.includes('[role="menuitem"]')) {
          return [morePluginsItem];
        }
        return [];
      }
    });

    const doc = {
      readyState: 'complete',
      visibilityState: 'visible',
      documentElement: makeEl('html'),
      body: docBody,
      head: makeEl('head'),
      createElement: t => makeEl(t),
      createElementNS: (_, t) => makeEl(t),
      createTextNode: t => ({ textContent: t }),
      getElementById: () => null,
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => true,
      querySelector: sel => {
        if (sel === '[data-testid="aux-pane-split"]') return auxSplit;
        if (sel === '[data-testid="toggle-aux-sidebar"]') return toggleAuxBtn;
        if (sel === '[data-testid="overview-panel"]') return scenario === 'overview-plugins-hover' ? overviewPanel : null;
        if (sel === '[data-testid="titlebar-more-actions"]') return scenario === 'more-actions-plugins' ? moreBtn : null;
        return null;
      },
      querySelectorAll: sel => {
        if (scenario === 'overview-plugins-hover' && overviewPluginsMenuOpen && sel.includes('[role="menuitem"]')) {
          return [gitGraphItem];
        }
        if (scenario === 'more-actions-plugins' && morePluginsSubOpen && sel.includes('[role="menuitem"]')) {
          return [gitGraphItem];
        }
        if (scenario === 'more-actions-plugins' && moreMenuOpen && !morePluginsSubOpen && sel.includes('[role="menuitem"]')) {
          return [morePluginsItem];
        }
        if (scenario === 'radix-async-plus' && radixMenuOpen && sel.includes('[data-radix-collection-item]')) {
          return [gitGraphItem];
        }
        return [];
      }
    };

    let capturedEnv = null;
    const settingsObj = {
      enabled: true,
      language: 'zh-CN',
      contextRing: false,
      composerGitBar: false,
      trustedCompanionSlots: ['antigravity-git-worktree'],
      disabledCompanionSlots: []
    };

    const ctx = vm.createContext({
      document: doc,
      window: null,
      PointerEvent: FakeEvent,
      MouseEvent: FakeEvent,
      KeyboardEvent: FakeEvent,
      location: { pathname: '/c/conv-onestep-1', href: 'app://local/c/conv-onestep-1', search: '' },
      navigator: { language: 'zh-CN' },
      localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
      MutationObserver: class { observe() {} disconnect() {} },
      ResizeObserver: class { observe() {} disconnect() {} },
      getComputedStyle: () => ({ display: 'flex', flexDirection: 'column', visibility: 'visible' }),
      AbortController, setTimeout, clearTimeout, setInterval: () => 0, clearInterval: () => {}, queueMicrotask,
      Date, JSON, Map, Set, WeakMap, Symbol, Promise, URL, Math, Number, String, Boolean, Array, Object, RegExp, Error, console,
      HC: props => ({ type: 'popover', props, children: props.children }),
      IC: props => ({ type: 'popover-trigger', props, children: props.children }),
      JC: props => ({ type: 'popover-content', props, children: props.children }),
      React: {
        Fragment: Symbol('Fragment'),
        createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat() }),
        useState: init => [typeof init === 'function' ? init() : init, () => {}],
        useRef: init => ({ current: init }),
        useMemo: fn => fn(),
        useSyncExternalStore: (_, snap) => snap(),
        useEffect: () => {}
      },
      ReactDOM: { createRoot: () => ({ render: () => {}, unmount: () => {} }) },
      __agyNativeAdapter: {
        wrap: el => el,
        fiber: () => null,
        composerCascadeId: () => 'conv-onestep-1',
        installPage: () => true,
        router: () => ({ navigate: async () => {} }),
        overview: () => null
      },
      __agyInitialSettings: settingsObj,
      __agyPanels: env => {
        capturedEnv = env;
        return { Page: () => null, Sidebar: () => null, QuickPopover: () => null, dispose: () => {} };
      },
      __agyPowertoolsHost: raw => {
        const req = JSON.parse(raw);
        queueMicrotask(() => {
          let reply = { ok: true };
          if (req.method === 'settings.get') reply = settingsObj;
          else if (req.method === 'state') reply = { conversationId: 'conv-onestep-1', workspace: { path: '/tmp/ws' }, turns: [], requests: [] };
          else if (req.method === 'companionSlots.action') {
            reply = {
              enabled: true,
              ok: true,
              refresh: false,
              openSidecar: { modId: 'antigravity-git-worktree', displayName: 'Git Graph', title: 'Git Graph', sidecarId: 'panel' }
            };
          }
          ctx.__agyPowertoolsReceive?.(req.id, reply);
        });
      }
    });
    ctx.window = ctx;
    try {
      vm.runInContext(uiSrc, ctx);
      await new Promise(r => setImmediate(r));
      assert.ok(capturedEnv, 'Panels env must be captured');

      await capturedEnv.runCompanionSlotAction({
        slot: 'overview',
        modId: 'antigravity-git-worktree',
        providerId: 'git-worktree',
        conversationId: 'conv-onestep-1',
        actionId: 'open-panel',
        rowId: '/tmp/ws'
      });
    } finally {
      ctx.__agyPowertools?.dispose?.();
    }
    return { toggleAuxClicks, sidecarClicks, newTabDirectClicks, hoverEvents, pointerDownEvents };
  };

  // 1. Overview > 插件 hover submenu opens Git Graph directly without toggling sidebar blindly
  const ovRes = await runScenario('overview-plugins-hover');
  assert.equal(ovRes.sidecarClicks, 1, 'Overview > 插件 submenu must click Git Graph');
  assert.equal(ovRes.hoverEvents >= 1, true, 'Overview Plugins row must receive hover events');
  assert.equal(ovRes.toggleAuxClicks, 0, 'Must not blindly call toggle-aux-sidebar when Overview Plugins submenu opens Git Graph');

  // 2. Async Radix + menu (geometry-only SVG) opens via pointerdown with zero .click() double-toggle
  const radixRes = await runScenario('radix-async-plus');
  assert.equal(radixRes.sidecarClicks, 1, 'Async Radix + menu must click Git Graph collection item');
  assert.equal(radixRes.pointerDownEvents, 1, 'Async Radix + trigger must receive pointerdown');
  assert.equal(radixRes.newTabDirectClicks, 0, 'Must not double-toggle Radix + trigger with synchronous .click()');

  // 3. More actions (⋯) > 插件 submenu opens Git Graph
  const moreRes = await runScenario('more-actions-plugins');
  assert.equal(moreRes.sidecarClicks, 1, 'More actions > 插件 submenu must click Git Graph');
  assert.equal(moreRes.pointerDownEvents >= 1, true, 'More actions trigger must receive pointerdown');
  assert.equal(moreRes.hoverEvents >= 1, true, 'Plugins submenu item must receive hover events');
});

test('expanded runner icons and safe custom iconPaths are allowed while unsafe paths are stripped', () => {
  const newIcons = ['play', 'stop', 'external', 'package', 'bolt', 'server', 'terminal', 'download', 'eye', 'eye-off', 'settings', 'sliders', 'link'];
  const sanitized = sanitizeOverviewSlotResponse({
    title: 'Runner',
    rows: [
      ...newIcons.map(icon => ({
        id: `row-${icon}`,
        title: icon,
        icon,
        badges: [],
        actions: [{ id: `act-${icon}`, label: '', icon, tooltip: icon }]
      })),
      {
        id: 'row-custom-valid',
        title: 'Custom',
        iconPaths: ['M7 5v14l11-7z'],
        badges: [],
        actions: [{ id: 'custom-act', label: '', iconPaths: ['M6 6h12v12H6z'], tooltip: 'Stop' }]
      },
      {
        id: 'row-custom-unsafe',
        title: 'Unsafe',
        iconPaths: ['M0 0" onclick="alert(1)', '<script>alert(1)</script>'],
        badges: [],
        actions: [
          { id: 'unsafe-act', label: '', iconPaths: ['javascript:void(0)'] },
          { id: 'fallback-label-act', label: 'Run', iconPaths: ['<svg/>'] }
        ]
      }
    ]
  });

  for (let i = 0; i < newIcons.length; i++) {
    assert.equal(sanitized.rows[i].icon, newIcons[i]);
    assert.equal(sanitized.rows[i].actions[0].icon, newIcons[i]);
  }

  const validRow = sanitized.rows[newIcons.length];
  assert.deepEqual(validRow.iconPaths, ['M7 5v14l11-7z']);
  assert.deepEqual(validRow.actions[0].iconPaths, ['M6 6h12v12H6z']);

  const unsafeRow = sanitized.rows[newIcons.length + 1];
  assert.equal('iconPaths' in unsafeRow, false);
  assert.equal(unsafeRow.actions.length, 1);
  assert.equal(unsafeRow.actions[0].id, 'fallback-label-act');
  assert.equal('iconPaths' in unsafeRow.actions[0], false);

  const harness = createPanelsHarness(
    { trustedCompanionSlots: ['agy-runner'], disabledCompanionSlots: [] },
    {
      companionSlotsForConversation: () => ({
        providers: [{
          modId: 'agy-runner',
          providerId: 'runner',
          displayName: { 'zh-CN': 'Runner', en: 'Runner' },
          hidden: false,
          title: '运行与交付',
          badge: '1/1',
          badgeTone: 'ok',
          defaultOpen: true,
          headerActions: [],
          rows: [validRow],
          emptyText: '',
          notice: ''
        }]
      })
    }
  );
  const tree = harness.renderOverviewSlots();
  const rowNode = harness.find(tree, 'agy-slot-ov-row-agy-runner-0');
  assert.ok(rowNode, 'Custom iconPaths row must render');
  assert.equal(rowNode.props.className, 'pt-ov-slot-row is-compact', 'Custom iconPaths icon-only action must render single-line compact');
});


