/**
 * content/main.js —— 页面侧主控：
 *   1) 划词翻译气泡（选中即译，自动识别语言）
 *   2) 整页翻译（替换原文 / 双语对照：在每段下方插入译文 / 悬停对照）
 *   3) 悬停对照翻译（鼠标停在段落上显示译文）
 *   4) 自动翻译（按域名白名单）
 *
 * 真正的模型调用全部交给 background（Service Worker）里的 lib/engine.js，
 * 内容脚本只负责「取文本 / 放译文 / 画 UI」。
 */
(function () {
  const NS = globalThis.__LOCAL_TRANSLATE__;
  if (!NS || NS.started) return;
  NS.started = true;

  const U = NS.util;
  const ui = NS.ui;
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

  /** 是否顶层 frame：只有顶层显示进度条 / 上报状态 / 自动翻译，子 frame 静默干活 */
  const IS_TOP = (() => {
    try {
      return window.top === window;
    } catch (err) {
      return false;
    }
  })();

  // 注意：DIALOG 不在跳过名单里（评审 A3）——模态弹窗里的正文也要翻，
  // 否则用户会觉得「页面没翻全」；弹窗内容交给动态跟进（MutationObserver）处理。
  const SKIP_TAGS = new Set([
    'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'TEXTAREA', 'INPUT', 'SELECT', 'OPTION', 'TITLE',
    'CODE', 'PRE', 'KBD', 'SAMP', 'VAR', 'SVG', 'MATH', 'CANVAS', 'IFRAME', 'OBJECT', 'EMBED',
    'VIDEO', 'AUDIO', 'MAP', 'AREA', 'HEAD', 'META', 'LINK', 'BASE', 'NOSCRIPT',
  ]);
  const BLOCK_TAGS = new Set([
    'P', 'DIV', 'SECTION', 'ARTICLE', 'ASIDE', 'HEADER', 'FOOTER', 'MAIN', 'NAV', 'FIGURE', 'FIGCAPTION',
    'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'LI', 'UL', 'OL', 'DL', 'DT', 'DD', 'TABLE', 'THEAD', 'TBODY',
    'TR', 'TD', 'TH', 'CAPTION', 'BLOCKQUOTE', 'PRE', 'ADDRESS', 'BUTTON', 'LABEL', 'SUMMARY', 'DETAILS',
    'FORM', 'FIELDSET', 'LEGEND', 'BODY', 'HTML', 'HGROUP', 'TIME', 'OUTPUT', 'OPTION', 'MENU', 'DIALOG',
  ]);
  const BATCH_SIZE = 20;

  /** 初始化之后被显式改过的设置项：迟到的「完整设置」不能把它们盖回去 */
  const settingsTouched = new Set();
  const settingsWaiters = [];

  const state = {
    settings: null,
    token: 0,
    sameLangSkipped: 0,
    phase: 'idle', // idle | working | done
    mode: 'replace', // replace | dual | hover
    nodes: new Map(), // TextNode -> {original, translated}（替换模式）
    dualItems: new Map(), // 块元素 -> { el, source }（双语对照模式插入的节点）
    lastSelection: null,
    sourceLang: 'auto',
    hoverBound: false,
    hoverNodes: null,
    observer: null,
    queue: new Set(),
    inflight: new Set(),
    lastError: '',
    dead: false, // 扩展被重载 / 更新后，这个脚本就哑了
  };

  /* ----------------------------- 与 background 通信 ----------------------------- */

  /** 扩展上下文是否已失效（重载/更新后，页面里的旧脚本会哑掉） */
  function isStale() {
    return state.dead || !U.extAlive();
  }

  function staleError() {
    const err = new Error(U.staleText());
    err.code = 'context-invalidated';
    return err;
  }

  function markDead() {
    if (state.dead) return;
    state.dead = true;
    state.phase = 'idle';
    state.token += 1;
    try {
      if (IS_TOP && ui.notice) ui.notice(U.staleText());
    } catch (err) {
      /* 忽略 */
    }
  }

  function normalizeErr(err) {
    // 只有「上下文真的没了」才把脚本标记失效（isStale 已含 runtime.id 检查）
    if (isStale() || U.isContextGone(err)) {
      markDead();
      return staleError();
    }
    if (U.isContextInvalidated(err)) {
      // 上下文还在 → 只是这一次消息通道断了（Service Worker 正在重启 /
      // 应答前被回收）。给一句可重试的人话，**绝不能 markDead**：否则后台
      // 抖一次，这一页的转写和翻译就永久停摆（必须刷新页面），表现就是
      // 「第一次能用、后面就不能用」。
      const e = err instanceof Error ? err : new Error(String((err && err.message) || err));
      e.code = 'backend-unreachable';
      e.message = msg('csBackendUnreachable','Background did not respond (it may be restarting). Please wait a moment and try again.');
      return e;
    }
    return err instanceof Error ? err : new Error(String((err && err.message) || err));
  }

  function sendBG(message) {
    return new Promise((resolve, reject) => {
      if (isStale()) {
        markDead();
        reject(staleError());
        return;
      }
      let settled = false;
      // 旧版 Chrome 在上下文失效后，sendMessage 的回调可能**永远不回来**。
      // 超时后主动探测一次：那时 runtime.id 通常已经消失，就能给出人话报错。
      const timer = setTimeout(() => {
        if (settled) return;
        if (!U.extAlive()) {
          settled = true;
          markDead();
          reject(staleError());
        }
      }, 10000);
      const finish = (fn, arg) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn(arg);
      };
      try {
        chrome.runtime.sendMessage(message, (res) => {
          try {
            const err = chrome.runtime.lastError;
            if (err) finish(reject, normalizeErr(new Error(err.message)));
            else finish(resolve, res);
          } catch (err) {
            finish(reject, normalizeErr(err));
          }
        });
      } catch (err) {
        finish(reject, normalizeErr(err));
      }
    });
  }

  const notifyBG = (type, payload) => sendBG({ type, payload }).catch(() => {});

  /* ----------------------------- 选中的文本 ----------------------------- */

  function selectedText() {
    const el = document.activeElement;
    const editable = el && (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT' || el.isContentEditable);
    if (editable && typeof el.selectionStart === 'number' && el.selectionEnd > el.selectionStart) {
      return String(el.value || '').slice(el.selectionStart, el.selectionEnd).trim();
    }
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed) return '';
    return sel.toString().trim();
  }

  /* ----------------------------- 划词气泡 ----------------------------- */

  let selectionRequest = 0;
  let nanoStreamPort = null; // 「✨ 大模型重译」流式端口（进行中才非空）

  function stopNanoStream() {
    const port = nanoStreamPort;
    nanoStreamPort = null;
    if (!port) return;
    try {
      port.postMessage({ type: 'abort' });
    } catch (err) {
      /* 端口可能已经断了 */
    }
    try {
      port.disconnect();
    } catch (err) {
      /* 忽略 */
    }
  }

  /**
   * 关闭划词气泡。必须顺带让在途请求作废：否则「还在转圈时按 Esc / 点空白处」
   * 这种关闭动作会被迟到的译文推翻 —— 气泡刚被关掉又自己弹回来。
   */
  function dismissBubble() {
    selectionRequest += 1;
    stopNanoStream();
    ui.hideBubble();
  }

  /**
   * 最近一次「页面内 mousedown」时的选区快照（在 document 捕获阶段拍下，
   * 早于浏览器改变选区的默认动作）。同一次点击的 mouseup 若发现选区原样未变，
   * 说明这不是新划词 —— 典型如点在按钮/链接/图片等不会折叠选区的元素上，
   * 或页面拦截了 mousedown 的默认折叠 —— 此时绝不能让 mouseup 把刚点掉的气泡又弹回来
   * （否则要等下一次点击才肯消失）。mouseDownInsideUi 则标记这次按下是否在气泡内，
   * 供 selectionchange 区分「在气泡里选译文」与「点页面空白取消选区」。
   */
  let mouseDownSelection = null;
  let mouseDownInsideUi = false;
  // 气泡内按下后的宽限期截止时刻：selectionchange 是异步排队的，可能在 mouseup
  // 清除 mouseDownInsideUi 之后才到达；期间到达的折叠事件多半是「点气泡」引起的
  // （锚点被折叠到 <html>），不能据此关掉气泡。页面内再次按下会立即取消宽限。
  let uiPressGraceUntil = 0;

  function selectionSnapshot() {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || !sel.toString()) return null;
    return { anchorNode: sel.anchorNode, anchorOffset: sel.anchorOffset, focusNode: sel.focusNode, focusOffset: sel.focusOffset };
  }

  function sameSelection(snap, sel) {
    return (
      snap &&
      sel.anchorNode === snap.anchorNode &&
      sel.anchorOffset === snap.anchorOffset &&
      sel.focusNode === snap.focusNode &&
      sel.focusOffset === snap.focusOffset
    );
  }

  async function translateSelection(text, rect, { showSource = true, context = '', engine } = {}) {
    if (!state.settings) return;
    const req = ++selectionRequest;
    const s = effectivePageSettings(state.settings);
    // engine 可由气泡「✨ 大模型重译」强制指定为 'nano'；缺省沿用设置（默认 'auto' = 小的翻译模型优先、Nano 兜底）
    const requestedEngine = engine || s.engine;
    const engineLabel = requestedEngine === 'nano' ? 'Gemini Nano' : requestedEngine === 'translator' ? msg('csEngineBuiltin','Built-in translation model') : msg('csEngineLocal','Local');
    state.lastSelection = { text, rect, showSource, context, engine: requestedEngine };
    ui.showBubble({
      rect,
      sourceText: text,
      translation: '',
      loading: true,
      showSource,
      sourceLang: 'auto',
      targetLang: s.targetLang,
      theme: s.theme,
      engineLabel,
    });
    try {
      const res = await sendBG({
        type: 'lt:translate',
        payload: {
          text,
          source: s.sourceLang || 'auto',
          target: s.targetLang,
          engine: requestedEngine,
          tone: s.tone,
          glossary: s.glossary,
          context,
        },
      });
      if (req !== selectionRequest) return;
      if (!res || res.ok === false) throw new Error((res && res.error) || msg('csTranslateFailed','Translation failed'));
      ui.showBubble({
        rect,
        translation: res.text,
        sourceText: text,
        showSource,
        sourceLang: res.sourceLang || 'auto',
        targetLang: res.targetLang || s.targetLang,
        engine: res.engine,
        engineLabel: res.engine === 'nano' ? 'Gemini Nano' : msg('csEngineBuiltin','Built-in translation model'),
        hint: res.fallbackFrom ? msg('csFallbackToNano','Built-in translation model unavailable, switched to Gemini Nano automatically') : '',
        loading: false,
      });
    } catch (err) {
      if (req !== selectionRequest) return;
      ui.showBubble({ rect, error: String((err && err.message) || err), loading: false, showSource, sourceText: text, engine: requestedEngine, engineLabel });
    }
  }

  /** 流式累积文本的轻量清理（与 engine 的 cleanModelOutput 口径一致的子集） */
  function cleanStreamText(raw) {
    let t = String(raw == null ? '' : raw).trim();
    const fence = t.match(/^```[a-zA-Z]*\n([\s\S]*?)\n?```$/);
    if (fence) t = fence[1].trim();
    return t.replace(/^(?:译文|翻译|translation|translated text)\s*[:：]\s*/i, '').trim();
  }

  /**
   * 气泡「✨ 大模型重译」：用 Gemini Nano 重译当前选区。
   * 短文本走现成的流式通道（lt-stream）边出字边显示，省掉「等整段生成完」的体感延迟；
   * 长文本（流式不分块、整段喂 Nano 风险大）与端口不可用时回退整段请求。
   */
  function retranslateNano() {
    const last = state.lastSelection;
    if (!last || !state.settings) return;
    const s = effectivePageSettings(state.settings);
    stopNanoStream();
    const unary = () =>
      translateSelection(last.text, last.rect, { showSource: last.showSource, context: last.context, engine: 'nano' });
    if (!last.text || last.text.length > 2000) {
      unary();
      return;
    }
    if (state.dead || !U.extAlive()) {
      if (!state.dead) markDead();
      return;
    }
    let port;
    try {
      port = chrome.runtime.connect({ name: 'lt-stream' });
    } catch (err) {
      if (U.isContextGone(err)) {
        markDead();
        return;
      }
      unary();
      return;
    }
    const req = ++selectionRequest;
    state.lastSelection = { text: last.text, rect: last.rect, showSource: last.showSource, context: last.context, engine: 'nano' };
    nanoStreamPort = port;
    const show = (text, extra = {}) =>
      ui.showBubble({
        rect: last.rect,
        sourceText: last.text,
        translation: text,
        showSource: last.showSource,
        engine: 'nano',
        engineLabel: 'Gemini Nano',
        sourceLang: 'auto',
        targetLang: s.targetLang,
        theme: s.theme,
        ...extra,
      });
    port.onMessage.addListener((m) => {
      if (req !== selectionRequest || !m) return;
      if (m.type === 'chunk') {
        show(cleanStreamText(m.text || ''), { loading: true });
      } else if (m.type === 'download') {
        show('', {
          loading: true,
          stateText: `${msg('csLocalModelTranslating', 'Translating with local model…')} ${Math.round((m.progress || 0) * 100)}%`,
        });
      } else if (m.type === 'done') {
        stopNanoStream();
        show(cleanStreamText(m.text || ''), { loading: false });
      } else if (m.type === 'error') {
        stopNanoStream();
        ui.showBubble({
          rect: last.rect,
          error: m.error || msg('csTranslateFailed', 'Translation failed'),
          loading: false,
          showSource: last.showSource,
          sourceText: last.text,
          engine: 'nano',
          engineLabel: 'Gemini Nano',
        });
      }
    });
    port.onDisconnect.addListener(() => {
      try {
        void chrome.runtime.lastError;
      } catch (err) {
        /* 忽略 */
      }
      if (nanoStreamPort === port) nanoStreamPort = null;
    });
    show('', { loading: true });
    try {
      port.postMessage({
        type: 'start',
        text: last.text,
        source: s.sourceLang || 'auto',
        target: s.targetLang,
        engine: 'nano',
        tone: s.tone,
        glossary: s.glossary,
        context: last.context || '',
      });
    } catch (err) {
      stopNanoStream();
      unary();
    }
  }

  async function explainText(text, rect) {
    if (!state.settings) return;
    const s = state.settings;
    ui.showBubble({
      rect,
      sourceText: text,
      translation: '',
      loading: true,
      showSource: true,
      targetLang: s.targetLang,
      theme: s.theme,
      engineLabel: 'Gemini Nano',
    });
    try {
      const res = await sendBG({ type: 'lt:explain', payload: { text, lang: s.uiLang } });
      if (!res || res.ok === false) throw new Error((res && res.error) || msg('csExplainFailed','Explanation failed'));
      ui.showBubble({ rect, translation: res.text, sourceText: text, loading: false, showSource: true, engine: 'nano', engineLabel: 'Gemini Nano' });
    } catch (err) {
      ui.showBubble({ rect, error: String((err && err.message) || err), loading: false, showSource: true, sourceText: text });
    }
  }

  function onMouseUp(e) {
    if (e && e.target && e.target.closest && e.target.closest('[data-lt-ui]')) {
      mouseDownSelection = null;
      mouseDownInsideUi = false;
      uiPressGraceUntil = Date.now() + 600;
      return;
    }
    mouseDownInsideUi = false;
    const downSnap = mouseDownSelection;
    mouseDownSelection = null;
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed) {
      // 选区已清空（点空白处时浏览器已把它折叠）→ 气泡失去锚点，第一次点击就收起。
      // 正常路径上 mousedown 的 bindOutside 已先收起，这里兜底：页面在更外层
      // （window 捕获）拦掉 mousedown 传播、或选区被页面脚本清掉时同样适用。
      if (ui.isBubbleOpen()) dismissBubble();
      return;
    }
    // 同一次点击内选区纹丝未动（点在按钮/图片等不折叠选区的元素上）不是新划词：
    // mousedown 已按「点气泡外」收起气泡，mouseup 不许把它再弹回来。
    // 只对真实 mouseup 生效；dblclick / 键盘入口（Shift+方向键）的事件类型不同，不受影响。
    if (e && e.type === 'mouseup' && downSnap && sameSelection(downSnap, sel)) {
      if (ui.isBubbleOpen()) dismissBubble();
      return;
    }
    const anchorEl = sel.anchorNode && (sel.anchorNode.nodeType === 1 ? sel.anchorNode : sel.anchorNode.parentElement);
    if (anchorEl && (anchorEl.isContentEditable || anchorEl.closest('input, textarea'))) return;
    const text = selectedText();
    if (!text || text.length > 8000 || !U.looksTranslatable(text)) return;
    let rect = null;
    try {
      rect = sel.getRangeAt(0).getBoundingClientRect();
    } catch (err) {
      rect = null;
    }

    // 若设置已就绪，直接检查开关；若尚未就绪（页面刚加载即划词），等待后再翻译
    if (state.settings) {
      if (!state.settings.showBubble) return;
      translateSelection(text, rect);
    } else {
      const snapRect = rect; // 提前捕获选区位置，等待期间选区可能消失
      whenSettingsReady(4000).then((s) => {
        if (!s || !s.showBubble) return;
        translateSelection(text, snapRect);
      });
    }
  }

  /* ----------------------------- 整页翻译 ----------------------------- */

  function isVisible(el) {
    try {
      if (!el.getClientRects || el.getClientRects().length === 0) return false;
      const cs = getComputedStyle(el);
      return cs.visibility !== 'hidden' && cs.display !== 'none' && cs.opacity !== '0';
    } catch (err) {
      return true;
    }
  }

  function acceptTextNode(node) {
    if (state.nodes.has(node)) return false;
    const raw = node.nodeValue;
    if (!raw || !raw.trim()) return false;
    const text = raw.trim();
    const el = node.parentElement;
    if (!el) return false;
    if (SKIP_TAGS.has(el.tagName)) return false;
    if (el.isContentEditable) return false;
    if (inChromeUI(el)) return false; // 导航/页脚/Cookie 横幅等界面区域不翻（评审 D1）
    if (el.closest('[data-lt-skip], [data-lt-dual], [data-lt-ui], [translate="no"], .notranslate, code, pre, kbd, samp, [aria-hidden="true"]')) return false;
    if (text.length > 4000) return false;
    if (!U.looksTranslatable(text)) return false;
    if (!isVisible(el)) return false;
    return true;
  }

  /* ---------------------- 只翻正文：界面铬件判定（评审 D1） ---------------------- */

  /** ARIA 地标：语义上就是界面铬件 */
  const CHROME_UI_ROLES = new Set(['banner', 'navigation', 'contentinfo', 'complementary', 'search']);
  /** class/id 里无歧义的铬件词（cookie 弹窗、面包屑、侧栏）。不含 header/footer/banner/menu——
   *  「entry-header」「hero-banner」这类内容区域命名太常见，误伤正文。 */
  const CHROME_UI_NAMES = /(cookie|consent|gdpr|breadcrumb|sidebar|navbar|navigation)/i;

  /**
   * 判断一个元素是否处在「界面铬件」区域：导航、页眉页脚、侧栏、Cookie 横幅等。
   * 这些文字翻译了只会添乱（按钮文案被换、导航变长），默认整片跳过（skipChromeUI 设置可关）。
   *
   * 判定走祖先链，且 **<main>/<article> 是正文边界**：先碰到它们就停止 ——
   * 文章内部的 <header>（标题区）、<aside>（脚注）、<nav>（相关文章）都是正文的一部分，
   * 只有「页面级」的铬件才跳。避免把博客标题、产品特性列表误伤。
   */
  function inChromeUI(el) {
    const s = state.settings;
    if (s && s.skipChromeUI === false) return false; // 设置里明确关闭
    for (let n = el; n && n !== document.body; n = n.parentElement) {
      if (n.nodeType !== 1) continue;
      const tag = n.tagName;
      if (tag === 'NAV' || tag === 'HEADER' || tag === 'FOOTER' || tag === 'ASIDE') {
        // 这个铬件标签**自己**是否被 main/article 包着：包着就是正文的一部分
        // （文章标题区 <article><header>、脚注 <aside>、相关文章 <nav> 都不跳）。
        // 注意必须用 closest 检查它自己的祖先，而不是靠沿途顺序 —— 自底向上走时
        // 内层 <header> 比外层 <article> 先被碰到。
        if (n.closest && n.closest('main, article')) continue;
        return true;
      }
      // 正文边界：进了 main/article 就不再算铬件（哪怕外层还有 header/footer）
      if (tag === 'MAIN' || tag === 'ARTICLE') return false;
      const role = n.getAttribute && n.getAttribute('role');
      if (role && CHROME_UI_ROLES.has(role)) return true;
      // class 可能是 SVG 动画的 SVGAnimatedString：只有 string 才拿来匹配
      const cls = typeof n.className === 'string' ? n.className : '';
      const name = `${cls} ${n.id || ''}`;
      if (name && CHROME_UI_NAMES.test(name)) return true;
    }
    return false;
  }

  function collectTextNodes(root = document.body, limit = 4000) {
    const out = [];
    if (!root) return out;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode: (node) => (acceptTextNode(node) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT),
    });
    while (walker.nextNode() && out.length < limit) out.push(walker.currentNode);
    return out;
  }

  /**
   * 找到文本节点所属的「块」。
   * 最多向上走到 BODY 为止（BODY/HTML 自身永远不当块返回）：正文之外的散落内联文字
   * 返回 null，由调用方各自兜底 —— 旧版会在这里返回 BODY，双语模式下译文被
   * appendChild 到整个页面最末尾，与原文相距十万八千里（评审 A2）。
   */
  function blockOf(node) {
    let el = node.parentElement;
    while (el && el !== document.body && !BLOCK_TAGS.has(el.tagName)) el = el.parentElement;
    if (!el || el === document.body || el === document.documentElement) return null;
    return el;
  }

  function buildItems(nodes) {
    const byBlock = new Map();
    for (const node of nodes) {
      // blockOf 不再返回 BODY：正文之外的散落内联文字按直接父元素兜底（仍是内联元素也无妨，
      // 替换模式只是换文本节点，不需要块级位置）
      const b = blockOf(node) || node.parentElement;
      if (!b || b === document.body || b === document.documentElement) continue;
      const arr = byBlock.get(b);
      if (arr) arr.push(node);
      else byBlock.set(b, [node]);
    }
    const items = [];
    for (const [block, list] of byBlock) {
      const multi = list.length > 1;
      let blockText = '';
      if (multi) {
        blockText = String(block.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 400);
      }
      for (const node of list) items.push({ node, text: node.nodeValue, context: multi ? blockText : '' });
    }
    return items;
  }

  /**
   * 批内去重（评审 B3）：导航/模板文案在同一个页面里会反复出现（「Home」「Read more」…），
   * 同一批次里它们会各发一次翻译请求。这里按「文本 + 上下文」去重，只把唯一项发给后台，
   * 应答回来后再按映射展开回原位置。和缓存互补：缓存省「下一次」，去重省「这一次」。
   * key 带上 context：同一段文字在不同块上下文里的合理译法可能不同，不能跨上下文复用。
   */
  function dedupeSlice(slice) {
    const map = new Map(); // key -> 唯一项的下标
    const uniq = [];
    const slots = []; // 每个 slice 项 -> 对应唯一项的下标
    for (const it of slice) {
      const key = `${it.text}\u0000${it.context || ''}`;
      let idx = map.get(key);
      if (idx === undefined) {
        idx = uniq.length;
        map.set(key, idx);
        uniq.push(it);
      }
      slots.push(idx);
    }
    return {
      items: uniq.map((it) => ({ text: it.text, context: it.context })),
      /** 把按唯一项返回的 results 展开回 slice.length 长度（无结果的位置是 undefined） */
      expand(results) {
        return slots.map((ui) => (results ? results[ui] : undefined));
      },
    };
  }

  /* --------------------------- 双语对照（段落下插译文） --------------------------- */

