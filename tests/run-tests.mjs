/**
 * tests/run-tests.mjs —— 引擎与工具函数的单元测试（Node 20+，零依赖）
 * 运行：node tests/run-tests.mjs   （或 npm test）
 *
 * 这里用「假 API」模拟 Chrome 的 Translator / LanguageModel 行为，
 * 用来验证分段、缓存、错误映射、回退链路等不依赖真实浏览器的逻辑。
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ENGINES,
  apiSupport,
  buildSystemPrompt,
  checkNanoHardware,
  chunkText,
  clearCache,
  detectLanguage,
  getCached,
  putCache,
  ensureNanoModel,
  humanizeError,
  parseGlossary,
  probe,
  selftest,
  translate,
  translateMany,
  translateBatch,
  translateStream,
  __internals,
} from '../lib/engine.js';
import { detectByHeuristic, langLabel, looksTranslatable, normalizeCode, needsSpace } from '../lib/languages.js';
import { DEFAULT_SETTINGS, sanitizePatch, sanitizeSettings, sanitizeValue } from '../lib/settings.js';
import { CLAIM_TTL, isClaimUsable, pickBestResponse, scoreResponse, summarizeFrames } from '../lib/frames.js';
import { orderedSponsorLinks } from '../lib/links.js';

/* ------------------------------ 迷你测试框架 ------------------------------ */

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

/* ------------------------------ 假 API ------------------------------ */

function installFakeTranslator({ availability = 'available', createError = null, downloadTicks = 2 } = {}) {
  const calls = [];
  const state = { created: 0 };
  globalThis.Translator = {
    async availability() {
      return availability;
    },
    async create({ sourceLanguage, targetLanguage, monitor }) {
      state.created += 1;
      if (monitor) {
        for (let i = 1; i <= downloadTicks; i += 1) {
          monitor({ addEventListener: (type, cb) => type === 'downloadprogress' && cb({ loaded: i, total: downloadTicks }) });
        }
      }
      if (createError) throw Object.assign(new Error('blocked'), { name: createError });
      return {
        sourceLanguage,
        targetLanguage,
        inputQuota: 5000,
        async translate(text) {
          calls.push({ sourceLanguage, targetLanguage, text });
          return `«${text.toUpperCase()}»`;
        },
        translateStreaming(text) {
          const full = `«${text.toUpperCase()}»`;
          const pieces = full.match(/.{1,6}/g) || [];
          let acc = '';
          return {
            async *[Symbol.asyncIterator]() {
              for (const p of pieces) {
                acc += p;
                yield acc; // 累积式语义
              }
            },
          };
        },
      };
    },
  };
  return { calls, state };
}

function installFakeNano({ availability = 'available', capture = [] } = {}) {
  globalThis.LanguageModel = {
    async availability() {
      return availability;
    },
    async create(options) {
      capture.push(options);
      return {
        async prompt(text) {
          return `NANO(${text})`;
        },
        promptStreaming(text) {
          return {
            async *[Symbol.asyncIterator]() {
              yield `NANO`;
              yield `NANO(${text.slice(0, 3)}`;
              yield `NANO(${text})`;
            },
          };
        },
        destroy() {},
      };
    },
  };
  return capture;
}

/**
 * 严格按规范实现的假 Translator（MDN 明确写过）：
 *   - abort() 在 create() 兑现**之前**调用 → 创建被取消；
 *   - abort() 在 create() 兑现**之后**调用 → 等价于 destroy()：
 *     实例被释放，之后任何 translate()/translateStreaming() 都以 AbortError 失败。
 * 真实 Chrome 就是这个行为，这正是「第一次转写正常、第二次开始报错」的根源。
 */
function installSpecFakeTranslator() {
  const state = { created: 0, destroyed: 0, abortedBeforeReady: 0 };
  globalThis.Translator = {
    async availability() {
      return 'available';
    },
    async create({ sourceLanguage, targetLanguage, signal }) {
      state.created += 1;
      let dead = false;
      const instance = {
        sourceLanguage,
        targetLanguage,
        inputQuota: 5000,
        destroyed: false,
        async translate(text) {
          if (dead) throw Object.assign(new Error('Translator has been destroyed'), { name: 'AbortError' });
          return `«${text.toUpperCase()}»`;
        },
        translateStreaming(text) {
          const full = `«${text.toUpperCase()}»`;
          const pieces = full.match(/.{1,6}/g) || [];
          let acc = '';
          return {
            async *[Symbol.asyncIterator]() {
              for (const p of pieces) {
                if (dead) throw Object.assign(new Error('The translator is destroyed'), { name: 'AbortError' });
                acc += p;
                yield acc;
              }
            },
          };
        },
        destroy() {
          if (!dead) state.destroyed += 1;
          dead = true;
        },
      };
      if (signal) {
        if (signal.aborted) {
          state.abortedBeforeReady += 1;
          throw Object.assign(new Error('create aborted'), { name: 'AbortError' });
        }
        signal.addEventListener(
          'abort',
          () => {
            // 规范的这一句是整件事的关键：兑现后再 abort ≈ destroy()
            instance.destroy();
          },
          { once: true },
        );
      }
      return instance;
    },
  };
  return state;
}

function resetGlobals() {
  delete globalThis.Translator;
  delete globalThis.LanguageModel;
  __internals.translatorPool.clear();
  __internals.nanoSessions.clear();
}

/** 临时改写 navigator 上那几个只读属性，测完自动还原（Node 的 navigator 不允许直接赋值）。 */
function withNavigatorStub(stub, fn) {
  const keys = ['hardwareConcurrency', 'deviceMemory', 'storage'];
  const original = {};
  for (const key of keys) {
    original[key] = Object.getOwnPropertyDescriptor(navigator, key);
    if (key in stub) {
      Object.defineProperty(navigator, key, { value: stub[key], configurable: true });
    } else {
      Object.defineProperty(navigator, key, { value: undefined, configurable: true });
    }
  }
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      for (const key of keys) {
        if (original[key]) Object.defineProperty(navigator, key, original[key]);
      }
    });
}

/* ------------------------------ 语言工具 ------------------------------ */

test('normalizeCode 归一化常见标签', () => {
  assert.equal(normalizeCode('zh-CN'), 'zh');
  assert.equal(normalizeCode('zh_TW'), 'zh-Hant');
  assert.equal(normalizeCode('en-US'), 'en');
  assert.equal(normalizeCode('es-419'), 'es');
  assert.equal(normalizeCode('PT-br'), 'pt');
  assert.equal(normalizeCode(''), '');
});

test('langLabel 输出中文名', () => {
  assert.equal(langLabel('zh'), '中文（简体）');
  assert.equal(langLabel('ja'), '日语');
  assert.equal(langLabel('auto'), '自动检测');
  assert.equal(langLabel('xx'), 'xx');
});

test('detectByHeuristic 脚本粗判', () => {
  assert.equal(detectByHeuristic('这是一段中文测试文本，用来验证语言识别。').language, 'zh');
  assert.equal(detectByHeuristic('これは日本語のテストです。').language, 'ja');
  assert.equal(detectByHeuristic('Это тестовый текст на русском языке.').language, 'ru');
  assert.equal(detectByHeuristic('Це український текст із літерою ї.').language, 'uk');
  assert.equal(detectByHeuristic('The quick brown fox jumps over the lazy dog, and it is not bad.').language, 'en');
  assert.equal(detectByHeuristic('這段話是繁體中文，裡面的詞語與眾不同。').language, 'zh-Hant');
});

test('looksTranslatable 过滤掉噪音', () => {
  assert.equal(looksTranslatable('Hello world, this is a sentence.'), true);
  assert.equal(looksTranslatable('https://example.com/path'), false);
  assert.equal(looksTranslatable('me@example.com'), false);
  assert.equal(looksTranslatable('123 456 789'), false);
  assert.equal(looksTranslatable('index.js'), false);
  assert.equal(looksTranslatable('12%'), false);
});

