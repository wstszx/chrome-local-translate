# Chrome Web Store 上架材料（当前：1.5.14 已公开 / 1.5.15 已提交审核，Pending review）

> **2026-12-11 更新（同日第二发 1.5.15）**：1.5.14 已审核通过并已公开（2026-12-11 核对控制台时 Draft = Published = 1.5.14，无待审草稿）。同日把两项新更新以 **1.5.15** 提审：①气泡「✨ 大模型重译」（`c445c30`）：默认仍走快的小翻译模型，译文不满意时可对当前选区强制 `engine=nano` 用 Gemini Nano 重译；短文本走 `lt-stream` 流式边出字边显示，长文本回退分块整段请求；Nano 会话未指定 temperature 时优先 `samplingMode: 'most-predictable'` 贪心采样（确定性输出 + 支持的 Chrome 上启用 MTP 推测解码）；悬停/聚焦按钮经新增 `lt:nano-warmup` 后台命令提前建好会话（`warmNanoSession`，background/offscreen 同步接线）。按钮放在正文区下方的文字胶囊，不再挤占标题行。②气泡改版去「AI 味」（`96055eb`）：去掉蓝紫渐变标题栏、玻璃胶囊徽章与 Emoji 图标，改为中性深色面板 + 发丝线分隔的透明标题行、纯文字元信息（语言对 · 引擎）、统一细描边 SVG 图标（定位/音量/复制/灯泡/关闭，含 `aria-label`）、原文区浅灰底圆角块；徽章截断与按钮防压缩规则保留。测试全绿（DOM 95/95、引擎 74/74、后台 17/17，含新增✨流式、预热、贪心优先用例）。已打包 `dist-store/chrome-local-translate-1.5.15.zip`（29 条目），`npm run validate` 通过。已于 2026-12-11 经日常 Chrome 登录态（chrome-devtools MCP）上传（核对 Draft = 1.5.15、Published = 1.5.14）并在 `/edit/listing` 点 Submit for review（自动发布保持勾选）；状态页现为 **Status: Pending review / This draft is pending review**。

> **2026-12-11 记录**：1.5.13 已审核通过并已公开（2026-12-11 核对控制台时 Draft = Published = 1.5.13）。同日修复**划词气泡要点两次才消失** bug 并以 **1.5.14** 提审：点在按钮/链接/图片等不会折叠选区的元素上（或页面拦截 mousedown 默认行为）时，mousedown 已按「点气泡外」收起气泡，随后的 mouseup 发现选区未变、误以为新划词，又把气泡弹了回来，要再点一次普通空白处（选区被折叠）才消失。1.5.14 修复（`c391cec`）：mousedown 捕获阶段拍选区快照，同次点击的 mouseup 若选区未变则不弹回（拖选新文字时选区变化会自动作废快照）；选区被折叠/清空（点空白处、页面脚本清选区等）经 mouseup 与 selectionchange 立即收起气泡；在气泡内选字/拖动不误关（含 selectionchange 异步晚到的宽限期处理）。新增 2 条回归测试（`tests/test-ui-dom.mjs`），真实浏览器多落点场景（空白/按钮/链接/输入框/拦截 mousedown 的页面）验证通过。已打包 `dist-store/chrome-local-translate-1.5.14.zip`（29 条目），`npm run validate` + `npm test` + `npm run test:dom`（94/94）通过。顺带把 `store-upload.mjs`/`store-submit.mjs` 里残留的 1.5.10 硬编码改为从 manifest 读版本号。已于 2026-12-11 经日常 Chrome 登录态（chrome-devtools MCP）上传（核对 Draft = 1.5.14、Published = 1.5.13）并在 `/edit/listing` 点 Submit for review（自动发布保持勾选）；状态页现为 **Status: Pending review / This draft is pending review**。