/** 这些标签是 UI 铬件，且内容模型只允许短语内容 —— 双语模式整体跳过，不往里面塞块级 div（评审 A1） */
const DUAL_SKIP_TAGS = new Set(['BUTTON', 'LABEL', 'SUMMARY', 'OUTPUT', 'SELECT', 'OPTION', 'NAV']);

/** 有些块不能在外面插兄弟元素（表格单元格、列表项等），这些改成「插到块里面」 */
const INSERT_INSIDE = new Set([
  'TD', 'TH', 'LI', 'DT', 'DD', 'CAPTION', 'FIGCAPTION', 'LEGEND',
  'BLOCKQUOTE', 'ADDRESS', 'TIME',
]);

/**
 * 把一个块里的若干文本节点拼成一段原文。
 * 直接拼 node.nodeValue 再折叠空白 = 原文本身（跳过的节点自然被排除），
 * 双语对照时整块一起翻译，段落上下文更完整、译文读起来也更连贯。
 */
function blockSourceText(list) {
  let out = '';
  for (const node of list) out += node.nodeValue || '';
  return out.replace(/\s+/g, ' ').trim();
}

/** 按块分组：一个块 → 一条待翻译项 */
function buildBlockItems(nodes) {
  const byBlock = new Map();
  for (const node of nodes) {
    if (node.nodeType !== 3) continue;
    const block = blockOf(node);
    if (!block) continue; // BODY 直属的散落文字不做双语插入（没有安全的插入位置，评审 A2）
    if (DUAL_SKIP_TAGS.has(block.tagName)) continue; // 按钮等 UI 铬件不插译文（评审 A1）
    if (state.dualItems.has(block)) continue; // 已经有译文的块，别重复插
    const arr = byBlock.get(block);
    if (arr) arr.push(node);
    else byBlock.set(block, [node]);
  }
  const items = [];
  for (const [block, list] of byBlock) {
    const text = blockSourceText(list);
    if (!text || text.length > 4000) continue;
    items.push({ block, nodes: list, text, context: '' });
  }
  return items;
}