test('needsSpace 在 CJK 之间不插空格', () => {
  assert.equal(needsSpace('你好', '世界'), false);
  assert.equal(needsSpace('hello', 'world'), true);
  assert.equal(needsSpace('你好', 'world'), false);
});

/* ------------------------------ 分段 ------------------------------ */

test('chunkText 严格不超过上限且不丢内容', () => {
  const para = 'Sentence number %N%. This is a longer piece of english text used to test chunking behaviour. ';
  const text = Array.from({ length: 40 }, (_, i) => para.replace('%N%', String(i))).join('\n\n');
  const chunks = chunkText(text, 300);
  assert.ok(chunks.length > 3, `应切成多段，实际 ${chunks.length}`);
  for (const c of chunks) assert.ok(c.text.length <= 300, `分段超长: ${c.text.length}`);
  const rejoined = chunks.map((c) => c.text).join(' ').replace(/\s+/g, ' ').trim();
  const source = text.replace(/\s+/g, ' ').trim();
  assert.equal(rejoined, source);
});

test('chunkText 处理超长单词（硬切）', () => {
  const long = 'x'.repeat(2500);
  const chunks = chunkText(long, 200);
  assert.ok(chunks.every((c) => c.text.length <= 200));
  assert.equal(chunks.map((c) => c.text).join(''), long);
});

test('chunkText 短文本原样返回', () => {
  const chunks = chunkText('Hello 世界', 200);
  assert.equal(chunks.length, 1);
  assert.equal(chunks[0].text, 'Hello 世界');
});

test('chunkText 精确往返：切开再拼回一字不差（句子之间的空格不能丢）', () => {
  const { joinParts } = __internals;
  const norm = (t) => t.trim().replace(/\s*\n\s*/g, '\n');
  const cases = [
    'The quick brown fox jumps over the lazy dog. '.repeat(60),
    `Hello world 这是一段中英混合的文本 with latin words inside. ${'More sentences follow here. '.repeat(30)}`,
    '这是一个用来测试分段的句子。'.repeat(60),
    `${'First paragraph ends here. '.repeat(20)}\n\n${'Second paragraph ends here. '.repeat(20)}`,
    'word '.repeat(400), // 没有句号的超长文本（只能硬切）
    // 句间空格不一致：回归——sep 的归属曾错位一格，分块边界会丢/多空格
    `${'A'.repeat(20)}. ${'B'.repeat(20)}. ${'C'.repeat(20)}. ${'D'.repeat(20)}.${'E'.repeat(20)}.`,
  ];
  for (const text of cases) {
    for (const max of [60, 120, 500]) {
      const chunks = chunkText(text, max);
      for (const c of chunks) assert.ok(c.text.length <= max, `分段超长: ${c.text.length}`);
      const joined = joinParts(chunks, chunks.map((c) => c.text));
      assert.equal(norm(joined), norm(text), `max=${max} 拼回去内容不一致`);
      assert.ok(!/[a-z][A-Z]/.test(joined), '不该把单词粘在一起');
    }
  }
});

test('normalizeCode + langLabel：繁体代码不会被标成简体', () => {
  for (const tag of ['zh-TW', 'zh-HK', 'zh-Hant', 'zh_MO', 'zh-Hant-TW']) {
    const code = normalizeCode(tag);
    assert.equal(code, 'zh-Hant', `${tag} 应归一为 zh-Hant，实际 ${code}`);
    assert.match(langLabel(code), /繁/, `${tag} 的标签不该显示成简体：${langLabel(code)}`);
  }
  assert.equal(normalizeCode('zh-CN'), 'zh');
  assert.match(langLabel(normalizeCode('zh-CN')), /简/);
});

test('joinParts：优先照抄分块时记下的原文分隔符，没有记录才靠启发式', () => {
  const { joinParts } = __internals;
  // 生产路径：chunkText 把「本块与下一块之间的原文分隔符」记在**前一块**的 sep 上
  const mk = (sep) => [{ text: 'a', para: false, sep }, { text: 'b', para: false, sep: '' }];
  assert.equal(joinParts(mk(' '), ['(see below)', 'Next part.']), '(see below) Next part.', '原文有空格就补空格');
  assert.equal(joinParts(mk(''), ['(see below)', 'Next part.']), '(see below)Next part.', '原文没空格就粘着');
  assert.equal(joinParts(mk(''), ['价值 3.', '14 元']), '价值 3.14 元', '小数本来就连写');
  // 兜底路径：没有 sep 记录时（如流式中途拼装）按启发式判定
  const two = [{ text: 'a', para: false }, { text: 'b', para: false }];
  assert.equal(joinParts(two, ['He said "the end."', 'Next sentence.']), 'He said "the end." Next sentence.', '引号收尾也要认出句号');
  assert.equal(joinParts(two, ['«终章»', '下一章']), '«终章»下一章', 'CJK 之间不补空格');
  assert.equal(joinParts(two, ['一半', 'The other half.']), '一半The other half.');
});

/* ------------------------------ 术语表 / 提示词 ------------------------------ */

test('parseGlossary 支持多种写法', () => {
  const list = parseGlossary('a=甲\nb => 乙\nc→丙\n# 注释\nd : 丁');
  assert.deepEqual(list, [
    { from: 'a', to: '甲' },
    { from: 'b', to: '乙' },
    { from: 'c', to: '丙' },
    { from: 'd', to: '丁' },
  ]);
});

test('parseGlossary：注释 / 空行 / 数组 / 非字符串都安全', () => {
  assert.deepEqual(parseGlossary('# 注释\n\n   \n只有一列'), []);
  assert.deepEqual(parseGlossary(['a=1', 'b:2']), [
    { from: 'a', to: '1' },
    { from: 'b', to: '2' },
  ]);
  assert.deepEqual(parseGlossary(null), []);
  assert.deepEqual(parseGlossary(123), []);
});

test('buildSystemPrompt 包含目标语言、语气与术语表', () => {
  const prompt = buildSystemPrompt({ target: 'zh', targetLabel: '中文（简体）', tone: 'technical', glossary: 'Chrome=谷歌浏览器' });
  assert.match(prompt, /中文（简体）/);
  assert.match(prompt, /技术内容/);
  assert.match(prompt, /Chrome → 谷歌浏览器/);
  assert.match(prompt, /只输出译文本身/);
});

/* ------------------------------ 内置翻译模型链路 ------------------------------ */

test('无任何本地 API 时给出明确错误', async () => {
  resetGlobals();
  assert.equal(apiSupport().translator, false);
  await assert.rejects(() => translate({ text: 'hi', target: 'zh' }), (err) => err.code === 'no-api');
});

test('Translator 链路：翻译 + 二次命中缓存', async () => {
  resetGlobals();
  await clearCache();
  const { calls, state } = installFakeTranslator();
  const first = await translate({ text: 'Hello world.', source: 'en', target: 'fr' });
  assert.equal(first.text, '«HELLO WORLD.»');
  assert.equal(first.engine, ENGINES.TRANSLATOR);
  assert.equal(state.created, 1);
  const second = await translate({ text: 'Hello world.', source: 'en', target: 'fr' });
  assert.equal(second.cached, true);
  assert.equal(calls.length, 1, '第二次应命中缓存，不再调用模型');
  assert.equal(__internals.translatorPool.size, 1, '相同语言对复用同一个 Translator 实例');
});

test('缓存：auto 源第二次翻译应命中缓存（键的写入/查询两侧必须对称）', async () => {
  resetGlobals();
  await clearCache();
  const { calls, state } = installFakeTranslator();
  const text = 'The quick brown fox jumps over the lazy dog.';
  // 不传 source（默认 'auto'）：写入侧若存成检测后的语言而查询侧用 '*'，这里就会永远 miss
  const first = await translate({ text, target: 'fr' });
  assert.equal(first.engine, ENGINES.TRANSLATOR);
  assert.equal(state.created, 1);
  const second = await translate({ text, target: 'fr' });
  assert.equal(second.cached, true, 'auto 源第二次应命中缓存');
  assert.equal(calls.length, 1, '不应再次调用模型');
});

