# Cockpit v1.6.6 原生预测路径拆解

本文区分三件事：NextPromptLab 的快捷方式/启动协调器、已经实现的 26.1215 / 26.1218 live attach 路径，以及 Cockpit v1.6.6 还包含的 cold-start browser preload/Rspack 完整路径。后两者最终都把预测服务交给 Codex 原生 `cumberbatch` 编辑器插件；都没有自写灰字、Tab 或草稿事务。

固定上游为提交 [`bb68502ad7ea9a04fc86965e2622787ae8a7470d`](https://github.com/jlcodes99/cockpit-tools/tree/bb68502ad7ea9a04fc86965e2622787ae8a7470d)。

## 本版实现的调用图

```text
NextPromptLab.exe “安装或更新入口”
  ├─ 检测 OpenAI.Codex 主包并只读检查当前资源合同
  ├─ 扫描桌面/开始菜单/任务栏/快速启动中现有 Codex .lnk
  ├─ 逐项原字节备份 + SHA-256 format 2 事务记录
  └─ 原子替换为 NextPromptLab.exe --launch-codex；缺少入口时询问是否创建
       │
       └─ 每次启动重新解析当前 AppX 包与主 Application Id
            ├─ 静态合同不匹配：停用预测，提示原因并提供原版启动选择
            ├─ 拒绝复用已经运行、未开放 CDP 的 ChatGPT.exe
            ├─ 127.0.0.1:0 动态保留端口
            ├─ Invoke-CommandInDesktopPackage → NextPromptLabHost.exe
            │    └─ GUI 助手 CREATE_NO_WINDOW 启动包内 PowerShell → Codex
            └─ nextpromptlab.mjs --wait-ms 60000
                 │
                 ▼
已经显式开放 CDP 端口且接口匹配的 Codex
  │
  ├─ GET 127.0.0.1:PORT/json/list
  │    └─ 精确选择唯一的 app://-/index.html page/webview
  │
  └─ CDP WebSocket
       ├─ Page.enable → Page.getFrameTree
       ├─ Runtime.enable → 主 frame 的默认 execution context
       └─ Runtime.evaluate：装载 live runtime
            ├─ predictions.js
            ├─ predictions_rspack.js
            ├─ predictions_live.js
            └─ service_rspack.js
                 │
                 └─ verifyRequestedDocument()
                      └─ 严格 CSP：predictions_live.install(document.scripts)
                      ├─ 定位页面已加载的 Rspack runtime entry
                      ├─ 读取已加载模块缓存
                      ├─ 定位原生 ProseMirror
                      ├─ 从 React Fiber 祖先链取得直接 scope 或 context.scope
                      ├─ 取得 managerForHost 与原生预测偏好 signal
                      ├─ 订阅内存预测开关；当前接管有效时恢复原生刷新清除的启用值
                      └─ 用 Proxy 代理 appServices.cumberbatch 的两个方法
                           │
                           ├─ isEnabledByRemoteConfig()
                           └─ requestUserMessagePrediction(target)
                                ├─ 校验 local/API-key/主会话/当前轮次/idle
                                ├─ thread/resume(excludeTurns: true)
                                ├─ thread/sample(expectedTurnId, disableMcp, ...)
                                ├─ 校验 responseId/sourceTurnId/提供方/当前状态
                                └─ 返回原生 prediction result
                                     │
                                     └─ 原生 cumberbatch
                                          ├─ 显示灰字
                                          ├─ Tab 写入可编辑草稿
                                          ├─ 保持 IME/非空草稿保护
                                          └─ 不自动提交消息
```

### 0. Windows 入口事务与启动协调

[`windows/NextPromptLab.ps1`](../windows/NextPromptLab.ps1) 只检测 `OpenAI.Codex` 主包，不用 `CodexPrimaryRuntime` 版本代替客户端版本。0.9 使用两层合同检查，版本号只用于诊断。安装、普通启动、包助手和包内最终启动均重新分析当前资源；静态不匹配返回 21，不启动预测服务。静态通过之后，控制器先在当前页面执行只读 probe，接口全部通过才 install；失败不改原生服务。GUI 可在用户明确选择后通过系统 AppsFolder 启动原版 Codex。

静态检查和 live-v4 共同读取 `prediction-contracts.json`。26.1215 使用原有七个角色映射；26.1218 使用 `zEAl.J / ppbW.S / J3me.appServices / tR6j.V / U8qn.C / B1S1.W / K9HU.u`。26.1218 的静态资源沿 `yCWC → CFFJ → wkLk` 启动依赖和运行时 JS 路径映射读取，要求依赖与资源路径匹配。live probe 仅从页面已加载的缓存中核对完整映射，不触发未加载模块。缺失、混合或多组同时匹配都不安装。

快捷方式安装把匹配到的原文件完整复制到 `%LOCALAPPDATA%\NextPromptLab\shortcut-v1`，记录每项路径、原始存在状态、原始 SHA-256 和受管 SHA-256。整组冲突预检后，在各快捷方式所在目录原子替换。事务互斥和阶段记录支持中断后重试或还原；format 1 旧备份可以迁移。还原逐项验证字节哈希，冲突时保留用户或更新器的新内容。用户选择创建以及后来固定到任务栏的受管副本没有原版文件，还原时删除。

扫描覆盖经典 `.lnk`，不修改 Windows 打包应用注册或开始菜单虚拟固定项。桌面和任务栏缺少入口时，GUI 分别弹出默认“否”的创建建议。任务栏建议打开入口位置，由用户执行 Windows 的固定操作。

启动阶段不把版本化的 `WindowsApps` 路径固化进 `.lnk`。协调器重新读取包注册和 Manifest 中唯一的主 `ChatGPT.exe` Application，使用动态回环端口和包身份 helper 传递 CDP 参数，再由 `attachLiveControllerWhenReady()` 有界等待页面。CDP 断开会结束控制器；已有 Codex 单实例时则要求先退出，避免新参数被旧进程吞掉。

### 1. CDP 发现与上下文选择

[`live-controller.mjs`](../live-controller.mjs) 只接受 `1..65535` 的显式端口。它读取 `/json/list`，要求目标 URL 精确为 `app://-/index.html`，WebSocket 必须仍是相同端口上的 `127.0.0.1`，且只能匹配一个 `page` 或 `webview`。

连接后，控制器执行 `Page.enable`、`Page.getFrameTree` 与 `Runtime.enable`，再等待属于主 frame 的 default execution context。它不使用任意 iframe，也不把脚本广播到其他页面。

### 2. live runtime 装载

控制器在当前 execution context 中建立带唯一 owner 的 `window.__cockpitEnhancements` 状态，然后装载：

- [`runtime/cockpit/predictions.js`](../runtime/cockpit/predictions.js)
- [`runtime/cockpit/predictions_rspack.js`](../runtime/cockpit/predictions_rspack.js)
- [`runtime/cockpit/predictions_live.js`](../runtime/cockpit/predictions_live.js)
- [`runtime/cockpit/service_rspack.js`](../runtime/cockpit/service_rspack.js)

控制器先调用 `predictions_live.probe()` 核对实际 profile，再调用 `service_rspack.verifyRequestedDocument()`，由上游判定当前页面是否满足 live route；在支持的严格 CSP 页面上，它再调用 `predictions_live.install()`。安装返回的 profile 必须与 probe 一致。本版虽然装载 Rspack 变换器用于合约校验，但没有 Fetch 响应桥，因而不会在当前文档发布部分变换结果。

控制器不调用 `Page.addScriptToEvaluateOnNewDocument`，因此这里只影响当前文档。owner 冲突、已有其他 prediction owner、脚本不完整或执行结果不可序列化都会停止安装并清理。

### 3. current/live attach

上游 [`predictions_live.js`](https://github.com/jlcodes99/cockpit-tools/blob/bb68502ad7ea9a04fc86965e2622787ae8a7470d/src-tauri/src/modules/codex_app_enhancements/predictions_live.js) 是 26.1215 已加载页面的短路径：

1. 从页面脚本中唯一确定 runtime entry；
2. 只导入该页面已经使用的 entry，并取得其 `__webpack_require__`；
3. 检查固定模块合约、原生预测 gate、`composer-predictions-enabled` 设置、manager accessor 和可写的 `appServices.cumberbatch`；
4. 从 `.ProseMirror[contenteditable="true"]` 的 React Fiber 祖先链取得对应 scope；
5. 验证当前 manager 是 local API-key；
6. 向 prediction runtime 注册 `managerForHost`、native preference reader 和 `sampleViaManager: true`；
7. 用 Proxy 只替换 `isEnabledByRemoteConfig` 与 `requestUserMessagePrediction`，其余原生服务成员原样转发；
8. 只改内存中的 prediction gate，不写持久化偏好。

本项目在上述路径上增加完整 profile 选择和只读 probe，并以页面能力替代安装阶段的认证状态限制。自定义提供方返回空认证方式仍可接入，具体请求路由由原生运行时判断。如果编辑器尚未挂载，runtime 返回 `prediction-editor-pending`；控制器在统一启动时限内重试，接口不匹配则立即终止。

### 4. native service 与采样

[`runtime/cockpit/predictions.js`](../runtime/cockpit/predictions.js) 对应上游 [`predictions.js`](https://github.com/jlcodes99/cockpit-tools/blob/bb68502ad7ea9a04fc86965e2622787ae8a7470d/src-tauri/src/modules/codex_app_enhancements/predictions.js)。原生 composer 的 live 或 catch-up 调用进入 `serviceFor()` 后，runtime 才执行采样：

1. 校验 host、generation trigger、原生开关、账号路径和 runtime owner；
2. 通过 manager 读取 follow-up context、latest turn 和 cached metadata，拒绝副聊天、临时会话、计划模式、非 owner、运行中或已过期的轮次；
3. `thread/resume({threadId, excludeTurns:true})` 再次确认模型、提供方、线程 ID 和 idle 状态；
4. `thread/sample` 使用同一源线程与 `expectedTurnId`，携带 `composer_predictions` 元数据、低推理强度和 `disableMcp:true`；
5. 校验真实 `responseId`、匹配的 `sourceTurnId`、最终授权、提供方与源轮次；
6. 解析只含 `suggestion` 的 JSON，返回原生 prediction result。

同一源轮次去重，每个线程最多一个在途请求，期限为 45 秒。新轮次、账号变化、开关关闭、owner 变化或 dispose 会取消并丢弃迟到结果；失败不会换另一条传输自动重试。

`disableMcp` 只是在支持该选项的增量工具窗口中禁用 MCP，不能被描述为所有服务端路径上的绝对工具禁令。

### 5. 原生编辑器拥有最终行为

NextPromptLab 从不直接操作 ProseMirror 文档。返回值交回原生 `cumberbatch` 后，由 Codex 自己完成：

- 灰字的布局与可见性；
- Tab 接受和 Escape/编辑状态处理；
- IME composition 保护；
- 非空草稿、焦点和会话切换校验；
- 将建议写成可继续编辑、但尚未发送的草稿。

因此 [`predictions.mjs`](../predictions.mjs) 只保留为旧 sampler 兼容入口，不参与上述调用图。

### 6. 释放

Ctrl+C、SIGTERM 或库调用 `controller.dispose()` 时：

1. `predictions.runtime.dispose()` 取消在途任务；
2. `predictions_live.dispose()` 恢复原始 `appServices.cumberbatch` 与原 gate；
3. 控制器恢复安装前的 `__cockpitEnhancements`；
4. 关闭本地 CDP WebSocket。

控制器不会关闭 Codex 进程，也不会导航或刷新页面。由指定入口启动的 Codex 退出时，CDP 断开会结束启动协调器。

## Cockpit 的 cold-start 完整路径

Cockpit v1.6.6 为严格 CSP、API Service/bound OAuth 和首次文档提供了更早的 browser preload 路径。本节描述上游行为，不代表 NextPromptLab 0.6 已完整实现。

```text
Cockpit 配置与已验证 profile
  └─ codex_app_enhancements::run_profile
       └─ browser_preload worker 连接 Browser CDP
            ├─ Target auto-attach / waitForDebugger
            ├─ Runtime.addBinding(__cockpitSendPredictionChunks)
            ├─ Fetch.enable(app://-/assets/async/*.js, Script)
            └─ Page.addScriptToEvaluateOnNewDocument
                 └─ startup_preload.js 同步读取 index.html/entry chunks
                      └─ predictions_rspack.prepareSameOrigin(...)
                           ├─ 完整识别 initial/composer/host/settings
                           ├─ 26.1212 要求 6 个 split chunks，其余布局要求 4 个
                           └─ 一次性发布全部变换后模块及随机 token
                                └─ Rust predictions_preload 校验
                                     ├─ token、owner execution context 和 frame
                                     ├─ 精确 app://-/assets/async/<id>.<hash>.js
                                     ├─ chunk id/header、大小、数量、无重复
                                     └─ Fetch.fulfillRequest 仅替换已验证请求
                                          └─ 原 canonical URL import
                                               └─ 模块标记齐全后 setReady(true)
```

对应上游文件：

- 启动与 profile 生命周期：[`codex_app_enhancements.rs`](https://github.com/jlcodes99/cockpit-tools/blob/bb68502ad7ea9a04fc86965e2622787ae8a7470d/src-tauri/src/modules/codex_app_enhancements.rs)
- Browser CDP 预载与 Fetch 响应：[`browser_preload.rs`](https://github.com/jlcodes99/cockpit-tools/blob/bb68502ad7ea9a04fc86965e2622787ae8a7470d/src-tauri/src/modules/codex_app_enhancements/browser_preload.rs)
- 发布批次校验：[`predictions_preload.rs`](https://github.com/jlcodes99/cockpit-tools/blob/bb68502ad7ea9a04fc86965e2622787ae8a7470d/src-tauri/src/modules/codex_app_enhancements/predictions_preload.rs)
- document-start 入口：[`startup_preload.js`](https://github.com/jlcodes99/cockpit-tools/blob/bb68502ad7ea9a04fc86965e2622787ae8a7470d/src-tauri/src/modules/codex_app_enhancements/startup_preload.js)
- Rspack 合约变换：[`predictions_rspack.js`](https://github.com/jlcodes99/cockpit-tools/blob/bb68502ad7ea9a04fc86965e2622787ae8a7470d/src-tauri/src/modules/codex_app_enhancements/predictions_rspack.js)
- Rspack 发布与状态机：[`service_rspack.js`](https://github.com/jlcodes99/cockpit-tools/blob/bb68502ad7ea9a04fc86965e2622787ae8a7470d/src-tauri/src/modules/codex_app_enhancements/service_rspack.js)
- 资产候选的只读 ASAR 扫描：[`rspack_speed_assets.rs`](https://github.com/jlcodes99/cockpit-tools/blob/bb68502ad7ea9a04fc86965e2622787ae8a7470d/src-tauri/src/modules/codex_app_enhancements/rspack_speed_assets.rs)

该路径不会修改 ASAR。它在浏览器层对当前文档的精确脚本请求返回已验证的变换结果，并保留原 canonical URL、ESM 缓存和原生编辑器生命周期。任何缺块、重复匹配、未知布局、token/frame 不符或响应标记缺失都会整体停用预测适配，而不是发布部分变换。

## NextPromptLab 0.6 的 cold-start 边界

本地保留了 [`runtime/cockpit/predictions_rspack.js`](../runtime/cockpit/predictions_rspack.js) 变换器，以及 [`runtime/cockpit/service_rspack.js`](../runtime/cockpit/service_rspack.js) 的上游逻辑，供来源比对和合约回归测试使用。但当前 [`live-controller.mjs`](../live-controller.mjs)：

- 不扫描官方 ASAR 生成已验证资产清单；
- 不连接 Browser target，也不启用 `Target.setAutoAttach`；
- 不调用 `Page.addScriptToEvaluateOnNewDocument`；
- 不注册 `Runtime.addBinding(__cockpitSendPredictionChunks)`；
- 不调用 `Fetch.enable`、`Fetch.fulfillRequest` 或拦截任何资源；
- 不执行 startup handoff、saved-draft reload guard 或 future-document 注册；
- 不为 API Service/bound OAuth 提供 live fallback。

因此 0.6 的可用产品路径是“指定入口启动 + 当前已加载文档上的 local API-key live attach”，不是 Cockpit cold-start 的等价实现。页面刷新或 navigation 会结束该次页面安装；重新从受管入口启动会重新接入。

## 验证分层

1. `tests/predictions.test.mjs`：只覆盖旧 sampler 兼容入口。
2. Cockpit runtime 回归：覆盖 RPC 去重、取消、native preference、live attach 和 Rspack 合约变换。
3. `tests/live-controller.test.mjs`：覆盖启动等待、本地目标选择、CDP 消息、主 context、pending 重试、owner 冲突、断开与 dispose。
4. `windows/Test-Installer.ps1`：只在 `D:\temp` 隔离目录验证原快捷方式备份、幂等安装、冲突拒绝、无原入口和逐字节还原。
5. `NextPromptCheck.exe --verify`：隔离 `CODEX_HOME`、真实 CLI App Server 与回环模型替身，验证 `resume/sample`，不等同于真实桌面灰字/Tab 验收。
6. 真实 UI 验收需在明确支持的 Codex 26.1215 合成会话中观察原生灰字，并用实际 Tab 确认只生成可编辑草稿、消息提交数不增加；同时复核非空草稿、中文 IME、运行中轮次、刷新和释放行为。

测试和报告不得记录凭据、提供方端点或真实对话内容。

## 0.9.2 运行中开关维护

live-v4 使用 scope.watch 的依赖跟踪监听预测内存开关，合并微任务后重新核对 owner、当前服务容器、代理、运行时和合同，再执行恢复。只读 probe 不创建监听。dispose 先失效排队回调并取消订阅，再恢复原始服务和开关；过期 owner 的回调不写入新状态。该过程不改写持久化偏好、不制造焦点事件，也不操作原生查询缓存或编辑器事务。