/** 建一个「译文块」元素 */
function makeDualElement(text) {
  const el = document.createElement('div');
  el.className = 'lt-dual-translation';
  el.setAttribute('data-lt-dual', '1');
  el.setAttribute('dir', 'auto');
  const s = state.settings;
  if (s && s.targetLang) {
    try {
      el.setAttribute('lang', U.normalizeCode(s.targetLang));
    } catch (err) {
      /* 忽略 */
    }
  }
  el.textContent = text;
  return el;
}

/**
 * 把元素插到块内最后一个「真实子节点」之后（跳过我们插入的译文块，以及末尾隐藏的 script 等）。
 * 返回 false 表示块里没有可锚定的子节点。
 */
function appendAfterLastContentChild(block, el) {
  let anchor = null;
  for (const child of block.childNodes) {
    if (child.nodeType === 1 && (child.hasAttribute('data-lt-dual') || child.classList.contains('lt-dual-translation'))) continue;
    anchor = child;
  }
  if (!anchor) return false;
  try {
    anchor.after(el);
    return true;
  } catch (err) {
    return false;
  }
}

/**
 * 把译文插到原文段落下方（原文一个字符都不动）。
 * 返回 true 表示插上了/更新了。
 */
function applyDual(item, translated) {
  const block = item && item.block;
  if (!block || !block.isConnected) return false;
  if (typeof translated !== 'string') return false;
  const text = translated.trim();
  if (!text || text === String(item.text || '').trim()) return false;

  const exist = state.dualItems.get(block);
  if (exist && exist.el && exist.el.isConnected) {
    if (exist.el.textContent !== text) exist.el.textContent = text;
    exist.source = item.text || '';
    return true;
  }

  const el = makeDualElement(text);
  try {
    if (INSERT_INSIDE.has(block.tagName)) {
      // 单元格/列表项这类块没法在外部插兄弟元素：塞到自己内部末尾。
      // 末尾可能挂着 script/template 这类不可见节点，所以优先锚定在最后一个真实子节点之后。
      if (!appendAfterLastContentChild(block, el)) block.appendChild(el);
    } else {
      block.insertAdjacentElement('afterend', el);
    }
  } catch (err) {
    return false;
  }
  state.dualItems.set(block, { el, source: item.text || '' });
  return true;
}