test('缓存：fnv1a 碰撞的文本不得错误命中（命中时校验存储的原文前缀）', async () => {
  resetGlobals();
  await clearCache();
  installFakeTranslator();
  // 真实碰撞对：fnv1a('#18298') === fnv1a('#285232') === 'l8o46q'（引擎内置实现逐字一致）
  const a = 'cache collision probe #18298';
  const b = 'cache collision probe #285232';
  const first = await translate({ text: a, source: 'en', target: 'fr' });
  const second = await translate({ text: b, source: 'en', target: 'fr' });
  assert.equal(first.text, '«CACHE COLLISION PROBE #18298»');
  assert.equal(second.text, '«CACHE COLLISION PROBE #285232»', '碰撞文本不能拿到别人的译文');
  assert.notEqual(second.cached, true, '碰撞文本应未命中并真正调用模型');
});

test('缓存：Nano 换 context / temperature 后不得命中旧缓存', async () => {
  resetGlobals();
  await clearCache();
  let promptCalls = 0;
  globalThis.LanguageModel = {
    async availability() {
      return 'available';
    },
    async create() {
      return {
        async prompt(text) {
          promptCalls += 1;
          return `NANO(${text})`;
        },
        destroy() {},
      };
    },
  };
  const text = 'Hello context cache.';
  const opts = { text, source: 'en', target: 'zh', engine: ENGINES.NANO };

  await translate({ ...opts, context: '这是技术文档' });
  assert.equal(promptCalls, 1);

  // 换 context：会改变系统提示词，必须重新翻译，不能拿到旧 context 的译文
  const r2 = await translate({ ...opts, context: '这是聊天记录' });
  assert.equal(promptCalls, 2);
  assert.notEqual(r2.cached, true);

  // 同 context 第二次：应命中缓存
  const r3 = await translate({ ...opts, context: '这是聊天记录' });
  assert.equal(promptCalls, 2);
  assert.equal(r3.cached, true);

  // 换 temperature：采样行为不同，也要重新翻译
  const r4 = await translate({ ...opts, context: '这是聊天记录', temperature: 0.8 });
  assert.equal(promptCalls, 3);
  assert.notEqual(r4.cached, true);
});

test('缓存：auto 引擎回退到 Nano 的结果，第二次也应命中缓存', async () => {
  resetGlobals();
  await clearCache();
  let nanoPromptCalls = 0;
  globalThis.LanguageModel = {
    async availability() {
      return 'available';
    },
    async create() {
      return {
        async prompt(text) {
          nanoPromptCalls += 1;
          return `NANO(${text})`;
        },
        destroy() {},
      };
    },
  };
  globalThis.Translator = {
    async availability() {
      return 'available';
    },
    async create() {
      throw Object.assign(new Error('Unable to create translator for the given source and target language.'), {
        name: 'NotSupportedError',
      });
    },
  };
  const text = 'Hello fallback cache.';
  const first = await translate({ text, source: 'en', target: 'zh' });
  assert.equal(first.engine, ENGINES.NANO);
  assert.equal(first.fallbackFrom, 'pair-create-failed');
  const second = await translate({ text, source: 'en', target: 'zh' });
  assert.equal(second.cached, true, '回退结果写在 nano 键下，查询侧也必须探到它');
  assert.equal(nanoPromptCalls, 1, '不应再次调用 Nano');
});

test('源语言 = 目标语言时直接返回，不调用模型', async () => {
  resetGlobals();
  const { calls } = installFakeTranslator();
  const res = await translate({ text: '你好世界', source: 'zh', target: 'zh' });
  assert.equal(res.skipped, true);
  assert.equal(calls.length, 0);
});

test('长文本会自动分段后合并（CJK 用拼接不插空格）', async () => {
  resetGlobals();
  const { calls } = installFakeTranslator();
  const text = `${'这是第一句。'.repeat(60)}\n\n${'这是第二段。'.repeat(60)}`;
  const res = await translate({ text, source: 'zh', target: 'en', maxChars: 120 });
  assert.ok(calls.length > 2, `应多次调用，实际 ${calls.length}`);
  assert.ok(res.text.includes('«'), '每段译文都带标记');
  assert.ok(!/。\s*。/.test(res.text));
});

test('分段翻译的合并结果与不分段一字不差（回归：曾把 "dog." 和 "The" 粘成 "dog.The"）', async () => {
  resetGlobals();
  installFakeTranslator();
  // 假翻译器只是把原文大写并给每段套上 «» —— 于是「分段再合并」应当与原文一字不差
  const strip = (t) => t.replace(/[«»]/g, '');
  const norm = (t) => t.trim().replace(/\s*\n\s*/g, '\n');
  const cases = [
    ['The quick brown fox jumps over the lazy dog. '.repeat(60), 'en', 'de'],
    [`Hello world 这是一段中英混合的文本 with latin words inside. ${'More sentences follow here. '.repeat(30)}`, 'en', 'zh'],
    ['这是一个用来测试分段的句子。'.repeat(60), 'zh', 'en'],
  ];
  for (const [text, source, target] of cases) {
    const res = await translate({ text, source, target, maxChars: 150, useCache: false });
    assert.equal(norm(strip(res.text)), norm(text.toUpperCase()), `${source}->${target} 合并结果与原文不一致`);
  }
  resetGlobals();
});

test('分段流式翻译的合并结果同样一字不差', async () => {
  resetGlobals();
  installFakeTranslator();
  const text = 'The quick brown fox jumps over the lazy dog. '.repeat(60);
  let last = '';
  for await (const acc of translateStream({ text, source: 'en', target: 'fr', maxChars: 150, useCache: false })) {
    last = acc;
  }
  const norm = (t) => t.trim().replace(/\s*\n\s*/g, '\n');
  assert.equal(norm(last.replace(/[«»]/g, '')), norm(text.toUpperCase()), '流式分段合并结果与原文不一致');
  resetGlobals();
});

test('首次使用且没有用户手势 → need-gesture', async () => {
  resetGlobals();
  installFakeTranslator({ availability: 'downloadable', createError: 'NotAllowedError' });
  await assert.rejects(() => translate({ text: 'hello', source: 'en', target: 'ja' }), (err) => err.code === 'need-gesture');
});

test('语言对不支持时自动回退到 Gemini Nano', async () => {
  resetGlobals();
  const capture = installFakeNano();
  globalThis.Translator = {
    async availability() {
      return 'unavailable';
    },
    async create() {
      throw Object.assign(new Error('no pair'), { name: 'NotSupportedError' });
    },
  };
  const res = await translate({ text: 'Hello there', source: 'en', target: 'xx', glossary: 'Hello=你好' });
  assert.equal(res.engine, ENGINES.NANO);
  assert.equal(res.text, 'NANO(Hello there)');
  assert.ok(capture.length >= 1);
  const systemPrompt = capture[0].initialPrompts[0].content;
  assert.match(systemPrompt, /Hello → 你好/);
  // 采样参数合规（2026-08 官方文档）：temperature 与 topK 必须成对出现，且以 params() 为准；
  // params() 不可用时就一个采样参数都不传（否则硬编码值在新版 Chrome 上会让 create() 失败）。
  assert.equal(capture[0].temperature, undefined);
  assert.equal(capture[0].topK, undefined);
});

test('Nano 采样参数：params() 可用时成对传参，且 temperature 被夹在 maxTemperature 内', async () => {
  resetGlobals();
  const capture = installFakeNano();
  globalThis.LanguageModel.params = async () => ({
    defaultTemperature: 1,
    maxTemperature: 2,
    defaultTopK: 3,
    maxTopK: 128,
  });
  await translate({ text: 'Hello there', source: 'en', target: 'xx', temperature: 5 });
  assert.equal(capture[0].temperature, 2, '超出上限的 temperature 应被夹到 maxTemperature');
  assert.equal(capture[0].topK, 3, 'topK 必须与 temperature 同时出现');
});

