/**
 * popup/popup.js —— 工具栏弹窗（快速翻译）
 */
import { LANGUAGES, langLabel, normalizeCode } from '../lib/languages.js';
import { TONES } from '../lib/engine.js';
import { orderedSponsorLinks } from '../lib/links.js';

const $ = (id) => document.getElementById(id);

function msg(key, fallback = '') {
  try { return chrome.i18n.getMessage(key) || fallback; } catch (err) { return fallback; }
}

function uiLang() {
  try { return chrome.i18n.getUILanguage?.() || ''; } catch (err) { return ''; }
}

function applyI18n(root = document) {
  root.querySelectorAll('[data-i18n]').forEach((el) => { const t = msg(el.getAttribute('data-i18n')); if (t) el.textContent = t; });
  root.querySelectorAll('[data-i18n-title]').forEach((el) => { const t = msg(el.getAttribute('data-i18n-title')); if (t) el.title = t; });
  root.querySelectorAll('[data-i18n-placeholder]').forEach((el) => { const t = msg(el.getAttribute('data-i18n-placeholder')); if (t) el.placeholder = t; });
  const titleEl = root.querySelector('title[data-i18n]');
  if (titleEl) document.title = titleEl.textContent || document.title;
}

function send(message) {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage(message, (res) => {
      const err = chrome.runtime.lastError;
      if (err) reject(new Error(friendlyError(err.message)));
      else if (res && res.ok === false) reject(new Error(friendlyError(res.error || msg('operationFailed','Operation failed'))));
      else resolve(res);
    });
  });
}

/** 扩展重载/更新后，旧弹窗里的 chrome.* 调用会拿到英文报错，统一转成人话 */
function friendlyError(msg) {
  const text = String(msg || '');
  if (/extension context invalidated/i.test(text)) {
    return msg('popupErrContext', 'Connection to the extension background was lost (the extension was reloaded or updated). Please close and reopen the popup.');
  }
  if (/receiving end does not exist|message port closed/i.test(text)) {
    return msg('popupErrNoReceivingEnd', 'Cannot reach the extension background right now (it may be starting). Please try again in a moment.');
  }
  return text;
}

const escapeHtml = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function renderText(text) {
  return escapeHtml(String(text))
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
}

let settings = null;
let currentTranslation = '';
let busy = false;

function setOutput(html) {
  $('output').innerHTML = html || `<span class="placeholder">${msg('popupOutputPlaceholder','Local model output')}</span>`;
}

function setError(message) {
  const el = $('error');
  if (!message) {
    el.hidden = true;
    el.textContent = '';
    return;
  }
  el.hidden = false;
  el.textContent = message;
}

function fillLanguageSelects() {
  for (const [id, withAuto] of [['src-lang', true], ['tgt-lang', false]]) {
    const sel = $(id);
    sel.innerHTML = '';
    if (withAuto) sel.appendChild(new Option(msg('popupAutoDetect','Auto-detect'), 'auto'));
    for (const l of LANGUAGES) sel.appendChild(new Option(l.zh, l.code));
  }
}

async function refreshPill() {
  const pill = $('engine-pill');
  try {
    const res = await send({ type: 'lt:probe', payload: {} });
    const label = (s) =>
      ({ available: msg('labelAvailable','Ready'), downloadable: msg('labelDownloadable','Downloadable'), downloading: msg('labelDownloading','Downloading'), unavailable: msg('labelUnavailable','Unavailable'), unsupported: msg('labelUnsupported','Unsupported') })[s] || s;
    if (res.support && res.support.translator) {
      pill.textContent = `${msg('popupBuiltinModel','Built-in model')}：${label(res.translator)}`;
      pill.className = `pill ${res.translator === 'available' ? 'ok' : 'warn'}`;
    } else if (res.support && res.support.nano) {
      pill.textContent = `Nano：${label(res.nano)}`;
      pill.className = `pill ${res.nano === 'available' ? 'ok' : 'warn'}`;
    } else {
      pill.textContent = msg('statusUnavailableLocal','Unavailable locally');
      pill.className = 'pill err';
    }
  } catch (err) {
    pill.textContent = msg('statusUnknown','Unknown');
    pill.className = 'pill err';
  }
}

async function translate() {
  const text = $('input').value.trim();
  if (!text || busy) return;
  busy = true;
  setError('');
  $('do-translate').disabled = true;
  $('out-meta').textContent = msg('translating','Translating locally…');
  setOutput('<span class="spinner"></span>');
  const started = performance.now();
  try {
    const res = await send({
      type: 'lt:translate',
      payload: { text, source: $('src-lang').value, target: $('tgt-lang').value },
    });
    currentTranslation = res.text || '';
    setOutput(renderText(currentTranslation));
    $('out-meta').textContent = `${langLabel(res.sourceLang)} → ${langLabel(res.targetLang)} · ${
      res.engine === 'nano' ? 'Gemini Nano' : msg('popupBuiltinModel','Built-in model')
    } · ${Math.round(performance.now() - started)} ms`;
  } catch (err) {
    setError(err.message);
    setOutput('');
    $('out-meta').textContent = msg('translateFailed','Translation failed');
  } finally {
    busy = false;
    $('do-translate').disabled = false;
  }
}

