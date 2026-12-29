import { spawn } from 'node:child_process';
import { dirname } from 'node:path';
import { buildCompanionAdapterEnv } from './companion-adapter-bridge.mjs';
import { manageWorkerTermination } from './worker-process.mjs';

export const COMPANION_SLOTS_PROTOCOL_VERSION = 1;
export const COMPANION_SLOTS_MAX_NDJSON_LINE = 512 * 1024;
export const COMPANION_SLOTS_RENDER_TIMEOUT_MS = 10_000;
export const COMPANION_SLOTS_PICKER_TIMEOUT_MS = 10_000;
export const COMPANION_SLOTS_ACTION_TIMEOUT_MS = 60_000;
export const COMPANION_SLOTS_IDLE_TIMEOUT_MS = 90_000;

export const SLOT_ALLOWED_ICONS = Object.freeze([
  'folder',
  'worktree',
  'branch',
  'git',
  'refresh',
  'pull',
  'push',
  'commit',
  'check',
  'alert',
  'sparkles',
  'panel',
  'play',
  'stop',
  'external',
  'package',
  'bolt',
  'server',
  'terminal',
  'download',
  'eye',
  'eye-off',
  'settings',
  'sliders',
  'link'
]);

export const SLOT_ALLOWED_TONES = Object.freeze([
  'neutral',
  'ok',
  'info',
  'warn',
  'error',
  'active',
  'warning',
  'critical'
]);

const ALLOWED_ICONS_SET = new Set(SLOT_ALLOWED_ICONS);
const ALLOWED_TONES_SET = new Set(SLOT_ALLOWED_TONES);
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/gu;
const FORBIDDEN_DOT_RE = /\s*[\u00b7\u2022\u2027\u30fb]\s*/g;
const MAX_HEADER_ACTIONS = 4;
const MAX_ROW_ACTIONS = 4;
const MAX_BADGES = 6;
const MAX_COMPOSER_TAGS = 4;
const MAX_COMPOSER_ITEMS = 4;
const MAX_ROWS = 32;
const MAX_PICKER_OPTIONS = 200;

const workerPool = new Map();
let reqIdSeq = 0;

export function sanitizeSlotText(raw, maxLen = 160) {
  if (typeof raw !== 'string') return '';
  const cleaned = raw
    .replace(CONTROL_CHARS_RE, ' ')
    .replace(FORBIDDEN_DOT_RE, ' - ')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen).trimEnd() : cleaned;
}

const SLOT_ICON_PATH_RE = /^[MmLlHhVvCcSsQqTtAaZz0-9.,\s+-]+$/;
const MAX_ICON_PATHS = 6;
const MAX_ICON_PATH_LEN = 240;

function sanitizeSlotIcon(raw) {
  const clean = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return ALLOWED_ICONS_SET.has(clean) ? clean : '';
}

function sanitizeSlotIconPaths(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const entry of raw) {
    if (out.length >= MAX_ICON_PATHS) break;
    if (typeof entry !== 'string') continue;
    const d = entry.trim();
    if (!d || d.length > MAX_ICON_PATH_LEN || !SLOT_ICON_PATH_RE.test(d)) continue;
    out.push(d);
  }
  return out;
}

function sanitizeSlotTone(raw, fallback = 'neutral') {
  const clean = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return ALLOWED_TONES_SET.has(clean) ? clean : fallback;
}

function sanitizeActionId(raw) {
  const clean = typeof raw === 'string' ? raw.trim() : '';
  if (!clean || clean.length > 64) return '';
  return /^[a-zA-Z0-9][a-zA-Z0-9_.:-]*$/.test(clean) ? clean : '';
}

function sanitizeAction(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const id = sanitizeActionId(raw.id);
  if (!id) return null;
  const label = sanitizeSlotText(raw.label, 48);
  const icon = sanitizeSlotIcon(raw.icon);
  const iconPaths = sanitizeSlotIconPaths(raw.iconPaths);
  if (!label && !icon && iconPaths.length === 0) return null;
  const tone = sanitizeSlotTone(raw.tone, 'neutral');
  const tooltip = sanitizeSlotText(raw.tooltip, 200);
  return {
    id,
    label,
    icon,
    ...(iconPaths.length ? { iconPaths } : {}),
    tone,
    ...(tooltip ? { tooltip } : {}),
    disabled: raw.disabled === true
  };
}