test('Nano：create() 拒绝 greedy 采样模式时自动降级为 params() 采样参数重试', async () => {
  resetGlobals();
  const attempts = [];
  globalThis.LanguageModel = {
    async availability() {
      return 'available';
    },
    async create(options) {
      attempts.push(options);
      // 伪造「当前 Chrome 不认 samplingMode」：只拒无采样参数的 greedy 尝试，带 temperature 的参数组合放行
      if (options && options.samplingMode === 'most-predictable' && options.temperature === undefined) {
        throw Object.assign(new Error('Unsupported samplingMode'), { name: 'TypeError' });
      }
      return {
        async prompt(text) {
          return `NANO(${text})`;
        },
        destroy() {},
      };
    },
  };
  globalThis.LanguageModel.params = async () => ({
    defaultTemperature: 1,
    maxTemperature: 2,
    defaultTopK: 3,
    maxTopK: 128,
  });
  const res = await translate({ text: 'Hello there', source: 'en', target: 'xx', useCache: false });
  assert.equal(res.engine, ENGINES.NANO);
  assert.equal(attempts.length, 2, '第一次 greedy 被拒，第二次用采样参数');
  assert.equal(attempts[0].samplingMode, 'most-predictable');
  assert.equal(attempts[1].temperature, 1, '降级后应带 params() 的默认采样参数');
  assert.equal(attempts[1].topK, 3);
  assert.ok(attempts[1].initialPrompts, '降级重试仍保留系统提示词');
});

test('create() 抛 NotSupportedError → pair-create-failed（区分于 availability 说不支持）', async () => {
  resetGlobals();
  globalThis.Translator = {
    async availability() {
      return 'available'; // 关键：availability 说可用，create 却失败（用户实际遇到的情况）
    },
    async create() {
      throw Object.assign(new Error('Unable to create translator for the given source and target language.'), {
        name: 'NotSupportedError',
      });
    },
  };
  await assert.rejects(
    () => translate({ text: 'hello', source: 'en', target: 'zh', engine: 'translator' }),
    (err) => err.code === 'pair-create-failed' && /Unable to create translator/.test(err.detail || ''),
  );
});

test('自动模式下 create 失败会自动回退 Gemini Nano 并标记来源', async () => {
  resetGlobals();
  installFakeNano();
  globalThis.Translator = {
    async availability() {
      return 'available';
    },
    async create() {
      throw Object.assign(new Error('Unable to create translator for the given source and target language.'), {
        name: 'NotSupportedError',
      });
    },
  };
  const res = await translate({ text: 'Hello there', source: 'en', target: 'zh' });
  assert.equal(res.engine, ENGINES.NANO);
  assert.equal(res.fallbackFrom, 'pair-create-failed');
  assert.equal(res.text, 'NANO(Hello there)');
});

test('MTP 推测解码：Prompt API 要求兼容采样选项时，自动适配 samplingMode: "most-predictable"', async () => {
  resetGlobals();
  const attempts = [];
  globalThis.LanguageModel = {
    async availability(opts) {
      if (opts && (opts.samplingMode === 'most-predictable' || opts.topK === 1 || opts.temperature === 0)) {
        return 'available';
      }
      return 'available';
    },
    async create(options) {
      attempts.push(options);
      const isMtpOk =
        options &&
        (options.samplingMode === 'most-predictable' ||
          options.topK === 1 ||
          options.temperature === 0);
      if (!isMtpOk) {
        throw Object.assign(
          new Error(
            "The sampling options are incompatible with speculative decoding (MTP). Prompt API sessions must specify compatible sampling options, i.e. samplingMode:'most-predictable' or topK:1 or temperature:0",
          ),
          { name: 'NotSupportedError' },
        );
      }
      return {
        async prompt(text) {
          return `NANO_MTP(${text})`;
        },
        destroy() {},
      };
    },
  };
  globalThis.LanguageModel.params = async () => ({
    defaultTemperature: 1,
    maxTemperature: 2,
    defaultTopK: 3,
    maxTopK: 128,
  });

  // 1) 翻译任务在 MTP 环境下顺利通过
  const res = await translate({ text: 'Hello MTP', source: 'en', target: 'es', useCache: false });
  assert.equal(res.engine, ENGINES.NANO);
  assert.equal(res.text, 'NANO_MTP(Hello MTP)');
  assert.equal(attempts[0] && attempts[0].samplingMode, 'most-predictable', '未指定 temperature 时应优先贪心采样（确定性 + MTP 加速）');
  assert.ok(attempts.some((a) => a.samplingMode === 'most-predictable' || a.topK === 1 || a.temperature === 0));

  // 2) Translator 不支持的语言对自动回退 Nano，在 MTP 环境下不再报 MTP sampling 错误
  globalThis.Translator = {
    async availability() {
      return 'unavailable';
    },
    async create() {
      throw Object.assign(new Error('Unable to create translator for the given source and target language.'), {
        name: 'NotSupportedError',
      });
    },
  };
  const fallbackRes = await translate({ text: 'Fallback test', source: 'en', target: 'zh', useCache: false });
  assert.equal(fallbackRes.engine, ENGINES.NANO);
  assert.equal(fallbackRes.text, 'NANO_MTP(Fallback test)');

  // 3) selftest 与 ensureNanoModel 在 MTP 环境下均正常
  const testSelf = await selftest({ source: 'en', target: 'zh' });
  assert.equal(testSelf.nanoCreate, 'ok');

  const ensureRes = await ensureNanoModel({});
  assert.equal(ensureRes.ok, true);
});

test('selftest 分别报告 availability 与 create 的结果', async () => {
  resetGlobals();
  installFakeNano();
  installFakeTranslator();
  const ok = await selftest({ source: 'en', target: 'ja' });
  assert.equal(ok.availability, 'available');
  assert.equal(ok.create, 'ok');
  assert.equal(ok.nanoCreate, 'ok');
  assert.match(ok.json, /"create": "ok"/);

  resetGlobals();
  installFakeNano();
  globalThis.Translator = {
    async availability() {
      return 'available';
    },
    async create() {
      throw Object.assign(new Error('nope'), { name: 'NotSupportedError' });
    },
  };
  const bad = await selftest({ source: 'en', target: 'zh' });
  assert.equal(bad.availability, 'available');
  assert.equal(bad.create, 'failed');
  assert.match(bad.createError, /NotSupportedError/);
});

test('语言包下载进度回调能收到 0~1 的进度', async () => {
  resetGlobals();
  installFakeTranslator({ downloadTicks: 4 });
  const seen = [];
  await translate({ text: 'hi there', source: 'en', target: 'de', onDownload: (p) => seen.push(p) });
  assert.deepEqual(seen, [0.25, 0.5, 0.75, 1]);
});

/* ------------------------------ Gemini Nano 链路 ------------------------------ */

test('Gemini Nano 链路：提示词、语气、解释输出清洗', async () => {
  resetGlobals();
  const capture = installFakeNano();
  const res = await translate({ text: 'Hello', source: 'en', target: 'zh', engine: ENGINES.NANO, tone: 'formal' });
  assert.equal(res.engine, ENGINES.NANO);
  assert.match(capture[0].initialPrompts[0].content, /正式/);
  assert.equal(__internals.cleanModelOutput('译文： 你好'), '你好');
  assert.equal(__internals.cleanModelOutput('“你好”'), '你好');
  assert.equal(__internals.cleanModelOutput('```\n你好\n```'), '你好');
});

test('Nano 会话按「语言对 + 语气 + 术语表」复用', async () => {
  resetGlobals();
  const capture = installFakeNano();
  await translate({ text: 'a', source: 'en', target: 'zh', engine: 'nano', tone: 'casual' });
  await translate({ text: 'b', source: 'en', target: 'zh', engine: 'nano', tone: 'casual' });
  assert.equal(capture.length, 1, '相同配置只创建一个会话');
  await translate({ text: 'c', source: 'en', target: 'zh', engine: 'nano', tone: 'formal' });
  assert.equal(capture.length, 2, '换语气要新建会话');
});