async function explain() {
  const text = $('input').value.trim() || currentTranslation;
  if (!text || busy) return;
  busy = true;
  setError('');
  $('out-meta').textContent = msg('explaining','Explaining with Gemini Nano…');
  setOutput('<span class="spinner"></span>');
  try {
    const res = await send({ type: 'lt:explain', payload: { text, lang: settings ? settings.uiLang : 'zh' } });
    setOutput(renderText(res.text));
    $('out-meta').textContent = msg('nanoExplanationLabel','Gemini Nano explanation');
  } catch (err) {
    setError(err.message);
    setOutput('');
    $('out-meta').textContent = msg('explainFailed','Explanation failed');
  } finally {
    busy = false;
  }
}

(async function main() {
  applyI18n();
  fillLanguageSelects();
  try {
    const res = await send({ type: 'lt:settings:get' });
    settings = res.settings;
  } catch (err) {
    setError(msg('popupReadSettingsFailed','Failed to read settings. Please reload the extension.'));
  }
  if (settings) {
    $('src-lang').value = settings.sourceLang;
    $('tgt-lang').value = settings.targetLang;
    document.documentElement.dataset.theme = settings.theme || 'auto';
  }
  refreshPill();

  const sponsorBox = $('popup-sponsors');
  if (sponsorBox) {
    const links = orderedSponsorLinks(uiLang());
    if (links.length) {
      // 本地化的「赞助作者 / Support this project」前缀，说明这几个链接是干什么的
      const label = document.createElement('span');
      label.className = 'sponsor-label';
      label.textContent = msg('sponsorLabel', 'Support this project');
      sponsorBox.appendChild(label);
      for (const item of links) {
        const a = document.createElement('a');
        const text = item.labelKey ? msg(item.labelKey, item.label) : item.label;
        const title = msg('sponsorLinkTitle', 'Voluntary support - opens in a new tab');
        a.className = 'popup-link';
        a.href = item.url;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        a.textContent = text || item.label;
        if (title) {
          a.title = title;
          a.setAttribute('aria-label', `${title}: ${a.textContent}`);
        }
        sponsorBox.appendChild(a);
      }
    }
  }

  $('do-translate').addEventListener('click', translate);
  $('do-explain').addEventListener('click', explain);
  $('do-clear').addEventListener('click', () => {
    $('input').value = '';
    currentTranslation = '';
    setOutput('');
    setError('');
    $('out-meta').textContent = msg('translationOutput','Translation');
    $('input').focus();
  });
  $('swap').addEventListener('click', () => {
    const s = $('src-lang').value;
    const t = $('tgt-lang').value;
    $('src-lang').value = t;
    $('tgt-lang').value = s === 'auto' ? 'en' : s;
    send({ type: 'lt:settings:set', payload: { patch: { sourceLang: t, targetLang: s === 'auto' ? 'en' : s } } }).catch(() => {});
  });
  $('src-lang').addEventListener('change', () =>
    send({ type: 'lt:settings:set', payload: { patch: { sourceLang: $('src-lang').value } } }).catch(() => {}),
  );
  $('tgt-lang').addEventListener('change', () =>
    send({ type: 'lt:settings:set', payload: { patch: { targetLang: $('tgt-lang').value } } }).catch(() => {}),
  );
  $('input').addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault();
      translate();
    }
  });
  $('out-copy').addEventListener('click', async () => {
    if (!currentTranslation) return;
    await navigator.clipboard.writeText(currentTranslation).catch(() => {});
    $('out-copy').textContent = msg('copied','Copied ✓');
    setTimeout(() => ($('out-copy').textContent = msg('copy','Copy')), 1200);
  });
  $('out-speak').addEventListener('click', () => {
    if (!currentTranslation || !window.speechSynthesis) return;
    window.speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(currentTranslation.slice(0, 800));
    const code = normalizeCode($('tgt-lang').value);
    u.lang = code === 'zh' ? 'zh-CN' : code === 'zh-Hant' ? 'zh-TW' : code;
    window.speechSynthesis.speak(u);
  });
  $('open-panel').addEventListener('click', async () => {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    try {
      await chrome.sidePanel.open({ tabId: tab.id });
    } catch (err) {
      await chrome.runtime.openOptionsPage().catch(() => {});
    }
    window.close();
  });
  // 整页翻译：按钮上写明用的是哪种显示方式（换设置后跟着变）
  function wirePageButton(id, label, mode) {
    const btn = $(id);
    if (!btn) return;
    btn.addEventListener('click', async () => {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      btn.textContent = msg('popupTranslating','Translating…');
      try {
        await send({ type: 'lt:page:translate', payload: { tabId: tab.id, mode } });
        btn.textContent = msg('popupStarted','Started ✓');
      } catch (err) {
        setError(err.message);
        btn.textContent = label;
      }
    });
  }
  wirePageButton('translate-page', msg('translatePage','Translate page'), 'replace');
  wirePageButton('translate-dual', msg('bilingualView','Bilingual view'), 'dual');

  // 打开弹窗时若剪贴板里是长文本，自动填入并翻译（失败则忽略）
  try {
    const clip = await navigator.clipboard.readText();
    if (clip && clip.length > 8 && clip.length < 6000 && /[\p{L}]{3,}/u.test(clip)) {
      $('input').value = clip;
    }
  } catch (err) {
    /* 没有剪贴板权限就算了 */
  }
  $('input').focus();
})();