function sanitizeBadge(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const text = sanitizeSlotText(raw.text, 48);
  if (!text) return null;
  const tone = sanitizeSlotTone(raw.tone, 'neutral');
  const tooltip = sanitizeSlotText(raw.tooltip, 240);
  return {
    text,
    tone,
    ...(tooltip ? { tooltip } : {})
  };
}

function sanitizePicker(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const id = sanitizeActionId(raw.id);
  if (!id) return null;
  const label = sanitizeSlotText(raw.label, 80);
  if (!label) return null;
  const title = sanitizeSlotText(raw.title, 200);
  const actionId = sanitizeActionId(raw.actionId);
  return {
    id,
    label,
    ...(title ? { title } : {}),
    ...(actionId ? { actionId } : {}),
    disabled: raw.disabled === true
  };
}

function sanitizeRow(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const id = typeof raw.id === 'string' ? raw.id.trim().slice(0, 1024) : '';
  const title = sanitizeSlotText(raw.title, 120);
  if (!id || !title) return null;
  const icon = sanitizeSlotIcon(raw.icon);
  const iconPaths = sanitizeSlotIconPaths(raw.iconPaths);
  const iconTone = sanitizeSlotTone(raw.iconTone, 'neutral');
  const titleActionId = sanitizeActionId(raw.titleActionId);
  const tooltip = sanitizeSlotText(raw.tooltip, 320);
  const badges = (Array.isArray(raw.badges) ? raw.badges : [])
    .map(sanitizeBadge)
    .filter(Boolean)
    .slice(0, MAX_BADGES);
  const picker = sanitizePicker(raw.picker);
  const actions = (Array.isArray(raw.actions) ? raw.actions : [])
    .map(sanitizeAction)
    .filter(Boolean)
    .slice(0, MAX_ROW_ACTIONS);
  return {
    id,
    title,
    ...(icon ? { icon } : {}),
    ...(iconPaths.length ? { iconPaths } : {}),
    ...(iconTone !== 'neutral' ? { iconTone } : {}),
    ...(titleActionId ? { titleActionId } : {}),
    ...(tooltip ? { tooltip } : {}),
    badges,
    picker,
    actions
  };
}

export function sanitizeOverviewSlotResponse(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || raw.hidden === true) {
    return {
      hidden: true,
      title: '',
      badge: '',
      badgeTone: 'neutral',
      defaultOpen: true,
      headerActions: [],
      rows: [],
      emptyText: '',
      notice: ''
    };
  }
  const title = sanitizeSlotText(raw.title, 80);
  const badge = sanitizeSlotText(raw.badge, 48);
  const badgeTone = sanitizeSlotTone(raw.badgeTone, 'neutral');
  const defaultOpen = raw.defaultOpen !== false;
  const headerActions = (Array.isArray(raw.headerActions) ? raw.headerActions : [])
    .map(sanitizeAction)
    .filter(Boolean)
    .slice(0, MAX_HEADER_ACTIONS);
  const rows = (Array.isArray(raw.rows) ? raw.rows : [])
    .map(sanitizeRow)
    .filter(Boolean)
    .slice(0, MAX_ROWS);
  const emptyText = sanitizeSlotText(raw.emptyText, 160);
  const notice = sanitizeSlotText(raw.notice, 240);
  return {
    hidden: false,
    title,
    badge,
    badgeTone,
    defaultOpen,
    headerActions,
    rows,
    emptyText,
    notice
  };
}