test('Nano 探测：无参 availability() 抛错时改用模态声明 / capabilities() 兑底，不误报 unavailable', async () => {
  resetGlobals();
  // 情况 ①：无参查询直接抛错，但带模态声明的查询说 downloadable
  globalThis.LanguageModel = {
    async availability(options) {
      if (options === undefined) throw new Error('expectedInputs required');
      return options.expectedInputs ? 'downloadable' : 'unavailable';
    },
  };
  assert.equal((await probe({})).nano, 'downloadable', '无参抛错 → 应用带模态声明的查询结果');

  // 情况 ②：availability 报 unavailable，但老版 capabilities() 说 readily
  globalThis.LanguageModel = {
    async availability() {
      return 'unavailable';
    },
    async capabilities() {
      return { available: 'readily' };
    },
  };
  assert.equal((await probe({})).nano, 'available', 'capabilities() 的乐观结果应胜出');

  // 情况 ③：全部都报 unavailable → 才是真的不可用
  globalThis.LanguageModel = {
    async availability() {
      return 'unavailable';
    },
  };
  assert.equal((await probe({})).nano, 'unavailable');
  resetGlobals();
});

test('ensureNanoModel：模型已就绪时创建一次即确认，并立即释放会话', async () => {
  resetGlobals();
  let created = 0;
  let destroyed = 0;
  const progress = [];
  globalThis.LanguageModel = {
    async availability() {
      return 'available';
    },
    async create(options) {
      created += 1;
      return {
        async prompt(text) {
          return `ok:${text}`;
        },
        destroy() {
          destroyed += 1;
        },
      };
    },
  };
  const res = await ensureNanoModel({ onDownload: (p) => progress.push(p) });
  assert.equal(res.ok, true);
  assert.equal(res.status, 'available');
  assert.equal(created, 1, '已就绪时第一次 create 就应成功');
  assert.equal(destroyed, 1, '确认用的会话应立即释放');
  resetGlobals();
});

test('ensureNanoModel：待下载时监听进度；用户拒绝下载时照实报 need-gesture', async () => {
  resetGlobals();
  const progress = [];
  globalThis.LanguageModel = {
    async availability() {
      return 'downloadable';
    },
    async create({ monitor }) {
      if (monitor) {
        for (let i = 1; i <= 2; i += 1) {
          monitor({ addEventListener: (type, cb) => type === 'downloadprogress' && cb({ loaded: i, total: 2 }) });
        }
      }
      return {
        async prompt() {
          return 'ok';
        },
        destroy() {},
      };
    },
  };
  const res = await ensureNanoModel({ onDownload: (p) => progress.push(p) });
  assert.equal(res.ok, true);
  assert.deepEqual(progress, [0.5, 1], '应收到 0~1 的下载进度');

  // 用户拒绝下载（NotAllowedError）→ 不重试，直接报需要手势
  globalThis.LanguageModel = {
    async availability() {
      return 'downloadable';
    },
    async create() {
      throw Object.assign(new Error('user rejected'), { name: 'NotAllowedError' });
    },
  };
  await assert.rejects(() => ensureNanoModel({}), (err) => err.code === 'need-gesture');
  resetGlobals();
});

test('ensureNanoModel：没有 Prompt API 时给 no-nano 错误（文案含排障指引）', async () => {
  resetGlobals();
  await assert.rejects(() => ensureNanoModel({}), (err) => err.code === 'no-nano' && /components/.test(err.message));
  resetGlobals();
});

test('checkNanoHardware：CPU/内存/配额都达标时不给出否定结论', async () => {
  await withNavigatorStub(
    { hardwareConcurrency: 8, deviceMemory: 16, storage: { estimate: async () => ({ quota: 30 * 1024 ** 3, usage: 5 * 1024 ** 3 }) } },
    async () => {
      const hw = await checkNanoHardware();
      assert.equal(hw.cores, 8);
      assert.equal(hw.memoryGB, 16);
      assert.ok(Math.abs(hw.quotaGB - 30) < 0.01);
      assert.equal(hw.cpuMemOk, true);
      assert.equal(hw.quotaLikelyOk, true);
      assert.deepEqual(hw.reasons, []);
    },
  );
});

test('checkNanoHardware：CPU/内存不达标 → 给出具体原因', async () => {
  await withNavigatorStub({ hardwareConcurrency: 2, deviceMemory: 8, storage: undefined }, async () => {
    const hw = await checkNanoHardware();
    assert.equal(hw.cpuMemOk, false);
    assert.ok(hw.reasons.some((r) => /CPU\/内存偏低/.test(r)));
  });
});

test('checkNanoHardware：存储配额不足 22GB → 给出具体原因', async () => {
  await withNavigatorStub(
    { hardwareConcurrency: 8, deviceMemory: 16, storage: { estimate: async () => ({ quota: 10 * 1024 ** 3, usage: 1 * 1024 ** 3 }) } },
    async () => {
      const hw = await checkNanoHardware();
      assert.equal(hw.quotaLikelyOk, false);
      assert.ok(hw.reasons.some((r) => /存储配额/.test(r)));
    },
  );
});

test('checkNanoHardware：navigator.storage.estimate 缺失或报错时不抛出，只是拿不到读数', async () => {
  await withNavigatorStub(
    { hardwareConcurrency: 8, deviceMemory: 16, storage: { estimate: async () => { throw new Error('denied'); } } },
    async () => {
      const hw = await checkNanoHardware();
      assert.equal(hw.freeGB, null);
      assert.equal(hw.quotaGB, null);
      assert.equal(hw.quotaLikelyOk, null);
    },
  );
});

/* ------------------------------ 批量 / 流式 ------------------------------ */

test('translateMany 去重并返回结果映射', async () => {
  resetGlobals();
  await clearCache();
  const { calls } = installFakeTranslator();
  const res = await translateMany(['Hello', 'Hello', 'World', '', 'World!'], {
    source: 'en',
    target: 'fr',
    concurrency: 2,
  });
  assert.equal(res.stats.total, 3);
  assert.equal(res.map.get('Hello'), '«HELLO»');
  assert.equal(res.map.get('World!'), '«WORLD!»');
  assert.equal(calls.length, 3);
});

test('translateBatch：空 items / 空 context 的批量与单条结果一致', async () => {
  resetGlobals();
  await clearCache();
  const { calls } = installFakeTranslator();
  const empty = await translateBatch([], { source: 'en', target: 'fr' });
  assert.deepEqual(empty, { ok: true, results: [] });

  const res = await translateBatch(['Hello', 'World', 'Hello'], { source: 'en', target: 'fr' });
  assert.equal(res.ok, true);
  assert.deepEqual(
    res.results.map((r) => r && r.text),
    ['«HELLO»', '«WORLD»', '«HELLO»'],
    '混合 string 项逐位返回，重复文本同批去重',
  );
  assert.equal(calls.length, 2, '重复的 Hello 只应真正调用一次模型');
});

test('translateBatch：带 context 的项按 context 分桶，不同桶不串味', async () => {
  resetGlobals();
  await clearCache();
  installFakeTranslator();
  const items = [
    { text: 'Hello', context: '技术文档' },
    { text: 'World', context: '' },
    { text: 'Hello', context: '聊天记录' },
    { text: 'Hello', context: '技术文档' },
  ];
  const res = await translateBatch(items, { source: 'en', target: 'fr' });
  assert.equal(res.ok, true);
  assert.deepEqual(
    res.results.map((r) => r && r.text),
    ['«HELLO»', '«WORLD»', '«HELLO»', '«HELLO»'],
    '结果按输入下标逐位对齐，不同 context 的同文各自翻译',
  );
});