/** 移除所有插入的译文（还原原文） */
function clearDual() {
  for (const [, entry] of state.dualItems) {
    try {
      if (entry && entry.el && entry.el.parentNode) entry.el.parentNode.removeChild(entry.el);
    } catch (err) {
      /* 节点可能已经随页面一起没了 */
    }
  }
  state.dualItems.clear();
}

async function samplePageText() {
    try {
      const t = document.body ? document.body.innerText || '' : '';
      return t.replace(/\s+/g, ' ').trim().slice(0, 1200);
    } catch (err) {
      return '';
    }
  }

  async function startPageTranslation({ mode = '' } = {}) {
    if (!state.settings) await whenSettingsReady();
    const base = state.settings;
    if (!base) return { ok: false, error: msg('csSettingsNotLoaded','Settings not loaded yet') };
    if (isStale()) {
      markDead();
      return { ok: false, error: U.staleText(), code: 'context-invalidated' };
    }

    // 清理上一次的结果（restoreAll 会让旧的 token 失效，所以必须先清理再取 token）
    restoreAll({ silent: true });
    const token = ++state.token;
    const s = effectivePageSettings(base);
    const want = mode || s.displayMode || 'replace';
    const useHover = want === 'hover';
    const useDual = want === 'dual';
    state.mode = useHover ? 'hover' : useDual ? 'dual' : 'replace';
    state.phase = 'working';
    state.lastError = '';

    if (IS_TOP) {
      ui.showProgress({ title: msg('csTranslatingLocal','Translating with local model…') });
      ui.setProgress({ done: 0, total: 1, message: msg('csDetectingPageLang','Detecting page language…') });
    }
    try {
      document.documentElement.setAttribute('data-lt-active', '1');
    } catch (err) {
      /* 忽略 */
    }

    try {
      const sample = await samplePageText();
      let source = s.sourceLang;
      if (source === 'auto' || !source) {
        const det = await sendBG({ type: 'lt:detect', payload: { text: sample || document.title } });
        source = (det && det.language) || U.roughScript(sample) || 'en';
      }
      state.sourceLang = source;

      if (U.normalizeCode(source) === U.normalizeCode(s.targetLang)) {
        if (IS_TOP) {
          ui.setProgress({ done: 1, total: 1, message: msg('csPageAlreadyTarget','Page is already in “{lang}”, no translation needed').replace('{lang}', U.langLabel(s.targetLang)) });
          setTimeout(ui.hideProgress, 2600);
        }
        state.phase = 'idle';
        return { ok: true, skipped: 'same-language' };
      }

      let nodes = collectTextNodes(document.body, s.maxNodes || 3000);
      // 混合语言页面：已是目标语言的段落直接跳过（评审 A6），否则中文页里夹的英文、
      // 外语页里夹的中文评论都会被再翻一遍，又费算力又是噪音。
      if (s.skipSameLang !== false) {
        const total0 = nodes.length;
        nodes = nodes.filter((n) => !U.isSameLang(n.nodeValue || '', s.targetLang));
        state.sameLangSkipped = total0 - nodes.length;
      } else {
        state.sameLangSkipped = 0;
      }
      if (!nodes.length) {
        if (IS_TOP) {
          ui.setProgress({ done: 1, total: 1, message: msg('csNoTranslatableText','No translatable text found') });
          setTimeout(ui.hideProgress, 2600);
        }
        state.phase = 'idle';
        return { ok: true, skipped: 'no-text' };
      }

      if (useHover) {
        state.hoverNodes = nodes;
        enableHoverMode();
        if (IS_TOP) {
          const skipNote = state.sameLangSkipped ? msg('csSkippedTargetLang',' (skipped {n} paragraphs already in target language)').replace('{n}', String(state.sameLangSkipped)) : '';
          ui.setProgress({ done: 1, total: 1, message: msg('csHoverModeHint','Hover mode: move the cursor over a paragraph to see its translation{skip}').replace('{skip}', skipNote) });
          setTimeout(ui.hideProgress, 3200);
          notifyBG('lt:done', { url: location.href, sourceLang: source, target: s.targetLang, nodes: nodes.length, mode: 'hover' });
        }
        state.phase = 'done';
        return { ok: true, mode: 'hover', nodes: nodes.length };
      }

      // 组装待翻译项：
      //   替换模式 → 每个文本节点一条（保持原有 DOM 结构）
      //   双语对照 → 每个段落一条，译文整段插到段落下方
      const items = useDual ? buildBlockItems(nodes) : buildItems(nodes);
      // 视口优先（评审 B1）：先翻用户眼前的段落 —— 进度条上能看到译文很快出现，
      // 而不是按 DOM 顺序从页头开始慢慢爬。挂在 item 上的 rect 供排序用。
      for (const it of items) {
        const anchor = it.node ? it.node.parentElement : it.block || null;
        try {
          const r = anchor ? anchor.getBoundingClientRect() : null;
          it.rect = r ? { top: r.top, bottom: r.bottom } : null;
        } catch (err) {
          it.rect = null;
        }
      }
      const sorted = U.sortByViewport(items, { viewportTop: 0, viewportBottom: window.innerHeight });
      const applyOne = useDual ? applyDual : (it, text) => applyTranslation(it.node, text);
      const total = sorted.length;
      if (!sorted.length) {
        if (IS_TOP) {
          ui.setProgress({ done: 1, total: 1, message: msg('csNoTranslatableParagraphs','No translatable paragraphs found') });
          setTimeout(ui.hideProgress, 2600);
        }
        state.phase = 'done';
        return { ok: true, skipped: 'no-text' };
      }
      let done = 0;
      let failed = 0;
      const skipNote = state.sameLangSkipped ? msg('csSkippedTargetLangShort','skipped {n} paragraphs already in target language').replace('{n}', String(state.sameLangSkipped)) : '';
      if (IS_TOP) ui.setProgress({ done: 0, total, message: msg('csTotalFirstScreen','{total} paragraphs total{skip}, translating current screen first…').replace('{total}', String(total)).replace('{skip}', skipNote) });

      for (let i = 0; i < sorted.length; i += BATCH_SIZE) {
        if (token !== state.token) return { ok: false, error: msg('csBatchAborted','aborted') };
        const slice = sorted.slice(i, i + BATCH_SIZE);
        let res = null;
        let fatal = '';
        let dedup = null;
        try {
          dedup = dedupeSlice(slice);
          res = await sendBG({
            type: 'lt:translateBatch',
            payload: {
              items: dedup.items,
              options: {
                source,
                target: s.targetLang,
                engine: s.engine,
                tone: s.tone,
                glossary: s.glossary,
              },
            },
          });
        } catch (err) {
          res = null;
          // 后台断开 / 上下文失效等原因必须留下来，否则用户只看到「失败 N 段」
          fatal = normalizeErr(err).message;
        }
        if (token !== state.token) return { ok: false, error: msg('csBatchAborted','aborted') };
        // 整批请求都没有应答（不是个别段落失败）：立刻停手，别对剩下的每一批
        // 重复失败——并把原因报给用户。
        if (!res || res.ok === false) {
          state.lastError = fatal || (res && res.error) || msg('csBackgroundNoResponse','Background did not respond');
          failed += total - done;
          done = total;
          break;
        }
        const results = dedup.expand((res && res.results) || []);
        slice.forEach((it, idx) => {
          const r = results[idx];
          if (r && r.text) {
            if (!applyOne(it, r.text)) failed += 1;
          } else {
            failed += 1;
            if (r && r.error) state.lastError = r.error;
          }
        });
        done += slice.length;
        if (IS_TOP) ui.setProgress({ done, total, message: msg('csProgressTranslated','Translated {done}/{total} paragraphs{failed}').replace('{done}', String(done)).replace('{total}', String(total)).replace('{failed}', failed ? msg('csProgressFailedPart',' ({failed} failed)').replace('{failed}', String(failed)) : '') });
      }

      state.phase = 'done';
      const doneMsg = failed
        ? msg('csProgressDoneWithFailures','Done: {ok} succeeded, {failed} failed{err}').replace('{ok}', String(done - failed)).replace('{failed}', String(failed)).replace('{err}', state.lastError ? msg('csProgressErrorPart','（{err}）').replace('{err}', state.lastError) : '')
        : msg('csProgressDone','Done: translated {done} paragraphs{skipped}').replace('{done}', String(done)).replace('{skipped}', state.sameLangSkipped ? msg('csProgressSkippedPart',', skipped {n}').replace('{n}', String(state.sameLangSkipped)) : '');
      if (IS_TOP) {
        ui.setProgress({ done: total, total, message: doneMsg });
        setTimeout(() => ui.hideProgress(), 3200);
        notifyBG('lt:done', {
          url: location.href,
          sourceLang: source,
          target: s.targetLang,
          nodes: done,
          failed,
          mode: state.mode,
        });
      }
      startWatcher();
      return { ok: true, mode: state.mode, nodes: done, failed };
    } catch (err) {
      state.phase = 'idle';
      const norm = normalizeErr(err);
      const errMsg = norm.message;
      state.lastError = errMsg;
      if (IS_TOP) {
        ui.setProgress({ done: 0, total: 1, message: msg('csPageTranslateFailed','Translation failed: {err}').replace('{err}', errMsg) });
        setTimeout(() => ui.hideProgress(), 6000);
      }
      return { ok: false, error: errMsg, code: norm.code };
    } finally {
      if (state.phase !== 'working') ui.hideProgress();
    }
  }

  /**
   * 替换模式：把译文写进文本节点。
   * 返回值必须明确 —— 调用方用 `if (!applyOne(...)) failed += 1` 统计失败数，
   * 返回 undefined 会让每一段都算成「失败」（曾经真的这样报：「成功 0 段，失败 3 段」）。
   */
  function applyTranslation(node, translated) {
    if (!node || typeof translated !== 'string') return false;
    const original = node.nodeValue;
    if (!original || translated.trim() === original.trim()) return false;
    state.nodes.set(node, { original, translated });
    node.nodeValue = translated;
    if (node.parentElement) node.parentElement.setAttribute('data-lt-translated', '');
    return true;
  }

  function restoreAll({ silent = false } = {}) {
    state.token += 1;
    for (const [node, saved] of state.nodes) {
      try {
        node.nodeValue = saved.original;
        if (node.parentElement) node.parentElement.removeAttribute('data-lt-translated');
      } catch (err) {
        /* 节点可能已被移除 */
      }
    }
    state.nodes.clear();
    clearDual(); // 双语对照模式插入的译文块
    state.queue.clear();
    if (state.observer) {
      state.observer.disconnect();
      state.observer = null;
    }
    if (state.hoverBound) {
      document.removeEventListener('mouseover', onHover, true);
      state.hoverBound = false;
      state.hoverNodes = null;
      hoverLast = null;
    }
    state.phase = 'idle';
    state.mode = 'replace';
    try {
      document.documentElement.removeAttribute('data-lt-active');
    } catch (err) {
      /* 忽略 */
    }
    if (!silent) {
      ui.hideProgress();
      dismissBubble();
    }
    return true;
  }

  /* ----------------------------- 悬停对照 ----------------------------- */

  let hoverLastRun = 0;
  let hoverLast = null;

  function onHover(e) {
    if (state.mode !== 'hover') return;
    const now = performance.now();
    if (now - hoverLastRun < 180) return; // 简单节流：快速划过时不反复请求
    const target = e.target;
    if (!(target instanceof Element)) return;
    if (target.closest('[data-lt-ui], [data-lt-dual]') || target.isContentEditable) return;
    let el = target;
    while (el && el !== document.body && !BLOCK_TAGS.has(el.tagName)) el = el.parentElement;
    if (!el || el === hoverLast) return;
    const text = String(el.innerText || '').replace(/\s+/g, ' ').trim();
    if (!text || text.length > 1200 || !U.looksTranslatable(text)) return;
    hoverLast = el;
    hoverLastRun = now;
    translateSelection(text, el.getBoundingClientRect(), { showSource: false });
  }

  function enableHoverMode() {
    if (state.hoverBound) return;
    state.hoverBound = true;
    document.addEventListener('mouseover', onHover, true);
  }

  /* ----------------------------- 动态内容跟进 ----------------------------- */

  const scheduleFollow = U.debounce(() => followQueue(), 900);

  function startWatcher() {
    if (state.observer || !document.body) return;
    state.observer = new MutationObserver((records) => {
      if (state.phase !== 'done') return;
      for (const record of records) {
        for (const node of record.addedNodes) {
          if (node.nodeType !== 1) continue;
          // 我们自己插进去的译文块 / 气泡，不要当成新内容再翻一遍
          if (node.hasAttribute && node.hasAttribute('data-lt-dual')) continue;
          if (node.matches && node.matches('[data-lt-ui], [data-lt-dual]')) continue;
          state.queue.add(node);
        }
      }
      if (state.queue.size) scheduleFollow();
    });
    state.observer.observe(document.body, { childList: true, subtree: true });
  }

  async function followQueue() {
    const s = state.settings;
    if (!s || state.phase !== 'done' || !state.mode || state.mode === 'hover') return;
    const roots = [...state.queue];
    state.queue.clear();
    if (!roots.length) return;
    const token = state.token;
    const nodes = [];
    for (const root of roots) {
      if (!root.isConnected) continue;
      nodes.push(...collectTextNodes(root, 400));
    }
    if (!nodes.length) return;
    const useDual = state.mode === 'dual';
    const items = useDual ? buildBlockItems(nodes) : buildItems(nodes);
    const applyOne = useDual ? applyDual : (it, text) => applyTranslation(it.node, text);
    if (!items.length) return;
    for (let i = 0; i < items.length; i += BATCH_SIZE) {
      if (token !== state.token) return;
      const slice = items.slice(i, i + BATCH_SIZE);
      const dedup = dedupeSlice(slice);
      let res = null;
      try {
        res = await sendBG({
          type: 'lt:translateBatch',
          payload: {
            items: dedup.items,
            options: { source: state.sourceLang, target: s.targetLang, engine: s.engine, tone: s.tone, glossary: s.glossary },
          },
        });
      } catch (err) {
        return;
      }
      if (token !== state.token) return;
      const results = dedup.expand((res && res.results) || []);
      slice.forEach((it, idx) => {
        const r = results[idx];
        if (r && r.text) applyOne(it, r.text);
      });
    }
  }

  /* ----------------------------- 设置 & 生命周期 ----------------------------- */

  /**
   * 设置合并。两个容易踩的点（都是真出现过的 bug）：
   *   1. 后台广播的可能只是**一小段补丁**（例如只改了显示方式），整体替换会把
   *      sourceLang / maxNodes / concurrency 一起变成 undefined → 必须合并。
   *   2. 页面刚打开时我们会异步向后台要一次「完整设置」，它可能**很晚才回来**，
   *      把用户此刻刚改过的显式设置又盖回旧值 → 迟到的基线不覆盖显式改动。
   */
  function applySettings(settings, opts = {}) {
    if (!settings) return;
    const baseline = !!opts.baseline;
    const merged = { ...(state.settings || {}) };
    for (const [key, value] of Object.entries(settings)) {
      if (baseline && settingsTouched.has(key) && key in merged) continue;
      merged[key] = value;
    }
    state.settings = merged;
    if (!baseline) for (const key of Object.keys(settings)) settingsTouched.add(key);
    markSettingsReady();
    if (merged.theme) ui.setTheme(merged.theme);
    const pref = currentSitePref();
    const canAuto = merged.autoTranslate || (pref && pref.autoTranslate === true);
    if (canAuto && state.phase === 'idle' && !state.autoDone) {
      state.autoDone = true;
      maybeAutoTranslate();
    }
  }

  /** 用户动作可能在设置送达之前就发生 → 等一小会儿，别把「尚未加载设置」丢给用户 */
  function whenSettingsReady(timeoutMs = 4000) {
    if (state.settings) return Promise.resolve(state.settings);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        markSettingsReady();
        resolve(state.settings);
      }, timeoutMs);
      settingsWaiters.push(() => {
        clearTimeout(timer);
        resolve(state.settings);
      });
    });
  }

  function markSettingsReady() {
    if (!settingsWaiters.length) return;
    const waiters = settingsWaiters.splice(0, settingsWaiters.length);
    for (const fn of waiters) {
      try {
        fn();
      } catch (err) {}
    }
  }

  function getStatus() {
    return {
      phase: state.phase,
      mode: state.mode,
      translated: state.mode === 'dual' ? state.dualItems.size : state.nodes.size,
      sourceLang: state.sourceLang,
      url: location.href,
      error: state.lastError,
    };
  }

  function currentSitePref() {
    const host = U.hostOf(location.href);
    return host && state.settings && state.settings.sitePrefs ? state.settings.sitePrefs[host] || null : null;
  }

  function effectivePageSettings(base = state.settings) {
    const s = base || {};
    const pref = currentSitePref();
    if (!pref) return s;
    const out = { ...s };
    if (pref.targetLang) out.targetLang = pref.targetLang;
    if (pref.sourceLang) out.sourceLang = pref.sourceLang;
    if (pref.displayMode) out.displayMode = pref.displayMode;
    return out;
  }

  async function maybeAutoTranslate() {
    const base = state.settings;
    if (!base || !IS_TOP) return; // 子 frame 不自动翻译（避免广告/小挂件被翻）
    const host = U.hostOf(location.href);
    const pref = currentSitePref();
    if (pref && pref.neverTranslate) return;
    if (U.matchSite(host, base.neverSites)) return;

    const siteAuto = pref && pref.autoTranslate === true;
    const globalAuto = !!base.autoTranslate;
    if (!globalAuto && !siteAuto) return;

    if (!siteAuto && globalAuto && base.autoTranslateSites && base.autoTranslateSites.length && !U.matchSite(host, base.autoTranslateSites)) return;

    const s = effectivePageSettings(base);
    const docLang = U.normalizeCode(document.documentElement.lang || '');
    if (docLang && docLang === U.normalizeCode(s.targetLang)) return;
    const sample = await samplePageText();
    if (sample.length < (base.minAutoChars || 300)) return;
    const rough = U.roughScript(sample);
    if (rough && U.normalizeCode(rough) === U.normalizeCode(s.targetLang)) return;
    await U.sleep(600);
    startPageTranslation({ mode: s.displayMode });
  }

  function onMessage(request, sender, sendResponse) {
    if (state.dead) return false;
    if (!U.extAlive()) {
      markDead();
      return false;
    }
    if (!request || typeof request.type !== 'string') return false;
    switch (request.type) {
      case 'lt:ping':
        if (!IS_TOP) return false; // 顶层作答
        sendResponse({ ok: true, ...getStatus(), isTop: true });
        return false;
      case 'lt:status':
        if (!IS_TOP) return false;
        sendResponse({ ok: true, ...getStatus(), isTop: true });
        return false;
      case 'lt:translate-page':
        startPageTranslation(request.payload || {}).then((r) => sendResponse(r), (e) => sendResponse({ ok: false, error: String(e) }));
        return true;
      case 'lt:restore-page':
        restoreAll({});
        sendResponse({ ok: true });
        return false;
      case 'lt:get-selection': {
        const text = selectedText();
        // 广播到所有 frame：没选区的子 frame 不抢答，让真正有选区的那一帧回复
        if (!text && !IS_TOP) return false;
        sendResponse({ ok: true, text });
        return false;
      }
      case 'lt:translate-selection': {
        const text = (request.payload && request.payload.text) || selectedText();
        if (!text) {
          if (!IS_TOP) return false; // 交给有选区的 frame
          sendResponse({ ok: false, error: msg('csNoSelectedText','No selected text') });
          return false;
        }
        let rect = null;
        try {
          const sel = window.getSelection();
          if (sel && !sel.isCollapsed) rect = sel.getRangeAt(0).getBoundingClientRect();
        } catch (err) {
          rect = null;
        }
        translateSelection(text, rect).then(() => sendResponse({ ok: true }), (e) => sendResponse({ ok: false, error: String(e) }));
        return true;
      }
      case 'lt:explain-selection': {
        const text = (request.payload && request.payload.text) || selectedText();
        if (!text) {
          if (!IS_TOP) return false; // 交给有选区的 frame
          sendResponse({ ok: false, error: msg('csNoSelectedText','No selected text') });
          return false;
        }
        explainText(text, null).then(() => sendResponse({ ok: true }), (e) => sendResponse({ ok: false, error: String(e) }));
        return true;
      }
      case 'lt:settings-changed':
        applySettings(request.payload);
        sendResponse({ ok: true });
        return false;
      default:
        return false;
    }
  }

  function init() {
    ui.ensure();
    // 最后一道防线：拦截漏网的「上下文失效」未捕获异常，不再刷英文报错。
    U.installStaleGuard && U.installStaleGuard(markDead);
    ui.on('stop', () => {
      state.token += 1;
      state.phase = 'idle';
      ui.hideProgress();
    });
    ui.on('restore', () => {
      restoreAll({});
      setTimeout(() => ui.hideProgress(), 100);
    });
    ui.on('retry', () => {
      const last = state.lastSelection;
      if (last) translateSelection(last.text, last.rect, { showSource: last.showSource, context: last.context, engine: last.engine });
    });
    // 气泡 ✨：对当前选区用 Gemini Nano 大模型重译一遍（默认仍是快的小模型，译得不满意时手动升级）
    ui.on('retranslate-nano', () => retranslateNano());
    // 悬停/聚焦 ✨ 时提前在后台建好 Nano 会话，点击时直接开问
    ui.on('warmup-nano', () => {
      const last = state.lastSelection;
      if (!last || !state.settings || state.dead) return;
      const s = effectivePageSettings(state.settings);
      sendBG({
        type: 'lt:nano-warmup',
        payload: {
          text: last.text,
          source: s.sourceLang || 'auto',
          target: s.targetLang,
          tone: s.tone,
          glossary: s.glossary,
          context: last.context || '',
        },
      }).catch(() => {});
    });
    ui.on('explain', (text) => explainText(text || '', null));
    // 气泡右上角的 ✕ 是 ui.js 自己隐藏的，这里只负责让在途请求作废（同 dismissBubble）
    ui.on('close', () => {
      selectionRequest += 1;
    });
    ui.on('copied', (ok) => {
      if (!ok) console.warn('[Local Translate] Copy failed');
    });

    // 拍下 mousedown 前的选区，供同一次点击的 mouseup 判断选区是否被改动过（见 onMouseUp）。
    // 气泡内的 mousedown 不拍快照，只记标记，免得在气泡里选译文时被 selectionchange 误关。
    document.addEventListener(
      'mousedown',
      (e) => {
        mouseDownInsideUi = !!(e.target && e.target.closest && e.target.closest('[data-lt-ui]'));
        mouseDownSelection = !mouseDownInsideUi && e.button === 0 ? selectionSnapshot() : null;
        uiPressGraceUntil = mouseDownInsideUi ? Date.now() + 600 : 0;
      },
      true,
    );
    document.addEventListener('mouseup', onMouseUp, true);
    document.addEventListener('dblclick', (e) => {
      if (state.settings && state.settings.selectionDblclick) onMouseUp(e);
    }, true);
    document.addEventListener('keyup', (e) => {
      if (e.key === 'Escape') dismissBubble();
      if (e.shiftKey && ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(e.key)) onMouseUp(e);
    });
    // 选区一旦被折叠/清空（点空白处、键盘取消选区、页面脚本清选区等），气泡立即收起，
    // 不能停在页面上等下一次点击。排除两种正当场景：正在气泡内按压（选译文/拖气泡），
    // 以及选区锚点在某个 Shadow DOM 里（在气泡里选字时锚点位于气泡的影子根）。
    document.addEventListener('selectionchange', () => {
      // 本次按下期间选区已变过（拖选新文字的起点就是「折叠」）：作废快照，
      // mouseup 时按新选区正常弹气泡——否则把同一段文字重复拖选时会被误抑制。
      if (mouseDownSelection) {
        const cur = window.getSelection();
        if (!cur || cur.isCollapsed || !sameSelection(mouseDownSelection, cur)) mouseDownSelection = null;
      }
      if (state.dead || mouseDownInsideUi || Date.now() < uiPressGraceUntil || !ui.isBubbleOpen()) return;
      const sel = window.getSelection();
      if (sel && !sel.isCollapsed && sel.toString().trim()) return;
      const anchorRoot = sel && sel.anchorNode && sel.anchorNode.getRootNode && sel.anchorNode.getRootNode();
      if (anchorRoot && anchorRoot !== document) return;
      dismissBubble();
    });
    ui.bindOutside(() => dismissBubble());

    chrome.runtime.onMessage.addListener(onMessage);

    // 注册到 background：拿到设置 + 让侧边栏知道当前页面
    sendBG({
      type: 'lt:register',
      payload: {
        url: location.href,
        title: document.title,
        docLang: document.documentElement.lang || '',
        isTop: IS_TOP,
        wordCount: (document.body ? document.body.innerText || '' : '').split(/\s+/).length,
      },
    })
      .then((res) => {
        applySettings((res && res.settings) || null, { baseline: true });
      })
      .catch(() => {});

    window.addEventListener('pagehide', () => {
      if (state.nodes.size) {
        // 只上报状态，不做清理（页面即将卸载）
        notifyBG('lt:reset', { url: location.href, translated: state.nodes.size });
      }
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  } else {
    init();
  }

  // 暴露给演示页 / 调试用
  NS.main = {
    status: getStatus,
    settings: () => state.settings,
    translate: (mode) => startPageTranslation({ mode }),
    restore: () => restoreAll({}),
  };
})();