export function sanitizeComposerSlotResponse(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || raw.hidden === true) {
    return { hidden: true, items: [] };
  }
  const rawItems = Array.isArray(raw.items) ? raw.items : [];
  const items = [];
  for (const rawItem of rawItems) {
    if (items.length >= MAX_COMPOSER_ITEMS) break;
    if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) continue;
    const id = sanitizeActionId(rawItem.id) || `item-${items.length}`;
    const icon = sanitizeSlotIcon(rawItem.icon);
    const iconPaths = sanitizeSlotIconPaths(rawItem.iconPaths);
    const label = sanitizeSlotText(rawItem.label, 80);
    const sublabel = sanitizeSlotText(rawItem.sublabel, 80);
    const tone = sanitizeSlotTone(rawItem.tone, 'neutral');
    const tooltip = sanitizeSlotText(rawItem.tooltip, 240);
    const tags = (Array.isArray(rawItem.tags) ? rawItem.tags : [])
      .map(t => {
        if (!t || typeof t !== 'object' || Array.isArray(t)) return null;
        const text = sanitizeSlotText(t.text, 32);
        if (!text) return null;
        return { text, tone: sanitizeSlotTone(t.tone, 'neutral') };
      })
      .filter(Boolean)
      .slice(0, MAX_COMPOSER_TAGS);
    if (!label && !sublabel && !icon && iconPaths.length === 0 && tags.length === 0) continue;
    let popover = null;
    if (rawItem.popover && typeof rawItem.popover === 'object' && !Array.isArray(rawItem.popover)) {
      const popTitle = sanitizeSlotText(rawItem.popover.title, 80);
      const popHeaderActions = (Array.isArray(rawItem.popover.headerActions) ? rawItem.popover.headerActions : [])
        .map(sanitizeAction)
        .filter(Boolean)
        .slice(0, MAX_HEADER_ACTIONS);
      const popRows = (Array.isArray(rawItem.popover.rows) ? rawItem.popover.rows : [])
        .map(sanitizeRow)
        .filter(Boolean)
        .slice(0, MAX_ROWS);
      if (popTitle || popHeaderActions.length || popRows.length) {
        popover = {
          title: popTitle,
          headerActions: popHeaderActions,
          rows: popRows
        };
      }
    }
    let inline = null;
    if (rawItem.inline && typeof rawItem.inline === 'object' && !Array.isArray(rawItem.inline)) {
      const nextInline = {};
      if (Object.hasOwn(rawItem.inline, 'icon')) {
        nextInline.icon = rawItem.inline.icon === '' ? '' : sanitizeSlotIcon(rawItem.inline.icon);
      }
      if (Object.hasOwn(rawItem.inline, 'iconPaths')) {
        const inlinePaths = sanitizeSlotIconPaths(rawItem.inline.iconPaths);
        if (inlinePaths.length) nextInline.iconPaths = inlinePaths;
      }
      if (Object.hasOwn(rawItem.inline, 'label')) {
        nextInline.label = sanitizeSlotText(rawItem.inline.label, 80);
      }
      if (Object.hasOwn(rawItem.inline, 'sublabel')) {
        nextInline.sublabel = sanitizeSlotText(rawItem.inline.sublabel, 80);
      }
      if (Object.keys(nextInline).length > 0) inline = nextInline;
    }
    items.push({
      id,
      ...(icon ? { icon } : {}),
      ...(iconPaths.length ? { iconPaths } : {}),
      label,
      ...(sublabel ? { sublabel } : {}),
      ...(inline ? { inline } : {}),
      tone,
      ...(tooltip ? { tooltip } : {}),
      tags,
      popover
    });
  }
  return {
    hidden: items.length === 0,
    items
  };
}

export function sanitizeSlotPickerResponse(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, options: [], error: 'Invalid picker response' };
  }
  if (raw.ok === false) {
    return {
      ok: false,
      options: [],
      error: sanitizeSlotText(raw.error, 240) || 'Failed to load options'
    };
  }
  const options = [];
  for (const item of (Array.isArray(raw.options) ? raw.options : [])) {
    if (options.length >= MAX_PICKER_OPTIONS) break;
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const id = typeof item.id === 'string' ? item.id.trim().slice(0, 512) : '';
    const label = sanitizeSlotText(item.label, 120);
    if (!id || !label) continue;
    const sublabel = sanitizeSlotText(item.sublabel, 200);
    const group = sanitizeSlotText(item.group, 48);
    options.push({
      id,
      label,
      ...(sublabel ? { sublabel } : {}),
      ...(group ? { group } : {}),
      current: item.current === true,
      disabled: item.disabled === true
    });
  }
  return { ok: true, options, error: '' };
}

