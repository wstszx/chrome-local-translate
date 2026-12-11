/**
 * content/ui.js —— 页面内 UI：划词译文气泡 + 整页翻译进度条
 * 全部放在 Shadow DOM 中，避免被页面样式污染，也不污染页面。
 */
(function () {
  const NS = globalThis.__LOCAL_TRANSLATE__;
  const U = NS.util;
  const msg = (key, fallback = '', subs = null) => {
    try {
      let text = (chrome.i18n && chrome.i18n.getMessage(key, subs || undefined)) || fallback || '';
      if (subs && typeof subs === 'object' && !Array.isArray(subs)) {
        for (const [k, v] of Object.entries(subs)) text = text.replace(new RegExp(`\\{${k}\\}`, 'g'), String(v));
      }
      return text;
    } catch (err) {
      return fallback || '';
    }
  };

  const STYLE = `
    :host { all: initial; }
    ${U.designTokens}
    * { box-sizing: border-box; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC",
        "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans SC", Roboto, sans-serif; }
    /* 气泡设计语言：中性深色面板 + 发丝线分隔 + 纯文字元信息 + 细描边 SVG 图标。
       去掉渐变头/玻璃徽章/Emoji 这套「AI 产品味」元素，让它更像系统级浮层。 */
    .lt-bubble {
      position: fixed; z-index: 2147483000; max-width: min(420px, calc(100vw - 24px)); min-width: 240px;
      background: var(--lt-bg); color: var(--lt-fg); border: 1px solid var(--lt-border); border-radius: var(--lt-radius);
      box-shadow: 0 12px 32px rgba(0, 0, 0, .42), 0 2px 10px rgba(0, 0, 0, .28);
      backdrop-filter: blur(18px); -webkit-backdrop-filter: blur(18px);
      padding: 0 14px 10px; font-size: 14px; line-height: 1.55; pointer-events: auto;
      animation: lt-in .16s ease-out; overflow: hidden;
    }
    @keyframes lt-in { from { opacity: 0; transform: translateY(3px); } to { opacity: 1; transform: none; } }
    .lt-bubble[hidden] { display: none !important; }
    .lt-head {
      display: flex; align-items: center; gap: 6px; margin: 0 -14px; padding: 9px 14px 8px;
      border-bottom: 1px solid rgba(255, 255, 255, .08); color: var(--lt-fg);
      cursor: move; user-select: none; touch-action: none;
    }
    .lt-bubble.lt-dragging { opacity: .97; box-shadow: 0 18px 44px rgba(0, 0, 0, .5), 0 2px 10px rgba(0, 0, 0, .3); }
    .lt-grip { color: rgba(255, 255, 255, .35); cursor: move; flex: 0 0 auto; display: inline-flex; }
    .lt-grip svg { width: 9px; height: 15px; display: block; }
    .lt-head:hover .lt-grip { color: rgba(255, 255, 255, .75); }
    .lt-bubble .lt-reset { display: none; }
    .lt-bubble.lt-placed .lt-reset { display: grid; }
    .lt-badge {
      font-size: 11.5px; line-height: 1.3; font-weight: 600; color: rgba(255, 255, 255, .88);
      white-space: nowrap; letter-spacing: .01em;
      /* 窄气泡/长语言名时徽章先截断，绝不挤压右侧图标按钮（按钮被截断看不全的根因） */
      min-width: 0; overflow: hidden; text-overflow: ellipsis;
    }
    .lt-badge.lt-engine { color: var(--lt-fg-muted); font-weight: 500; }
    .lt-badge.lt-engine::before { content: "·"; margin-right: 6px; opacity: .55; }
    .lt-spacer { flex: 1 1 auto; min-width: 6px; }
    .lt-btn {
      width: 26px; height: 26px; display: grid; place-items: center; flex: 0 0 auto;
      border: 0; background: transparent; cursor: pointer; padding: 0; border-radius: 7px;
      color: rgba(255, 255, 255, .62); transition: background .12s ease, color .12s ease;
    }
    .lt-btn svg { width: 15px; height: 15px; display: block; }
    .lt-btn[hidden] { display: none !important; }
    .lt-btn:hover { background: rgba(255, 255, 255, .09); color: #ffffff; }
    .lt-btn:active { transform: scale(.94); }
    .lt-src {
      margin-top: 10px; font-size: 12px; line-height: 1.55; color: rgba(255, 255, 255, .62);
      background: rgba(255, 255, 255, .055); border-radius: 8px; padding: 7px 9px;
      max-height: 60px; overflow: hidden; white-space: pre-wrap; word-break: break-word;
    }
    .lt-src[hidden] { display: none !important; }
    .lt-body { margin-top: 10px; white-space: pre-wrap; word-break: break-word; max-height: 45vh; overflow: auto; line-height: 1.65; }
    /* ✨ 大模型重译：放在正文下方做文字按钮，不再挤占标题行（图标在窄气泡里会被截断） */
    .lt-nano {
      margin-top: 10px; display: inline-flex; align-items: center; gap: 6px; padding: 5px 12px;
      font: inherit; font-size: 12px; font-weight: 500; line-height: 1.4; border-radius: 999px; cursor: pointer;
      border: 1px solid rgba(255, 255, 255, .16); color: rgba(255, 255, 255, .78); background: transparent;
      transition: background .12s ease, border-color .12s ease, color .12s ease;
    }
    .lt-nano svg { width: 13px; height: 13px; flex: 0 0 auto; color: var(--lt-accent); }
    .lt-nano:hover { background: rgba(255, 255, 255, .07); border-color: rgba(255, 255, 255, .32); color: #ffffff; }
    .lt-nano[hidden] { display: none !important; }
    .lt-body.lt-rtl { direction: rtl; text-align: right; }
    .lt-state { margin-top: 8px; font-size: 12px; font-weight: 500; color: var(--lt-fg-muted); display: flex; align-items: center; gap: 6px; }
    .lt-state[hidden] { display: none !important; }
    .lt-state.lt-error { color: var(--lt-err); }
    .lt-spin, .lt-spinner {
      width: 11px; height: 11px; border-radius: 50%; border: 2px solid var(--lt-border); border-top-color: var(--lt-accent);
      animation: lt-spin .7s linear infinite; display: inline-block;
    }
    @keyframes lt-spin { to { transform: rotate(360deg); } }
    .lt-link { color: var(--lt-accent); font-weight: 600; cursor: pointer; text-decoration: underline; text-underline-offset: 2px; background: none; border: 0; padding: 0; font-size: 12px; }
    .lt-md code { background: rgba(255, 255, 255, .09); color: rgba(255, 255, 255, .88); padding: 1px 4px; border-radius: 4px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
    .lt-md ul { margin: 4px 0 4px 18px; padding: 0; }
    .lt-md li { margin: 2px 0; }
    .lt-md strong { font-weight: 600; color: #ffffff; }

    .lt-toast {
      position: fixed; right: 16px; bottom: 16px; z-index: 2147483000; width: 268px;
      background: var(--lt-bg); color: var(--lt-fg); border: 1px solid var(--lt-border); border-radius: var(--lt-radius);
      box-shadow: var(--lt-shadow); padding: 12px; font-size: 13px; pointer-events: auto;
    }
    .lt-toast[hidden] { display: none !important; }
    .lt-toast-title { font-weight: 700; margin-bottom: 6px; display: flex; align-items: center; gap: 8px; color: var(--lt-accent); }
    .lt-toast-text { color: var(--lt-fg); font-size: 12px; margin-bottom: 8px; }
    .lt-bar { height: 5px; border-radius: 999px; background: var(--lt-bg-soft); overflow: hidden; margin-bottom: 10px; }
    .lt-bar > i { display: block; height: 100%; width: 0%; background: var(--lt-grad); transition: width .2s ease; }
    .lt-actions { display: flex; gap: 8px; }
    .lt-actions button {
      flex: 1; border: 1px solid var(--lt-border); background: transparent; color: var(--lt-accent); font-weight: 600;
      border-radius: var(--lt-radius-sm); padding: 6px 8px; font-size: 12px; cursor: pointer;
    }
    .lt-actions button:hover { border-color: var(--lt-accent); background: var(--lt-accent-soft); }

    /* 「扩展已被重新加载」这类需要用户动手的提示：左下角，错误配色但同套令牌 */
    .lt-stale {
      position: fixed; left: 16px; bottom: 16px; z-index: 2147483000; width: 292px;
      background: var(--lt-bg); color: var(--lt-fg); border: 1px solid color-mix(in srgb, var(--lt-err) 35%, transparent);
      border-radius: var(--lt-radius); padding: 12px; box-shadow: var(--lt-shadow); font-size: 13px; pointer-events: auto;
    }
    .lt-stale[hidden] { display: none !important; }
    .lt-stale-title { font-weight: 700; margin-bottom: 6px; color: var(--lt-err); }
    .lt-stale-text { font-size: 12px; line-height: 1.6; margin-bottom: 10px; color: var(--lt-fg); }
    .lt-stale-refresh {
      display: block; width: 100%; border: 0; background: var(--lt-err); color: #ffffff; font-weight: 600;
      border-radius: var(--lt-radius-sm); padding: 7px 8px; font-size: 12px; cursor: pointer; font: inherit;
    }
    .lt-stale-refresh:hover { filter: brightness(1.1); }
  `;

  // 细描边 SVG 图标（统一 1.7 描边、圆角端点）：替代 Emoji/字符图标，去掉「AI 味」的杂色块
  const svgHead = 'viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"';
  const ICON = {
    grip: '<svg viewBox="0 0 10 16" fill="currentColor" aria-hidden="true"><circle cx="2.5" cy="3" r="1.3"/><circle cx="7.5" cy="3" r="1.3"/><circle cx="2.5" cy="8" r="1.3"/><circle cx="7.5" cy="8" r="1.3"/><circle cx="2.5" cy="13" r="1.3"/><circle cx="7.5" cy="13" r="1.3"/></svg>',
    reset: `<svg ${svgHead}><circle cx="12" cy="12" r="6.5"/><path d="M12 2.5v3M12 18.5v3M2.5 12h3M18.5 12h3"/><circle cx="12" cy="12" r="1.4" fill="currentColor" stroke="none"/></svg>`,
    speak: `<svg ${svgHead}><path d="M11 5 6.5 9H4a1 1 0 0 0-1 1v4a1 1 0 0 0 1 1h2.5L11 19V5z" fill="currentColor" stroke="none"/><path d="M14.5 9.2a3.8 3.8 0 0 1 0 5.6"/><path d="M17 6.8a7.2 7.2 0 0 1 0 10.4"/></svg>`,
    copy: `<svg ${svgHead}><rect x="9" y="9" width="11" height="11" rx="2.5"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>`,
    explain: `<svg ${svgHead}><path d="M9 18h6"/><path d="M10 21h4"/><path d="M12 3a6 6 0 0 0-4.2 10.2c.8.8 1.2 1.7 1.2 2.8h6c0-1.1.4-2 1.2-2.8A6 6 0 0 0 12 3z"/></svg>`,
    close: `<svg ${svgHead}><path d="M6 6l12 12M18 6L6 18"/></svg>`,
    sparkles:
      '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M11 4l1.7 4.6L17.3 10l-4.6 1.4L11 16l-1.7-4.6L4.7 10l4.6-1.4z"/><path d="M18.5 14l.9 2.4 2.4.9-2.4.9-.9 2.4-.9-2.4-2.4-.9 2.4-.9z" opacity=".65"/></svg>',
  };

  const MARKUP = `
    <div class="lt-bubble" hidden role="dialog" aria-live="polite">
      <div class="lt-head">
        <span class="lt-grip" aria-hidden="true">${ICON.grip}</span>
        <span class="lt-badge lt-pair"></span>
        <span class="lt-badge lt-engine"></span>
        <span class="lt-spacer"></span>
        <button type="button" class="lt-btn lt-reset">${ICON.reset}</button>
        <button type="button" class="lt-btn lt-speak">${ICON.speak}</button>
        <button type="button" class="lt-btn lt-copy">${ICON.copy}</button>
        <button type="button" class="lt-btn lt-explain" hidden>${ICON.explain}</button>
        <button type="button" class="lt-btn lt-close">${ICON.close}</button>
      </div>
      <div class="lt-src" hidden></div>
      <div class="lt-body"><span class="lt-text"></span></div>
      <button type="button" class="lt-nano" hidden>${ICON.sparkles}<span class="lt-nano-label"></span></button>
      <div class="lt-state" hidden></div>
    </div>
    <div class="lt-stale" hidden role="alert">
      <div class="lt-stale-title"></div>
      <div class="lt-stale-text"></div>
      <div class="lt-actions"><button class="lt-stale-refresh" type="button"></button></div>
    </div>
    <div class="lt-toast" hidden role="status">
      <div class="lt-toast-title"><span class="lt-spinner"></span><span class="lt-toast-title-text"></span></div>
      <div class="lt-toast-text"></div>
      <div class="lt-bar"><i></i></div>
      <div class="lt-actions">
        <button class="lt-restore"></button>
        <button class="lt-stop"></button>
      </div>
    </div>
  `;

  let hostEl = null;
  let root = null;
  let noticeText = '';
  let bubble = null;
  let toast = null;
  let state = { rect: null, pinned: false, theme: 'auto', text: '', sourceLang: '', targetLang: '', engine: '' };
  const listeners = {};
  let outsideBound = false;

  /* -------------------- 位置：拖动 + 记忆 -------------------- */

  const POS_KEY = 'bubblePos';
  let userPos = null; // { left, top }：由用户拖动决定；存在时气泡不再跟随选区
  let drag = null;
  let posLoaded = false;
  let posTouched = false; // 用户已经主动改过位置（拖动 / 取消固定）→ 丢弃迟到的异步读取结果

  const storageLocal = () =>
    typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local ? chrome.storage.local : null;

  const ignoreLastError = (cb) =>
    typeof cb === 'function'
      ? (...args) => {
          void (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.lastError);
          cb(...args);
        }
      : undefined;

  function loadPosition() {
    if (posLoaded) return;
    posLoaded = true;
    const area = storageLocal();
    if (!area) return;
    try {
      area.get(POS_KEY, ignoreLastError((res) => {
        // 读取是异步的：若用户在返回前已经拖动或取消固定，就以用户的最新操作为准
        if (posTouched) return;
        const saved = res && res[POS_KEY];
        if (saved && Number.isFinite(saved.left) && Number.isFinite(saved.top)) {
          userPos = { left: saved.left, top: saved.top };
          updatePlacedUi();
        }
      }));
    } catch (err) {
      /* 读不到就用默认锚点 */
    }
  }

  function persistPosition() {
    const area = storageLocal();
    if (!area || !userPos) return;
    try {
      area.set({ [POS_KEY]: { left: userPos.left, top: userPos.top, at: Date.now() } }, ignoreLastError());
    } catch (err) {
      /* 忽略 */
    }
  }

  function clearPosition() {
    userPos = null;
    drag = null;
    posTouched = true;
    const area = storageLocal();
    if (area) {
      try {
        area.remove(POS_KEY, ignoreLastError());
      } catch (err) {
        /* 忽略 */
      }
    }
    updatePlacedUi();
  }

  function updatePlacedUi() {
    if (bubble) bubble.classList.toggle('lt-placed', !!userPos);
  }

  function onDragStart(e) {
    if (!bubble || e.button !== 0) return;
    if (e.target.closest('button, a, input, select, textarea')) return; // 按钮照常点击
    e.preventDefault();
    const rect = bubble.getBoundingClientRect();
    posTouched = true;
    drag = { dx: e.clientX - rect.left, dy: e.clientY - rect.top, id: e.pointerId, moved: false, startX: e.clientX, startY: e.clientY };
    bubble.classList.add('lt-dragging');
    const head = bubble.querySelector('.lt-head');
    try {
      head.setPointerCapture(e.pointerId);
    } catch (err) {
      /* 忽略 */
    }
    head.addEventListener('pointermove', onDragMove);
    head.addEventListener('pointerup', onDragEnd);
    head.addEventListener('pointercancel', onDragEnd);
  }

  function onDragMove(e) {
    if (!drag) return;
    const size = bubble.getBoundingClientRect();
    const next = U.clampToViewport({
      left: e.clientX - drag.dx,
      top: e.clientY - drag.dy,
      width: size.width,
      height: size.height,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
      margin: 6,
    });
    if (Math.abs(e.clientX - drag.startX) > 3 || Math.abs(e.clientY - drag.startY) > 3) drag.moved = true;
    userPos = next;
    bubble.style.left = `${next.left}px`;
    bubble.style.top = `${next.top}px`;
    updatePlacedUi();
  }

  function onDragEnd(e) {
    const head = bubble ? bubble.querySelector('.lt-head') : null;
    if (head) {
      head.removeEventListener('pointermove', onDragMove);
      head.removeEventListener('pointerup', onDragEnd);
      head.removeEventListener('pointercancel', onDragEnd);
      try {
        head.releasePointerCapture(e.pointerId);
      } catch (err) {
        /* 忽略 */
      }
    }
    const moved = !!(drag && drag.moved);
    drag = null;
    if (bubble) bubble.classList.remove('lt-dragging');
    if (moved) {
      persistPosition();
      flashBadge(msg('csPinnedPosition', 'Position pinned'));
    }
  }

  /** 取消固定 → 气泡重新跟随选区 */
  function resetPosition() {
    clearPosition();
    if (bubble && !bubble.hidden) {
      place();
      flashBadge(msg('csFollowSelection', 'Following selection'));
    }
  }

  function on(name, fn) {
    listeners[name] = fn;
  }

  function emit(name, ...args) {
    const fn = listeners[name];
    if (fn) fn(...args);
  }

  function applyUiI18n() {
    if (!root) return;
    const set = (sel, prop, key, fallback) => {
      const el = root.querySelector(sel);
      if (el) el[prop] = msg(key, fallback);
    };
    set('.lt-head', 'title', 'csBubbleDragTitle', 'Drag to move the bubble; double-click the header to return to selection');
    set('.lt-reset', 'title', 'csBubbleResetTitle', 'Return to selection position (unpin)');
    set('.lt-speak', 'title', 'csBubbleSpeakTitle', 'Read translation aloud');
    set('.lt-copy', 'title', 'csBubbleCopyTitle', 'Copy translation');
    set('.lt-nano', 'title', 'csBubbleNanoTitle', 'Retranslate with Gemini Nano (large model)');
    set('.lt-nano-label', 'textContent', 'csBubbleNanoLabel', 'Retranslate with Gemini Nano');
    set('.lt-explain', 'title', 'csBubbleExplainTitle', 'Explain original with Gemini Nano');
    set('.lt-close', 'title', 'csBubbleCloseTitle', 'Close');
    // 纯图标按钮的无障碍标签（与 title 同文案；重译按钮自带可见文字，不必）
    set('.lt-reset', 'aria-label', 'csBubbleResetTitle', 'Return to selection position (unpin)');
    set('.lt-speak', 'aria-label', 'csBubbleSpeakTitle', 'Read translation aloud');
    set('.lt-copy', 'aria-label', 'csBubbleCopyTitle', 'Copy translation');
    set('.lt-explain', 'aria-label', 'csBubbleExplainTitle', 'Explain original with Gemini Nano');
    set('.lt-close', 'aria-label', 'csBubbleCloseTitle', 'Close');
    set('.lt-stale-title', 'textContent', 'csStaleTitle', 'Extension was reloaded');
    set('.lt-stale-refresh', 'textContent', 'csRefreshPage', 'Refresh page');
    set('.lt-toast-title-text', 'textContent', 'csTranslatingLocal', 'Translating with local model…');
    set('.lt-toast-text', 'textContent', 'csOfflineNote', 'Fully on-device. Your text never leaves this computer.');
    set('.lt-restore', 'textContent', 'csRestoreOriginal', 'Restore original');
    set('.lt-stop', 'textContent', 'csCancel', 'Cancel');
  }

  function ensure() {
    if (root) return root;
    // 扩展重载后，页面里可能残留着「上一次实例」的 UI 宿主（那份脚本已经哑了）。
    // 直接清掉，免得页面上出现两个气泡 / 两条进度条。
    try {
      for (const staleHost of document.querySelectorAll('[data-lt-ui="1"]')) staleHost.remove();
    } catch (err) {
      /* 忽略 */
    }
    hostEl = document.createElement('div');
    hostEl.setAttribute('data-lt-ui', '1');
    hostEl.style.cssText = 'all: initial; position: fixed; top: 0; left: 0; width: 0; height: 0; z-index: 2147483000;';
    root = hostEl.attachShadow({ mode: 'open' });
    root.innerHTML = `<style>${STYLE}</style>${MARKUP}`;
    bubble = root.querySelector('.lt-bubble');
    toast = root.querySelector('.lt-toast');
    applyUiI18n();
    (document.documentElement || document.body).appendChild(hostEl);
    wire();
    window.addEventListener(
      'resize',
      () => {
        if (userPos && bubble && !bubble.hidden) place();
      },
      { passive: true },
    );
    return root;
  }

  /** 弹窗固定深色，setTheme 仅记录偏好供将来使用 */
  function setTheme(theme) {
    state.theme = theme || 'auto';
  }

  function wire() {
    loadPosition();
    updatePlacedUi();
    const head = bubble.querySelector('.lt-head');
    head.addEventListener('pointerdown', onDragStart);
    head.addEventListener('dblclick', (e) => {
      if (e.target.closest('button')) return;
      e.stopPropagation();
      resetPosition();
    });
    bubble.querySelector('.lt-reset').addEventListener('click', (e) => {
      e.stopPropagation();
      resetPosition();
    });
    bubble.querySelector('.lt-close').addEventListener('click', (e) => {
      e.stopPropagation();
      hideBubble();
      emit('close'); // 让主脚本作废在途请求，避免迟到的译文又把气泡弹回来
    });
    bubble.querySelector('.lt-copy').addEventListener('click', async (e) => {
      e.stopPropagation();
      const textEl = bubble.querySelector('.lt-text');
      const ok = await U.copyText(textEl.textContent || '');
      emit('copied', ok);
      flashBadge(ok ? msg('csCopied', 'Copied') : msg('csCopyFailed', 'Copy failed'));
    });
    bubble.querySelector('.lt-speak').addEventListener('click', (e) => {
      e.stopPropagation();
      U.speak(bubble.querySelector('.lt-text').textContent || '', state.targetLang);
    });
    bubble.querySelector('.lt-explain').addEventListener('click', (e) => {
      e.stopPropagation();
      emit('explain', state.text);
    });
    const nanoBtn = bubble.querySelector('.lt-nano');
    nanoBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      emit('retranslate-nano');
    });
    // 悬停/聚焦即提前在后台备好 Nano 会话，等真正点击时少等「建会话」这段时间
    const warmNano = () => emit('warmup-nano');
    nanoBtn.addEventListener('pointerenter', warmNano);
    nanoBtn.addEventListener('focus', warmNano);
    bubble.addEventListener('mousedown', (e) => e.stopPropagation());
    bubble.addEventListener('click', (e) => e.stopPropagation());
    toast.querySelector('.lt-stop').addEventListener('click', () => emit('stop'));
    toast.querySelector('.lt-restore').addEventListener('click', () => emit('restore'));
  }

  function flashBadge(text) {
    const el = bubble.querySelector('.lt-engine');
    const prev = el.textContent;
    el.textContent = text;
    setTimeout(() => {
      el.textContent = prev;
    }, 1200);
  }

  /**
   * 展示 / 更新气泡
   * data: { rect, sourceText, translation, sourceLang, targetLang, engine, tone, loading, error, showSource, pinned }
   */
  function showBubble(data = {}) {
    ensure();
    setTheme(data.theme || state.theme);
    if (data.rect) state.rect = data.rect;
    if (data.pinned !== undefined) state.pinned = data.pinned;
    if (data.sourceText !== undefined) state.text = data.sourceText;
    if (data.sourceLang !== undefined) state.sourceLang = data.sourceLang;
    if (data.targetLang !== undefined) state.targetLang = data.targetLang;
    if (data.engine !== undefined) state.engine = data.engine;

    const q = (sel) => bubble.querySelector(sel);
    const pair = q('.lt-pair');
    pair.textContent = `${U.langLabel(state.sourceLang)} → ${U.langLabel(state.targetLang)}`;

    const engine = q('.lt-engine');
    engine.textContent = data.engineLabel || (state.engine === 'nano' ? 'Gemini Nano' : state.engine === 'translator' ? msg('csEngineBuiltin', 'Built-in translation model') : msg('csEngineLocal', 'Local'));

    // ✨「用大模型重译」：只在当前译文来自小模型时出现（加载中/出错/已是 Nano 结果时藏起）
    const nanoBtn = q('.lt-nano');
    if (nanoBtn) nanoBtn.hidden = !!data.error || !!data.loading || state.engine === 'nano';

    const src = q('.lt-src');
    if (data.showSource === false || !state.text) {
      src.hidden = true;
    } else {
      src.hidden = false;
      src.textContent = state.text.length > 320 ? `${state.text.slice(0, 320)}…` : state.text;
    }

    const body = q('.lt-body');
    const textEl = q('.lt-text');
    body.classList.toggle('lt-rtl', U.isRtl(state.targetLang));
    textEl.innerHTML = data.error ? '' : renderMarkdown(data.translation == null ? '' : String(data.translation));
    textEl.hidden = !!data.error;

    const st = q('.lt-state');
    if (data.error) {
      st.hidden = false;
      st.classList.add('lt-error');
      st.innerHTML = `<span>${escapeHtml(data.error)}</span><button class="lt-link lt-retry">${msg('csRetry','Retry')}</button>`;
      const retry = st.querySelector('.lt-retry');
      if (retry) retry.addEventListener('click', (e) => {
        e.stopPropagation();
        emit('retry');
      });
    } else if (data.loading) {
      st.hidden = false;
      st.classList.remove('lt-error');
      st.innerHTML = `<span class="lt-spin"></span><span>${escapeHtml(data.stateText || msg('csLocalModelTranslating','Translating with local model…'))}</span>`;
    } else if (data.hint) {
      st.hidden = false;
      st.classList.remove('lt-error');
      st.textContent = data.hint;
    } else {
      st.hidden = true;
      st.innerHTML = '';
    }
    bubble.hidden = false;
    place();
  }

  function renderMarkdown(text) {
    // 极简 Markdown（只用于「解释」结果）：代码、粗体、列表
    const esc = escapeHtml(text);
    const lines = esc.split('\n');
    const out = [];
    let inList = false;
    for (const line of lines) {
      const li = line.match(/^\s*(?:[-*•]|\d+[.)])\s+(.*)$/);
      if (li) {
        if (!inList) {
          out.push('<ul>');
          inList = true;
        }
        out.push(`<li>${inline(li[1])}</li>`);
      } else {
        if (inList) {
          out.push('</ul>');
          inList = false;
        }
        out.push(inline(line));
      }
    }
    if (inList) out.push('</ul>');
    return out.join('\n').replace(/\n{2,}/g, '<br><br>');
    function inline(s) {
      return s
        .replace(/`([^`]+)`/g, '<code>$1</code>')
        .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    }
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function place() {
    if (!bubble || bubble.hidden) return;
    const margin = 10;
    // 先归零量一下真实尺寸（内容长短不同，气泡高度会变），再决定落点
    bubble.style.visibility = 'hidden';
    bubble.style.left = '0px';
    bubble.style.top = '0px';
    const size = bubble.getBoundingClientRect();

    let left;
    let top;
    if (userPos) {
      // 用户拖动过 → 固定在用户选定的位置（窗口尺寸变化时自动钳制回可视区）
      const clamped = U.clampToViewport({
        left: userPos.left,
        top: userPos.top,
        width: size.width,
        height: size.height,
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
        margin: 6,
      });
      userPos = clamped;
      left = clamped.left;
      top = clamped.top;
    } else if (state.rect && state.rect.width >= 0) {
      const rect = state.rect;
      left = Math.min(Math.max(margin, rect.left), Math.max(margin, window.innerWidth - size.width - margin));
      top = rect.bottom + 8;
      if (top + size.height > window.innerHeight - margin) {
        top = Math.max(margin, rect.top - size.height - 8);
      }
    } else {
      left = Math.max(margin, window.innerWidth - size.width - 16);
      top = Math.max(margin, window.innerHeight - size.height - 16);
    }

    bubble.style.left = `${Math.round(left)}px`;
    bubble.style.top = `${Math.round(top)}px`;
    bubble.style.visibility = 'visible';
  }

  function hideBubble() {
    if (bubble) bubble.hidden = true;
    state.pinned = false;
    state.rect = null;
  }

  /** 供内容脚本 / 演示页读写气泡位置 */
  function getPosition() {
    return userPos ? { ...userPos } : null;
  }

  function setPosition(pos) {
    if (!pos || !Number.isFinite(pos.left) || !Number.isFinite(pos.top)) return;
    userPos = { left: pos.left, top: pos.top };
    updatePlacedUi();
    if (bubble && !bubble.hidden) place();
  }

  function isPlaced() {
    return !!userPos;
  }

  function isBubbleOpen() {
    return !!bubble && !bubble.hidden;
  }

  function bindOutside(handler) {
    if (outsideBound) return;
    outsideBound = true;
    document.addEventListener(
      'mousedown',
      (e) => {
        if (!isBubbleOpen() || state.pinned) return;
        if (e.composedPath && e.composedPath().includes(hostEl)) return;
        handler();
      },
      true,
    );
  }

  /* -------------------- 整页翻译进度 -------------------- */

  /* -------------------- 「扩展已失效」提示 -------------------- */

  function notice(text, { title = msg('csStaleTitle','Extension was reloaded'), actionText = msg('csRefreshPage','Refresh page'), onAction = null } = {}) {
    ensure();
    const box = root.querySelector('.lt-stale');
    box.hidden = false;
    if (title) box.querySelector('.lt-stale-title').textContent = title;
    box.querySelector('.lt-stale-text').textContent = text || '';
    const btn = box.querySelector('.lt-stale-refresh');
    btn.textContent = actionText;
    if (btn.dataset.bound !== '1') {
      btn.dataset.bound = '1';
      btn.addEventListener('click', () => (onAction ? onAction() : location.reload()));
    }
    return box;
  }

  function hideNotice() {
    if (!root) return;
    const box = root.querySelector('.lt-stale');
    if (box) box.hidden = true;
  }

  function showProgress({ title = msg('csTranslatingLocal','Translating with local model…'), text = msg('csOfflineNote','Fully on-device. Your text never leaves this computer.') } = {}) {
    ensure();
    toast.hidden = false;
    toast.querySelector('.lt-toast-title-text').textContent = title;
    toast.querySelector('.lt-toast-text').textContent = text;
    updateProgressBar(0);
  }

  function setProgress({ done = 0, total = 1, message, title } = {}) {
    ensure();
    if (toast.hidden) showProgress({ title });
    if (title) toast.querySelector('.lt-toast-title-text').textContent = title;
    if (message) toast.querySelector('.lt-toast-text').textContent = message;
    updateProgressBar(total ? done / total : 0);
  }

  function updateProgressBar(ratio) {
    const bar = toast.querySelector('.lt-bar > i');
    bar.style.width = `${Math.round(Math.max(0, Math.min(1, ratio)) * 100)}%`;
  }

  function hideProgress() {
    if (toast) toast.hidden = true;
  }

  NS.ui = {
    ensure,
    on,
    emit,
    notice,
    hideNotice,
    showBubble,
    hideBubble,
    isBubbleOpen,
    setTheme,
    bindOutside,
    place,
    getPosition,
    setPosition,
    isPlaced,
    resetPosition,
    showProgress,
    setProgress,
    hideProgress,
    escapeHtml,
  };
})();