> **2026-12-07 记录**：1.5.12 已审核通过并已公开（用户确认；仓库侧记录以控制台为准）。同日修复一处**右键菜单注册失败** bug 并打出 **1.5.13**：`background.js` 中 `chrome.contextMenus.removeAll()` 在部分 Chrome 版本上仅支持回调、不返回可等待 Promise，原实现 `await removeAll()` 未真正等待删除完成就开始 `create()`，导致每一项都报 “Cannot create item with duplicate id”，菜单无法注册。1.5.13 修复：将 `removeAll/create` 封装为回调式 Promise 并显式串行执行，消费 `runtime.lastError`，并为 `setupMenus()` 增加并发去重守卫（`_setupMenusPromise`）。回归测试已覆盖（`tests/test-background.mjs`）。已打包 `dist-store/chrome-local-translate-1.5.13.zip`（29 条目），`npm run validate` + `npm test` + `npm run test:dom` 通过。

> **2026-12-01 更新**：1.5.11 已审核通过并公开（控制台 Status: Published - public，Published = Draft = 1.5.11）。同日修复一个**线上严重 bug** 并以 **1.5.12** 提审：`background.js` 使用了 19 处 `bgMsg()` 但该函数从未定义（对照 `osMsg`/`uiMsg` 漏加了 background 版本），导致 `setupMenus()` 在 `onInstalled`/`onStartup` 时抛 `ReferenceError`、**右键菜单从未注册成功**——商店已发布的 1.5.10 与 1.5.11 均带此 bug（校验过两个 zip：uses=20 / definition=0）。1.5.12 内容：补上 `bgMsg` helper（i18n + 英文兜底 + `{key}` 占位替换）、补上缺失的 `lt:rewrite-input` 消息路由（侧边栏可直接触发输入框转写，与快捷键同款「探路 → 选赢家 → 写入」逻辑）、测试的假 chrome 补 zh_CN `i18n` mock（顺带校验语言包键存在）。包：`dist-store/chrome-local-translate-1.5.12.zip`（29 条目、186 KB）；`npm run test:all` 全绿（74/74 + 16/16 + 92/92）。已于 2026-12-01 经 chrome-devtools MCP 用日常 Chrome 登录态上传（核对 Draft = 1.5.12）并在 `/edit/listing` 点 Submit for review（自动发布保持勾选）；状态页现为 **Status: Pending review / This draft is pending review**。

> **2026-11-30 记录**：仓库递增到 **1.5.11** 并打包 `dist-store/chrome-local-translate-1.5.11.zip`（29 条目、186 KB、validate + `npm run test:all` 全绿：74/74 + 16/16 + 92/92）。内容仅一项：打赏区优化 —— 爱发电链接在英文界面显示为 `Aifadian (China)`、按界面语言排序（中文优先爱发电 / 其他语言优先 Ko-fi）、赞助链接加 `title`/`aria-label` 无障碍说明；**新增设置页「支持这个项目（可选）」卡片**（两个清晰的胶囊按钮，选项页会跳到设置页）并把 popup 底部链接改成小胶囊，解决入口太隐蔽的问题。补了单元 + DOM 测试。**已于 2026-11-30 通过日常 Chrome 的商店后台登录态上传并提交审核**（调试实例未开，改用 chrome-devtools MCP 操作）：先核对 Draft = 1.5.11，再在 `/edit/listing` 点 Submit for review，确认弹窗保持「自动发布」勾选。状态页现为 **Status: Pending review / This draft is pending review**；公开版仍是 1.5.10，审核通过后自动发布为 1.5.11。

> **2026-11-27 记录**：1.5.10 已通过已登录的调试 Chrome（CDP 9222）上传至商店控制台，Draft 确认 1.5.10 后已点击 Submit for review 并确认「自动发布」。用户于 2026-11-30 确认审核已通过并公开。包：`dist-store/chrome-local-translate-1.5.10.zip`（29 条目、184 KB）。内容：**B3 批内去重**、**D1 只翻正文**（新设置 `skipChromeUI`，默认跳过导航/页脚/Cookie 横幅）、打赏区「赞助作者」本地化前缀（`32655f7`）、GitHub Sponsors 占位清理（`2153690`）、Playwright E2E 基建（`tests/e2e.mjs`，不进包）。发版说明曾提示：D1 默认开启会改变行为 —— 导航/页脚不再被翻译。