test('translateBatch：单条失败不影响其他条目，错误结构保持旧协议', async () => {
  resetGlobals();
  await clearCache();
  globalThis.Translator = {
    async availability() {
      return 'available';
    },
    async create() {
      return {
        async translate(text) {
          if (text.includes('boom')) throw Object.assign(new Error('inference failed'), { code: 'test-boom' });
          return `ok:${text}`;
        },
      };
    },
  };
  const res = await translateBatch(['fine one', 'boom here', 'fine two'], { source: 'en', target: 'de' });
  assert.equal(res.ok, true);
  assert.equal(res.results[0].text, 'ok:fine one');
  assert.equal(res.results[1].text, null, '失败项 text 为 null');
  assert.match(res.results[1].error, /inference failed|推理失败/);
  assert.equal(res.results[2].text, 'ok:fine two');
});

test('translateMany 单条失败不影响其他条目', async () => {
  resetGlobals();
  await clearCache();
  globalThis.Translator = {
    async availability() {
      return 'available';
    },
    async create() {
      return {
        async translate(text) {
          if (text.includes('boom')) throw new Error('inference failed');
          return `ok:${text}`;
        },
      };
    },
  };
  const res = await translateMany(['fine', 'boom here', 'also fine'], { source: 'en', target: 'de' });
  assert.equal(res.stats.failed, 1);
  assert.equal(res.map.get('also fine'), 'ok:also fine');
  assert.equal(res.map.get('boom here'), null);
});

test('translateStream 输出是累加的（两种流式语义都兼容）', async () => {
  resetGlobals();
  installFakeTranslator();
  const parts = [];
  for await (const acc of translateStream({ text: 'abcdefgh', source: 'en', target: 'fr' })) parts.push(acc);
  assert.ok(parts.length >= 2);
  assert.equal(parts[parts.length - 1], '«ABCDEFGH»');
  for (let i = 1; i < parts.length; i += 1) assert.ok(parts[i].startsWith(parts[i - 1]) || parts[i].length > parts[i - 1].length);

  // 增量式语义
  assert.equal(__internals.accumulate('ab', 'c'), 'abc');
  assert.equal(__internals.accumulate('ab', 'abc'), 'abc');
});

/* ------------------------------ 语言检测 / 错误 ------------------------------ */

test('detectLanguage 在无 API 时回退到启发式', async () => {
  resetGlobals();
  const res = await detectLanguage('これはテストです。日本語の文章。');
  assert.equal(res.language, 'ja');
  assert.equal(res.via, 'heuristic');
});

test('humanizeError 给出中文可读提示', () => {
  assert.match(humanizeError({ code: 'need-gesture' }), /点击/);
  assert.match(humanizeError({ code: 'unsupported-pair' }), /不支持/);
  assert.match(humanizeError(Object.assign(new Error('x'), { name: 'AbortError' })), /取消/);
  assert.match(humanizeError(new Error('weird')), /weird/);
  const chromeGeneric = Object.assign(new Error('Other generic failures occurred.'), { name: 'UnknownError' });
  assert.match(humanizeError(chromeGeneric), /重置本地会话/);
  // 不要把原始英文消息拼两遍
  assert.equal(humanizeError({ code: 'generic-failure', detail: 'Other generic failures occurred.' }).match(/Other generic failures/g).length, 1);
});

test('内置翻译的通用内部错误会重建会话重试一次', async () => {
  resetGlobals();
  let created = 0;
  globalThis.Translator = {
    async availability() {
      return 'available';
    },
    async create() {
      created += 1;
      const broken = created === 1;
      return {
        inputQuota: 5000,
        async translate(text) {
          if (broken) throw Object.assign(new Error('Other generic failures occurred.'), { name: 'UnknownError' });
          return `«${text}»`;
        },
      };
    },
  };
  const res = await translate({ text: 'retry after generic failure', source: 'en', target: 'de', useCache: false });
  assert.equal(res.text, '«retry after generic failure»');
  assert.equal(created, 2);
});

test('AbortSignal 能中断长文本翻译', async () => {
  resetGlobals();
  installFakeTranslator();
  const controller = new AbortController();
  const text = 'This is a sentence. '.repeat(400);
  const p = translate({ text, source: 'en', target: 'de', maxChars: 100, signal: controller.signal });
  controller.abort();
  await assert.rejects(p, (err) => err.code === 'aborted' || err.name === 'AbortError');
});

/* ------------------------------ 内容脚本工具（在 vm 里加载） ------------------------------ */

/** content/util.js 是 IIFE + 全局命名空间，这里用 vm 加载后取出暴露的工具 */
function loadContentUtil({ alive = false } = {}) {
  const file = join(dirname(fileURLToPath(import.meta.url)), '..', 'content', 'util.js');
  const sandbox = { navigator: {}, window: {}, document: {}, console };
  // alive = 扩展上下文还活着（runtime.id 在）；否则模拟「扩展被重新加载」
  if (alive) sandbox.chrome = { runtime: { id: 'lt-test-extension' } };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(readFileSync(file, 'utf8'), sandbox, { filename: 'content/util.js' });
  return sandbox.__LOCAL_TRANSLATE__.util;
}

const CU = loadContentUtil();

test('isSameLang：同脚本文本判定为目标语言，拉丁系保守放行', () => {
  assert.equal(CU.isSameLang('这是一个中文句子，用来测试。', 'zh'), true);
  assert.equal(CU.isSameLang('這是一個繁體句子', 'zh'), true, '简繁同脚本视为相同');
  assert.equal(CU.isSameLang('これは日本語の文章です。', 'ja'), true);
  assert.equal(CU.isSameLang('한국어 문장입니다.', 'ko'), true);
  assert.equal(CU.isSameLang('Привет мир, это тест.', 'ru'), true);
  assert.equal(CU.isSameLang('Hello world, this is English.', 'zh'), false, '目标语言非拉丁系，英文应翻');
  assert.equal(CU.isSameLang('Hello world, this is English.', 'en'), false, '拉丁系目标语言无可靠判定，保守翻');
  assert.equal(CU.isSameLang('', 'zh'), false);
  assert.equal(CU.isSameLang('Hello', ''), false);
});

test('sortByViewport：可见的排最前，其余按到视口距离', () => {
  const mk = (name, top, bottom) => ({ name, rect: { top, bottom } });
  const items = [
    mk('below-far', 3000, 3100),
    mk('above', -800, -700),
    mk('visible-2', 100, 200),
    mk('below-near', 900, 1000),
    mk('visible-1', 10, 60),
    mk('no-rect', NaN, NaN),
  ];
  const out = CU.sortByViewport(items, { viewportTop: 0, viewportBottom: 800 }).map((x) => x.name);
  // 可见的距离都是 0，按稳定索引保持原序；然后视口下方近的、上方远的；无 rect 的排最后
  assert.deepEqual(out, ['visible-2', 'visible-1', 'below-near', 'above', 'below-far', 'no-rect']);
  // 少于 2 项原样返回
  assert.deepEqual(CU.sortByViewport([items[0]]).map((x) => x.name), ['below-far']);
});

test('内容脚本工具：语言代码归一化与名称', () => {
  assert.equal(CU.normalizeCode('zh-CN'), 'zh');
  assert.equal(CU.normalizeCode('zh-TW'), 'zh-Hant');
  assert.equal(CU.langLabel('ja'), '日语');
  assert.equal(CU.isRtl('ar'), true);
});

test('clampToViewport：拖动气泡时的视口钳制', () => {
  // 注意：跨 vm 领域返回的对象原型不同，这里展开放进当前领域再比较
  const box = (left, top, width = 300, height = 120) => ({
    ...CU.clampToViewport({ left, top, width, height, viewportWidth: 1000, viewportHeight: 800, margin: 8 }),
  });

  // 正常范围内不动
  assert.deepEqual(box(100, 100), { left: 100, top: 100 });
  // 拖出左上角 → 贴边
  assert.deepEqual(box(-50, -80), { left: 8, top: 8 });
  // 拖出右下角 → 保留 margin
  assert.deepEqual(box(5000, 5000), { left: 1000 - 300 - 8, top: 800 - 120 - 8 });
  // 小数会被取整
  assert.deepEqual(box(10.6, 20.4), { left: 11, top: 20 });
  // 气泡比视口还大（极端情况）→ 仍回到左上角 margin，不会变成负数
  const huge = {
    ...CU.clampToViewport({
    left: 500,
    top: 500,
    width: 1200,
    height: 900,
    viewportWidth: 1000,
    viewportHeight: 800,
      margin: 8,
    }),
  };
  assert.deepEqual(huge, { left: 8, top: 8 });
  // 非法输入（恢复上次保存的位置时可能遇到）
  assert.deepEqual(box(NaN, undefined), { left: 8, top: 8 });
});

