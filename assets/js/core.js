/* 本地译制核心：桌面版内置的 manbox-core，整页译制并缓存成品图 */
import { getPage, putTrPage } from './db.js';
import { prefs } from './prefs.js';
import { t } from './i18n.js';

const STAGE_KEYS = {
  detect: 'core.stageDetect',
  recognize: 'core.stageRecognize',
  inpaint: 'core.stageInpaint',
  translate: 'core.stageTranslate',
};

/* 每一阶段占进度条的多少，用来把 core 的 stage 事件折成百分比 */
const STAGE_ORDER = ['detect', 'recognize', 'inpaint', 'translate'];
const STAGE_WEIGHT = { detect: 14, recognize: 32, inpaint: 26, translate: 24 };

function stageBase(stage) {
  const at = STAGE_ORDER.indexOf(stage);
  let base = 0;
  for (let i = 0; i < at; i++) base += STAGE_WEIGHT[STAGE_ORDER[i]] || 0;
  return base;
}

const listeners = new Set();
let wired = false;

export function coreAvailable() {
  return !!(window.manbox && window.manbox.core);
}

function wire() {
  if (wired || !coreAvailable()) return;
  wired = true;
  window.manbox.core.onProgress((message) => {
    listeners.forEach((fn) => {
      try { fn(message); } catch (e) { /* 忽略 */ }
    });
  });
}

export function onCoreProgress(fn) {
  wire();
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export async function detectCore() {
  if (!coreAvailable()) {
    return { available: false, running: false, reason: t('core.desktopOnly') };
  }
  try {
    return await window.manbox.core.detect();
  } catch (e) {
    return { available: false, running: false, reason: e.message };
  }
}

/** 翻译引擎：复用漫匣设置里的 AI 接口，或核心自带的本地模型 */
export function translatorRef() {
  const p = prefs();
  if (p.coreTranslator === 'local') return p.coreLocalModel || 'koharu/index-translate-2b';
  const model = (p.aiModel || '').trim() || 'gpt-4o-mini';
  return `openai_compatible/${model}`;
}

export function coreStages() {
  return prefs().coreClearOnly
    ? ['detect', 'recognize', 'inpaint']
    : ['detect', 'recognize', 'inpaint', 'translate'];
}

/**
 * 整页本地译制：原图交给核心，回来的是已译好、已嵌字的成品图。
 * 成品图按页缓存进 IndexedDB 的 trpages。
 */
export async function translatePageLocal(comicId, idx, { onStatus } = {}) {
  if (!coreAvailable()) throw new Error(t('core.localOnly'));

  const p = prefs();
  const local = p.coreTranslator === 'local';
  if (!local && (!p.aiBase || !p.aiKey)) {
    throw new Error(t('core.needAi'));
  }

  const blob = await getPage(comicId, idx);
  if (!blob) throw new Error(t('core.noPage'));

  const off = onCoreProgress((message) => {
    if (!onStatus || !message || message.kind !== 'stage') return;
    const name = t(STAGE_KEYS[message.stage] || message.stage);
    const state = message.state === 'started' ? t('core.started') : message.state === 'failed' ? t('core.failed') : t('core.finished');
    const weight = STAGE_WEIGHT[message.stage] || 0;
    const base = stageBase(message.stage);
    let pct = base;
    if (message.state === 'started') {
      pct = base + 2;
    } else if (message.state !== 'failed') {
      const inner = typeof message.progress === 'number'
        ? Math.max(0, Math.min(1, message.progress))
        : 1;
      pct = base + weight * inner;
    }
    onStatus({
      stage: message.stage,
      state: message.state,
      pct: Math.min(98, Math.round(pct)),
      text: `${name}${state}`,
      reason: message.reason || '',
    });
  });

  try {
    const result = await window.manbox.core.translate({
      bytes: new Uint8Array(await blob.arrayBuffer()),
      target: p.coreTarget || 'zh-Hans',
      translator: translatorRef(),
      apiBase: local ? '' : (p.aiBase || ''),
      apiKey: local ? '' : (p.aiKey || ''),
      stages: coreStages(),
    });
    if (!result || !result.ok) throw new Error((result && result.error) || t('core.fail'));

    if (onStatus) onStatus({ stage: 'done', state: 'finished', pct: 100, text: t('trans.done') });
    const out = new Blob([result.data], { type: 'image/png' });
    await putTrPage(comicId, idx, out, {
      texts: result.texts || 0,
      translated: result.translated || 0,
      clearedOnly: p.coreClearOnly === true,
      engine: 'local',
      translator: translatorRef(),
    });
    return { blob: out, texts: result.texts || 0, translated: result.translated || 0 };
  } finally {
    off();
  }
}