> 包（本地构建产物）：`dist-store/chrome-local-translate-1.5.8.zip`（manifest.json 在包根；含 MV3 i18n `_locales/en`、`_locales/zh_CN`，`default_locale: "en"`）。**注意：本地在 1.5.8 提审后继续有提交并可能重建过 zip，勿将当前本地 zip 误当作已提交审核的 draft 包。**
> 校验/测试（本地仓库当前状态）：`npm run validate`、`npm test` 通过。
> 商品：Listing 默认显示名 `Local Translate – On-Device AI`（ID `ncenacdchlmblbdlljdkjjhhnjimmeje`，发布者 `mywstszx`）
> 控制台：https://chrome.google.com/webstore/devconsole/6482309c-c541-4e2e-9f85-ba5b5fb25664/ncenacdchlmblbdlljdkjjhhnjimmeje/edit

## 当前控制台状态（2026-12-11 记录；以控制台为准）
- **Status**：1.5.14 已审核通过并已公开；1.5.15 已上传并提交审核（Pending review，自动发布已勾选），审核通过后自动发布。
- **Package**：目标 Draft **1.5.15**（本地已打包 `dist-store/chrome-local-translate-1.5.15.zip`）；Published 应为 **1.5.14**（以控制台为准）。Languages: English, Chinese (China)。
- **Store listing**：1.5.7/1.5.8 阶段已使用正式英文本地化名与图（英文素材记录见下），补充了隐私/权限说明的中英文基准（本次按版本提交时一并核对）。
- **Privacy / Distribution**：已按单一用途、权限理由、Remote code = No 等要求填写（后续使用后台验证信息；控制台手动/脚本可更新，建议按本文“商店控制台权限与隐私说明（中英文）”校对）。
- **Submission checklist**：按本次版本重新提交。
## 距离上次核对后（1.5.8 已审核通过）
- ? 1.5.8 已审核通过并已发布（2026-11-23 确认商店页展示 1.5.8 与 en/zh-CN 本地化标题）。
- ? 将 `499c781` 之后的改动打包为 **>1.5.8** 的新版本（1.5.9 已调版本号、构建上传并提交审核并通过，2026-11-23 提交，2026-11-26 确认已公开）。
- ? 将打赏入口、本地化前缀和 GitHub Sponsors 占位修复打包为 1.5.10（`32655f7`、`2153690`）并上传+提交审核（2026-11-27）。
- ? 1.5.10 审核通过并已发布（用户 2026-11-30 确认）。
- ? 1.5.11（打赏区本地化/无障碍优化 + 设置页支持卡片）已上传并提交审核（2026-11-30）；2026-12-01 确认审核通过并已公开。
- ? 1.5.12（修复 bgMsg 未定义导致右键菜单从未注册 + 补 lt:rewrite-input 路由）已上传并提交审核（2026-12-01）；用户确认已审核通过并已公开。
- ? 1.5.13（修复 contextMenus.removeAll 回调式实现下未等待删除完成导致重复 id、菜单注册失败）已上传+提交审核（2026-12-07），已审核通过并公开（2026-12-11 核对控制台）。
- ? 1.5.14（修复划词气泡点空白处要点两次才消失：mouseup 在选区未变时把已收起的气泡弹回）已上传+提交审核（2026-12-11），已审核通过并公开（2026-12-11 核对控制台）。
- ? 1.5.15（气泡✨大模型重译 + Nano 流式/贪心采样/悬停预热 + 气泡改版去 AI 味）已 bump/打包/上传+提交审核（2026-12-11，Pending review）。
- 待办：1.5.15 审核通过后补记公开时间并更新本文件状态。
- 如需要解决 “Enhanced Safe Browsing: not trusted” 提示，可在后台控制台核对账号信息、权限/隐私说明与打包内容的解释与截图一致（透明披露有助于建立信任，无法直接控制该横幅显示）。


## 1. 包与测试（下次版本提交流程）
- **Zip**：从仓库根目录打包生成 `dist-store/chrome-local-translate-<version>.zip`（根含 `manifest.json`；包含 `_locales/`、`lib/`、`content/`、`sidepanel/`、`popup/`、`offscreen/`、`icons/`、`background.js` 等运行时文件；不含 `node_modules/`、`tests/`、`demo/`、`docs/` 等开发/文档文件）。
- **校验**：`npm run validate`（版本一致、默认快捷键、Service Worker import）。
- **测试**：`npm test`。

## 2. Store listing（中英双语，控制台已配置/可复用）