test('内容脚本工具：文本过滤与站点匹配', () => {
  assert.equal(CU.looksTranslatable('A normal sentence.'), true);
  assert.equal(CU.looksTranslatable('https://x.com'), false);
  assert.equal(CU.matchSite('docs.example.com', ['example.com']), true);
  assert.equal(CU.matchSite('notexample.com', ['example.com']), false);
  assert.equal(CU.matchSite('a.b.example.com', ['https://example.com/foo']), true);
});

/* ------------------------------ 多 frame 路由（弹窗在 iframe 里的关键） ------------------------------ */

test('多 frame：顶层 frame「以为自己有焦点」时，也不能压过真正有输入框的子 frame', () => {
  // 这是「弹窗输入框捕获不到」的核心：tabs.sendMessage 只兑现第一个应答，
  // 而顶层 frame 会因为 hasFocus 为 true 抢答「没有输入框」。评分必须让子 frame 赢。
  const top = { frameId: 0, res: { ok: false, handled: false, info: { hasFocus: true, isTop: true, hasTarget: false, chars: 0 } } };
  const child = {
    frameId: 7,
    res: { ok: true, handled: true, kind: 'dom', info: { hasFocus: true, isTop: false, hasTarget: true, chars: 12, lastActivity: Date.now() } },
  };
  const best = pickBestResponse([top, child]);
  assert.equal(best.frameId, 7);
});

test('多 frame：封闭 Shadow DOM 的子 frame 同样胜出，且读到字符数计入评分', () => {
  const child = {
    frameId: 3,
    res: { ok: true, handled: true, kind: 'agent', info: { hasFocus: false, hasTarget: true, chars: 8 } },
  };
  const empty = { frameId: 5, res: { ok: false, handled: false, info: { hasFocus: true, hasTarget: false, chars: 0 } } };
  assert.equal(pickBestResponse([empty, child]).frameId, 3);
  assert.ok(scoreResponse(child) > scoreResponse(empty));
});

test('多 frame：都没干活时也能拿到最好的那个（用来给用户报错）', () => {
  const a = { frameId: 0, res: { ok: false, handled: false, info: { hasFocus: true, hasTarget: false } } };
  const b = { frameId: 4, res: { ok: false, handled: false, info: { hasFocus: false, hasTarget: false } } };
  const best = pickBestResponse([a, b]);
  assert.equal(best.frameId, 0); // 有焦点的那层更可能是用户所在的位置
  assert.equal(pickBestResponse([]), null);
  assert.equal(pickBestResponse([null, undefined, { frameId: 1, res: null }]), null);
});

test('多 frame：认领（claim）的有效期判定', () => {
  const now = 1_000_000;
  assert.equal(isClaimUsable({ frameId: 2, at: now - 1000 }, now), true);
  assert.equal(isClaimUsable({ frameId: 2, at: now - CLAIM_TTL - 1 }, now), false);
  assert.equal(isClaimUsable({ frameId: 2, at: now + 60_000 }, now), false); // 时钟跳变 → 别信
  assert.equal(isClaimUsable(null, now), false);
  assert.equal(isClaimUsable({ at: now }, now), false); // 没有 frameId
});

test('多 frame：自检汇总能区分「顶层/iframe」「普通元素/封闭影子根」「读到几个字」', () => {
  const rows = summarizeFrames([
    { frameId: 0, res: { ok: true, info: { isTop: true, hasFocus: true, hasTarget: true, kind: 'dom', tag: 'textarea', chars: 21, url: 'https://a.example/' } } },
    { frameId: 4, res: { ok: true, info: { isTop: false, hasFocus: false, hasTarget: true, kind: 'agent', tag: 'div(shadow)', chars: 7, url: 'https://widget.example/' } } },
    { frameId: 9, res: null },
  ]);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].top, true);
  assert.equal(rows[1].kind, 'agent');
  assert.equal(rows[1].chars, 7);
  assert.equal(rows[1].tag, 'div(shadow)');
});

/* -------------------- 会话生命周期（转写第二次报错的根因） -------------------- */

test('回归：abort 上一次请求的 controller 不能弄死「已缓存的翻译器」（第二次转写必须正常）', async () => {
  resetGlobals();
  const state = installSpecFakeTranslator();
  const { translateStream } = await import('../lib/engine.js');

  // 第 1 次请求（后台会为它建一个 controller）
  const c1 = new AbortController();
  const first = [];
  for await (const acc of translateStream({ text: 'Hello', source: 'en', target: 'zh', signal: c1.signal })) {
    first.push(acc);
  }
  assert.ok(first.length, '第一次应该有流式输出');
  assert.equal(state.created, 1);

  // 后台在收到新请求时会 abort 上一个 controller —— 老代码会把缓存的实例一起弄死
  c1.abort();

  // 第 2 次请求：必须仍然可用，而且**不该**重建实例（缓存有效）
  const c2 = new AbortController();
  const second = [];
  for await (const acc of translateStream({ text: 'World', source: 'en', target: 'zh', signal: c2.signal })) {
    second.push(acc);
  }
  assert.ok(second.length, '第二次也必须有流式输出（这就是原来的 bug）');
  assert.ok(String(second[second.length - 1]).includes('WORLD'), '第二次拿到的应当是自己的译文');
  assert.equal(state.created, 1, '会话作用域与请求解耦后，不该每次都重建翻译器');
  assert.equal(state.destroyed, 0, '请求结束不应该销毁会话');
  resetGlobals();
});

test('自愈：池里的实例被销毁后，下一次调用会自动重建并重试（不用重启扩展）', async () => {
  resetGlobals();
  const state = installSpecFakeTranslator();
  const { translate, __internals } = await import('../lib/engine.js');

  const first = await translate({ text: 'Hello', source: 'en', target: 'zh' });
  assert.ok(first.text);

  // 模拟「实例被外部弄死了」（任何未知原因：模型被卸载、被别的代码 destroy…）
  const entry = __internals.translatorPool.get('en>zh');
  const instance = await entry.promise;
  instance.destroy();

  const second = await translate({ text: 'World', source: 'en', target: 'zh' });
  assert.ok(second.text, '坏实例应该被摘掉并重建，而不是一直报错');
  assert.equal(state.created, 2, '应当重建了一次');
  resetGlobals();
});

test('用户主动取消不等于「会话坏了」：不重试、照实报 aborted', async () => {
  resetGlobals();
  installFakeTranslator();
  const { translate } = await import('../lib/engine.js');
  const ctrl = new AbortController();
  ctrl.abort();
  await assert.rejects(
    () => translate({ text: 'Hello', source: 'en', target: 'zh', signal: ctrl.signal, useCache: false }),
    (err) => err && err.code === 'aborted',
  );
  resetGlobals();
});

test('Nano：会话创建不再绑定请求 signal，请求结束不会把会话弄没', async () => {
  resetGlobals();
  const capture = installFakeNano();
  const { translate, __internals } = await import('../lib/engine.js');

  const c1 = new AbortController();
  const r1 = await translate({ text: 'Hello', source: 'en', target: 'zh', engine: 'nano', signal: c1.signal, useCache: false });
  assert.ok(r1.text);
  c1.abort(); // 后台会做的事

  const r2 = await translate({ text: 'World', source: 'en', target: 'zh', engine: 'nano', useCache: false });
  assert.ok(r2.text, '第二次也必须成功');
  assert.equal(__internals.nanoSessions.size, 1, '会话应当还在缓存里，不该被请求的 abort 清掉');
  assert.ok(
    capture.every((opts) => opts.signal === undefined),
    'create() 不该再收到请求的 signal（兑现后被 abort 就等于 destroy）',
  );
  resetGlobals();
});