export function sanitizeSlotActionResponse(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, message: '', error: 'Invalid action response', refresh: false, openPath: '', openSidecar: null };
  }
  const ok = raw.ok !== false;
  const message = sanitizeSlotText(raw.message, 240);
  const error = ok ? '' : (sanitizeSlotText(raw.error, 280) || 'Action failed');
  const openPath = typeof raw.openPath === 'string' ? raw.openPath.trim().slice(0, 1024) : '';
  let openSidecar = null;
  if (raw.openSidecar === true) {
    openSidecar = { title: '', sidecarId: '' };
  } else if (raw.openSidecar && typeof raw.openSidecar === 'object' && !Array.isArray(raw.openSidecar)) {
    const title = sanitizeSlotText(raw.openSidecar.title, 80);
    const sidecarId = typeof raw.openSidecar.sidecarId === 'string' ? raw.openSidecar.sidecarId.trim().slice(0, 120) : '';
    openSidecar = { title, sidecarId };
  }
  return {
    ok,
    message,
    error,
    refresh: raw.refresh !== false,
    openPath,
    openSidecar
  };
}

function defaultTimeoutForOp(op) {
  if (op === 'action') return COMPANION_SLOTS_ACTION_TIMEOUT_MS;
  if (op === 'picker') return COMPANION_SLOTS_PICKER_TIMEOUT_MS;
  return COMPANION_SLOTS_RENDER_TIMEOUT_MS;
}

function makeWorkerKey(provider) {
  return `${provider.modId || ''}\0${provider.id || ''}\0${provider.entryPath || ''}`;
}