### 中文（zh-CN）
- **名称（来自 package）**：本地翻译 · 设备端离线翻译
- **简介（来自 package）**：使用 Chrome 内置设备端本地模型进行离线翻译：划词即译、整页翻译、输入框转写，支持术语表与语气控制。无需 API Key，文本不出本机。
- **分类**：Productivity（生产力工具）/ Tools（工具）
- **隐私权政策**：`https://chrome-local-translate-privacy.wstszx.workers.dev/privacy.html`

### English（en, default）
- **Title (from package)**：Local Translate – On-Device AI
- **Summary (from package)**：Private offline translation with Chrome's on-device AI. Translate selections, pages, and input text. No API key; data stays local.
- **Category**：Productivity / Tools
- **Detailed description (reference)**：Translate privately with AI that runs on your device.

  Local Translate helps you understand and rewrite text without sending page content to external translation servers. Use Chrome's on-device AI to translate selected text, full pages, and text you type — all inside your browser.

  Key features
  - Translate selected text instantly on the page
  - Translate full pages while browsing
  - Inline input translation and rewriting (select text in a text field, then press Alt+Shift+Enter)
  - Side panel and popup for quick translation workflows
  - Works with Chrome’s on-device AI (availability depends on your device, Chrome version, and supported languages)
  - No account required

  Privacy-first by design
  - Designed for on-device translation when Chrome’s built-in AI is available
  - No API key required
  - Page content is not sent to the developer’s servers for translation

  Notes
  - On-device AI availability and language support depend on your Chrome version, device capabilities, and Google’s model availability.
  - Some features may require a compatible Chrome version and supported hardware.

## 3. 素材与文档
- **图标**：`icons/icon-16/32/48/128.png`（包内）
- **截图（仓库中的上传素材）**：
  - `dist-store/store-promo-en-1-selection.png`（1280×800）
  - `dist-store/store-promo-en-2-dual.png`（1280×800）
  - `dist-store/store-promo-en-3-inline.png`（1280×800）
  - `dist-store/store-promo-en-4-popup.png`（1280×800）
  - `dist-store/store-promo-1-inpage-selection.png`（1280×800）
  - `dist-store/store-promo-2-inpage-dual.png`（1280×800）
  - `dist-store/store-promo-3-inpage-inline.png`（1280×800）
- **宣传图 / 宣传视频**：未提供（可选）
- **相关文档**：`privacy.html`（隐私政策页源码；线上托管 URL 见上）、`README.md`、`dist-store/STORE_SUBMISSION.md`、`.github/workflows/release.yml`、`.gitignore`

## 4. 商店后台权限与隐私说明（建议文案，粘贴时请按控制台字段与实际行为核对）

### 4.1 Single purpose / 单一用途
- **EN**: Provide on-device translation and rewriting for web content: translate selected text, full pages, and text in input fields using Chrome’s built-in AI (Translator / Language Detector / Prompt API). Optional controls such as glossary, tone, translation history, and per-site preferences run locally to support this purpose.
- **中文**：提供网页内容的设备端本地翻译与转写：使用 Chrome 内置 AI（Translator / Language Detector / Prompt API）翻译选中文本、整页内容和输入框文本；术语表、语气、翻译历史与站点偏好等可选功能均在本地运行，仅用于支持上述翻译用途。

### 4.2 Permission justification / 权限用途说明
- **`storage`**
  - **EN**: Stores user settings (engine, target language, display mode, glossary/tone options), per-site preferences/rules, translation cache, and translation history locally to provide core functionality.
  - **中文**：在本地保存用户设置（引擎、目标语言、显示模式、术语表/语气选项）、站点偏好/规则、译文缓存和翻译历史，用于提供扩展核心功能。
- **`contextMenus`**
  - **EN**: Adds context menu actions so users can trigger translation from the right-click menu.
  - **中文**：添加右键菜单操作，便于用户通过右键菜单触发翻译。
- **`sidePanel`**
  - **EN**: Opens the extension side panel UI for translation, settings, history, and diagnostics.
  - **中文**：打开扩展侧边栏界面，用于翻译、设置、历史与诊断。
- **`offscreen`**
  - **EN**: Creates an offscreen document as a local host for on-device AI/model operations required by the extension architecture (service worker/background coordination). No remote server processing is involved.
  - **中文**：创建离屏文档作为扩展架构所需的本地 AI/模型操作宿主（与后台 service worker 协同）。不涉及远程服务器处理。