/* ---------------- 扩展上下文失效（Extension context invalidated） ---------------- */

test('上下文检测：认识「Extension context invalidated.」及其同类错误', () => {
  assert.equal(CU.isContextInvalidated(new Error('Extension context invalidated.')), true);
  assert.equal(CU.isContextInvalidated({ message: 'Extension context invalidated.' }), true);
  assert.equal(
    CU.isContextInvalidated(new Error('Could not establish connection. Receiving end does not exist.')),
    true,
  );
  assert.equal(CU.isContextInvalidated(new Error('The message port closed before a response was received.')), true);

  // 别把普通错误误判成「扩展失效」
  assert.equal(CU.isContextInvalidated(new Error('NotAllowedError: user gesture required')), false);
  assert.equal(CU.isContextInvalidated(null), false);
  assert.equal(CU.isContextInvalidated(new Error('quota exceeded')), false);
});

test('上下文检测：区分「真的失效」和「后台瞬时断线」（后者绝不能弄死页面脚本）', () => {
  const alive = loadContentUtil({ alive: true });
  // 上下文还在：MV3 里这两条绝大多数是 Service Worker 重启造成的瞬时故障
  assert.equal(alive.isContextGone(new Error('The message port closed before a response was received.')), false);
  assert.equal(alive.isContextGone(new Error('Could not establish connection. Receiving end does not exist.')), false);
  // 普通业务错误更不该算
  assert.equal(alive.isContextGone(new Error('quota exceeded')), false);
  // 只有规范的 invalidation 文案才是「这份脚本没救了」
  assert.equal(alive.isContextGone(new Error('Extension context invalidated.')), true);

  // runtime.id 没了 = 扩展被重新加载/更新，什么错误都回不去了
  const gone = loadContentUtil({ alive: false });
  assert.equal(gone.isContextGone(new Error('The message port closed before a response was received.')), true);
  assert.equal(gone.isContextGone(new Error('quota exceeded')), true);
  assert.equal(gone.isContextGone(null), true);
});

test('上下文检测：给用户的说明必须是中文、且包含「刷新」这个动作', () => {
  const text = CU.staleText();
  assert.equal(typeof text, 'string');
  assert.match(text, /刷新/);
  assert.equal(/[A-Za-z]{6,}/.test(text.replace(/chrome:\/\/extensions/g, '')), false, '不要夹英文报错原文');
});

test('缓存：非字符串 text 也能读写（不抛错，且与同内容字符串同键）', async () => {
  resetGlobals();
  await putCache(12345, 'NUM', { engine: 'auto', source: 'auto', target: 'zh' });
  assert.equal(await getCached(12345, { engine: 'auto', source: 'auto', target: 'zh' }), 'NUM', '数字不该让 putCache 抛 TypeError');
  assert.equal(await getCached('12345', { engine: 'auto', source: 'auto', target: 'zh' }), 'NUM', '数字与其字符串形式应同键');
  await putCache('12345', 'STR', { engine: 'auto', source: 'auto', target: 'zh' });
  assert.equal(await getCached(12345, { engine: 'auto', source: 'auto', target: 'zh' }), 'STR', '后写覆盖前写');
  await putCache(null, 'NULL', { engine: 'auto', source: 'auto', target: 'zh' });
  assert.equal(await getCached(undefined, { engine: 'auto', source: 'auto', target: 'zh' }), 'NULL', 'null 与 undefined 视作同一个空串');
  resetGlobals();
});

/* ------------------------------ 设置消毒 ------------------------------ */

test('设置消毒：非法值被拒、合法值原样保留、超范围数字夹紧', () => {
  const cur = { ...DEFAULT_SETTINGS };
  assert.equal(sanitizeValue('targetLang', 'ja', cur.targetLang), 'ja');
  assert.equal(sanitizeValue('targetLang', 'zh-TW', cur.targetLang), 'zh-TW', '繁体代码要放行');
  assert.equal(sanitizeValue('targetLang', 12345, cur.targetLang), 'zh', '数字目标语言要被拒');
  assert.equal(sanitizeValue('targetLang', 'xx-YY', cur.targetLang), 'zh', '未知语言要被拒');
  assert.equal(sanitizeValue('inlineTargetLang', '', 'zh'), '', '空串 = 跟随主语言');
  assert.equal(sanitizeValue('targetLang', 'auto', cur.targetLang), 'zh', '目标语言不能是「自动检测」');
  assert.equal(sanitizeValue('inlineTargetLang', 'auto', 'zh'), 'zh', '转写目标语言不能是「自动检测」');
  assert.equal(sanitizeValue('sourceLang', 'auto', cur.sourceLang), 'auto', '源语言允许自动检测');
  assert.equal(sanitizeValue('tone', 'academic', cur.tone), 'academic', '学术语气必须能保存');
  assert.equal(sanitizeValue('maxNodes', 'abc', 3000), 3000, '字符串节点上限要被拒');
  assert.equal(sanitizeValue('maxNodes', 500, 3000), 500);
  assert.equal(sanitizeValue('maxNodes', 999999, 3000), 20000, '超范围要夹紧');
  assert.equal(sanitizeValue('inlineEnabled', 'yes', true), true, '字符串布尔要被拒');
  assert.equal(sanitizeValue('inlineInsert', 'copy', 'replace'), 'copy');
  assert.equal(sanitizeValue('inlineInsert', 'banana', 'replace'), 'replace', '枚举外的值要被拒');
  assert.equal(sanitizeValue('inlineNeverSites', ['a.com', 5, ' '], []).join(','), 'a.com', '列表里的脏项要滤掉');
  assert.equal(sanitizeValue('没有这个键', 1, 'x'), 'x', '未知键丢弃');
});

test('设置消毒：patch 只保留合法键，读 storage 时把脏值纠正回默认值', () => {
  const patch = sanitizePatch({ ...DEFAULT_SETTINGS }, { targetLang: 'ja', engine: 'nope', maxNodes: 'abc', bogus: 1 });
  assert.deepEqual(patch, { targetLang: 'ja', engine: 'auto', maxNodes: 3000 });
  const out = sanitizeSettings({ targetLang: 42, maxNodes: 'x', inlineMode: 'weird', glossary: 'a=b', bogus: 1 });
  assert.equal(out.targetLang, 'zh');
  assert.equal(out.maxNodes, 3000);
  assert.equal(out.inlineMode, 'button');
  assert.equal(out.glossary, 'a=b');
  assert.equal('bogus' in out, false, '不该把未知键带出来');
  assert.equal(out.skipSameLang, true, '没提到的键应保持默认值');
});

test('赞助链接：中文界面把爱发电排前面，英文界面把 Ko-fi 排前面', () => {
  const zh = orderedSponsorLinks('zh-CN');
  const en = orderedSponsorLinks('en');
  assert.equal(zh.length, 2, '两个渠道都应展示');
  assert.equal(en.length, 2, '两个渠道都应展示');
  assert.ok(zh[0].url.includes('ifdian.net'), 'zh-CN 第一个应是爱发电');
  assert.ok(en[0].url.includes('ko-fi.com'), 'en 第一个应是 Ko-fi');
  assert.ok(zh.some((x) => x.url.includes('ko-fi.com')), '切语言不该丢掉另一个渠道');
  assert.ok(en.some((x) => x.url.includes('ifdian.net')), '切语言不该丢掉另一个渠道');
});

/* ------------------------------ 运行 ------------------------------ */

let passed = 0;
const failures = [];
for (const { name, fn } of tests) {
  try {
    await fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failures.push({ name, err });
    console.log(`  ✗ ${name}\n    ${err && err.message}`);
  }
}
resetGlobals();
console.log(`\n${passed}/${tests.length} 通过${failures.length ? `，${failures.length} 失败` : ''}`);
if (failures.length) process.exitCode = 1;