function createWorkerEntry(key, provider, { env = process.env, spawnFn = spawn, idleMs = COMPANION_SLOTS_IDLE_TIMEOUT_MS } = {}) {
  const childEnv = buildCompanionAdapterEnv(env);
  const child = spawnFn(process.execPath, [provider.entryPath], {
    cwd: dirname(provider.entryPath),
    env: childEnv,
    shell: false,
    windowsHide: true,
    detached: process.platform !== 'win32',
    stdio: ['pipe', 'pipe', 'pipe']
  });

  const pending = new Map();
  let stdoutBuf = '';
  let closed = false;
  let idleTimer = null;

  const rejectAllPending = err => {
    for (const [, waiter] of pending) {
      clearTimeout(waiter.timer);
      waiter.reject(err);
    }
    pending.clear();
  };

  const cleanup = () => {
    if (closed) return;
    closed = true;
    clearTimeout(idleTimer);
    idleTimer = null;
    if (workerPool.get(key) === entry) {
      workerPool.delete(key);
    }
  };

  const terminator = manageWorkerTermination(child, () => {
    terminator.dispose();
    cleanup();
    rejectAllPending(Object.assign(new Error('Companion slot worker closed'), { code: 'WORKER_CLOSED' }));
  });

  const destroy = reason => {
    const err = reason instanceof Error ? reason : Object.assign(new Error(String(reason || 'Companion slot worker terminated')), { code: 'WORKER_CLOSED' });
    cleanup();
    try { child.stdin?.end(); } catch {}
    rejectAllPending(err);
    terminator.terminate();
  };

  const scheduleIdle = () => {
    clearTimeout(idleTimer);
    if (pending.size > 0 || closed) return;
    const delayMs = Number.isFinite(idleMs) && idleMs > 0 ? idleMs : COMPANION_SLOTS_IDLE_TIMEOUT_MS;
    idleTimer = setTimeout(() => {
      if (pending.size === 0 && !closed) {
        destroy(Object.assign(new Error('Companion slot worker idle shutdown'), { code: 'WORKER_IDLE' }));
      }
    }, delayMs);
    idleTimer.unref?.();
  };

  child.stdout?.setEncoding?.('utf8');
  child.stdout?.on('data', chunk => {
    if (closed) return;
    stdoutBuf += String(chunk);
    let nlIdx;
    while ((nlIdx = stdoutBuf.indexOf('\n')) >= 0) {
      const line = stdoutBuf.slice(0, nlIdx).trim();
      stdoutBuf = stdoutBuf.slice(nlIdx + 1);
      if (!line) continue;
      if (Buffer.byteLength(line, 'utf8') > COMPANION_SLOTS_MAX_NDJSON_LINE) {
        destroy(Object.assign(new Error('Companion slot response exceeded size limit'), { code: 'RESPONSE_TOO_LARGE' }));
        return;
      }
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (!msg || typeof msg !== 'object' || !Object.hasOwn(msg, 'id')) continue;
      const waiter = pending.get(msg.id);
      if (!waiter) continue;
      pending.delete(msg.id);
      clearTimeout(waiter.timer);
      waiter.resolve(msg);
      scheduleIdle();
    }
    if (Buffer.byteLength(stdoutBuf, 'utf8') > COMPANION_SLOTS_MAX_NDJSON_LINE) {
      destroy(Object.assign(new Error('Companion slot response buffer exceeded size limit'), { code: 'RESPONSE_TOO_LARGE' }));
    }
  });

  child.stderr?.on('data', () => {
    // Drain stderr to avoid blocking child pipes; provider errors return structured JSON.
  });

  child.once('error', err => {
    cleanup();
    rejectAllPending(err);
    terminator.dispose();
  });

  child.once('close', code => {
    cleanup();
    terminator.dispose();
    rejectAllPending(Object.assign(new Error(`Companion slot worker exited (${code ?? 'null'})`), { code: 'WORKER_EXITED' }));
  });

  const entry = {
    send(payload, timeoutMs) {
      if (closed) {
        return Promise.reject(Object.assign(new Error('Companion slot worker closed'), { code: 'WORKER_CLOSED' }));
      }
      clearTimeout(idleTimer);
      idleTimer = null;
      const id = ++reqIdSeq;
      const frame = `${JSON.stringify({ protocolVersion: COMPANION_SLOTS_PROTOCOL_VERSION, ...payload, id })}\n`;
      return new Promise((resolvePromise, rejectPromise) => {
        const timer = setTimeout(() => {
          if (!pending.has(id)) return;
          pending.delete(id);
          rejectPromise(Object.assign(new Error('Companion slot request timed out'), { code: 'TIMEOUT' }));
          scheduleIdle();
        }, Math.max(200, Number(timeoutMs) || defaultTimeoutForOp(payload?.op)));
        timer.unref?.();
        pending.set(id, { resolve: resolvePromise, reject: rejectPromise, timer });
        try {
          child.stdin.write(frame, 'utf8', writeErr => {
            if (!writeErr) return;
            const waiter = pending.get(id);
            if (!waiter) return;
            pending.delete(id);
            clearTimeout(waiter.timer);
            waiter.reject(writeErr);
            destroy(writeErr);
          });
        } catch (writeErr) {
          const waiter = pending.get(id);
          if (waiter) {
            pending.delete(id);
            clearTimeout(waiter.timer);
            waiter.reject(writeErr);
          }
          destroy(writeErr);
        }
      });
    },
    destroy,
    get closed() { return closed; }
  };

  workerPool.set(key, entry);
  return entry;
}

export async function callCompanionSlotProvider(provider, req = {}, {
  env = process.env,
  timeoutMs,
  spawnFn = spawn,
  idleMs = COMPANION_SLOTS_IDLE_TIMEOUT_MS
} = {}) {
  if (!provider || typeof provider.entryPath !== 'string' || !provider.entryPath) {
    return { ok: false, error: 'Invalid companion slot provider descriptor' };
  }
  const key = makeWorkerKey(provider);
  let entry = workerPool.get(key);
  if (!entry || entry.closed) {
    try {
      entry = createWorkerEntry(key, provider, { env, spawnFn, idleMs });
    } catch (err) {
      return { ok: false, error: sanitizeSlotText(err?.message || 'Failed to spawn companion slot worker', 240) };
    }
  }
  const effectiveTimeout = timeoutMs ?? defaultTimeoutForOp(req?.op);
  try {
    return await entry.send(req, effectiveTimeout);
  } catch (err) {
    return { ok: false, code: err?.code || 'WORKER_ERROR', error: sanitizeSlotText(err?.message || 'Companion slot request failed', 240) };
  }
}

export function shutdownCompanionSlotWorkers() {
  const entries = [...workerPool.values()];
  workerPool.clear();
  for (const entry of entries) {
    try { entry.destroy(Object.assign(new Error('Host shutting down'), { code: 'WORKER_SHUTDOWN' })); } catch {}
  }
}