- **`activeTab`**
  - **EN**: Grants temporary access to the active tab when the user explicitly invokes the extension (toolbar action, context menu, or shortcut) so it can read the selected/page/input content the user asked to translate and display results in that tab.
  - **中文**：当用户主动调用扩展时（工具栏按钮、右键菜单或快捷键），授予对当前活动标签页的临时访问，以读取用户请求翻译的选中内容/页面内容/输入内容并在该页显示结果。
- **`scripting`**
  - **EN**: Injects packaged extension scripts/UI into pages on user action to provide in-page translation bubbles, full-page translation overlays, and inline input rewriting. Scripts are bundled with the extension (no remote code).
  - **中文**：在用户触发时向页面注入随扩展打包的脚本与 UI，用于提供页内翻译气泡、整页翻译覆盖层和输入框内转写。脚本均随扩展打包（无远程代码）。
- **Host permissions: `<all_urls>`**
  - **EN**: Required because users may choose to translate content on any website they visit. The extension needs host access to inject its translation UI/content scripts on arbitrary pages (and, where applicable, embedded frames) to perform selection translation, full-page translation, and in-field rewriting. Access is limited to providing the extension’s translation features; page content is processed locally with Chrome’s built-in on-device AI and is not transmitted to the developer or third-party servers.
  - **中文**：由于用户可能在其访问的任意网站上请求翻译，扩展需要主机访问权限以在任意网页（以及适用时的嵌入式框架）注入翻译 UI/内容脚本，从而实现划词翻译、整页翻译和输入框转写。该访问仅用于提供翻译功能；页面内容通过 Chrome 内置设备端 AI 在本地处理，不会传输给开发者或第三方服务器。
- **Content script `content/agent.js` (`"world": "MAIN"`, `run_at: "document_start"`, `all_frames` / `match_about_blank` / `match_origin_as_fallback`, `<all_urls>`)**
  - **EN**: Declared to run early in the page’s main world so the extension can interact with page inputs/editors that may use closed Shadow DOM or other page-context behaviors required for reliable inline rewriting/translation in text fields across sites and frames. It is part of the packaged extension, used only to enable local translation/rewriting features, and does not upload page data.
  - **中文**：声明在页面主世界（MAIN world）于 `document_start` 尽早运行，以便在各网站及框架中可靠地支持输入框/编辑器的内联转写与翻译（包括使用 closed Shadow DOM 等页面上下文行为的场景）。该脚本随扩展打包，仅用于实现本地翻译/转写功能，不上传页面数据。

### 4.3 Privacy / data use / remote code（核对要点）
- **Remote code**：`No`（无 `eval`、不加载远程脚本/Wasm；推理使用 Chrome 内置 API 与打包代码）。
- **Data collection/transmission**：扩展不向开发者或第三方收集/出售/传输个人数据；翻译在本地完成；设置/站点偏好/缓存/历史等仅本地存储（并受用户浏览器同步设置影响时如实披露）。
- **Privacy policy URL**：`https://chrome-local-translate-privacy.wstszx.workers.dev/privacy.html`（确保托管内容与实际行为、后台披露一致）。

## 5. 提交前核对清单（下次版本复用）
- [ ] 确认 Developer account / 联系方式 / 隐私权实践无阻塞项。
- [ ] 递增版本号（`manifest.json` + `package.json` 同步）并更新本文件状态。
- [ ] 重新生成 zip，执行 `npm run validate` + `npm test`。
- [ ] 上传 zip → 保存草稿 → 核对 Package / Listing / Privacy / 权限说明 → 提交审核。
- [ ] 审核通过后补记：公开版本号、发布时间、Listing URL/截图与用户反馈摘要。

## 6. 本地仓库记录
- `origin/main` 已包含 1.5.8 打包/提审相关提交（如 `499c781`）及后续本地化/合规文档修补提交；请以 `git log` 与控制台实际已发布/审核版本为准区分“仓库代码”与“商店线上包”。
- `docs/plans/`、`docs/superpowers/` 等为本地计划/文档（可能未跟踪或未纳入发布包），不属于扩展运行时文件。
