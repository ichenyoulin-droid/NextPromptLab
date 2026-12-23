# NextPromptLab 0.9.2 · 预测开关生命周期修复

0.9.2 修复运行中原生配置刷新把预测内存开关重设为 false 后，预测查询停止的问题。live-v4 在本次接管仍有效时监听该开关并恢复启用；退出时先取消监听，再还原原值。原生“显示预测消息”偏好仍由用户控制。编辑器 scope 同时支持直接对象和原生上下文的 scope 包装形式。

0.9.1 在启动控制器之前记录状态，并在运行期间实时写入输出和错误日志；记录 Node 路径、进程号、端口、就绪状态、耗时和实际退出码。即使子进程未输出任何内容，也能留下退出证据。失败弹窗直接显示原因、退出码和日志路径。退出码为 0 但从未报告 ready 时仍判定未就绪。状态记录位于 `%LOCALAPPDATA%\NextPromptLab\logs\launcher.status.json`。

连接返回 ready 表示预测接口已接入，不代表当前对话一定立即显示建议。原生查询还受会话恢复、轮次、草稿和焦点状态影响；对已经打开的页面热接入时，已有查询可能保留旧服务或缓存结果，切换对话会重建查询。本版本保留原生查询与编辑器行为。

0.9 新增 Codex 26.1218 的预测接口映射，并保留 26.1215 的接口映射。静态检查沿首页和已验证的应用启动依赖读取延迟加载资源；不再遗漏首页没有直接列出的预测模块。静态检查与页面运行时共用 `prediction-contracts.json`，要求唯一一组完整匹配，避免混用不同版本的模块。

兼容性仍采用两层检查：先只读分析本机 `webview.asar` 的模块结构和接口锚点，结构通过只是候选；启动后再对实际页面执行只读 `probe`，核对编辑器、原生预测接口、信号和属性，全部通过才接入预测。版本号用于显示和诊断，不直接决定是否放行。模块编号再次变化时仍需新增经过核对的适配映射。

管理窗口在后台检查结构，检查期间保持响应。版本或安装路径变化后重新检查，并丢弃旧版本的迟到结果。每次安装和启动都重新读取当前资源，诊断报告不会作为跳过检查的缓存。模块编号、导出或接口结构变化时，预测保持关闭并提示更新 NextPromptLab。自动检查判断的是“当前适配器是否仍适用”，不自动编写或执行新的适配代码。

如果你已在本地适配更新的 Codex，而本仓库尚未同步，欢迎提交 PR。请说明 Codex 版本、适配变化及验证依据；日志和截图先移除账号、路径、密钥与会话内容。具体要求见[贡献指南](CONTRIBUTING.md)。

0.7 的入口管理继续保留：安装时扫描现有桌面、开始菜单、任务栏和快速启动快捷方式，按 Codex 目标身份匹配，逐项备份和还原。没有检测到桌面或任务栏入口时，窗口会询问是否创建；默认不创建。包身份启动使用无控制台的 GUI 助手。

0.6.1 热修复：接入原生预测服务时按页面和服务能力判断，不再要求 getAuthMethod() 返回 apiKey。自定义提供方返回 null 可以接入；预测请求仍沿用当前会话的模型、提供方和原生服务。运行中的 Codex 已开放本地调试端口时，可以重新接入已释放的旧运行时，无需还原或重装快捷方式。活动控制器不会被其他实例直接覆盖。

NextPromptLab 把 Cockpit Tools v1.6.6 的 live adapter 接到一个可安装、可还原的 Windows 启动入口。打开 `NextPromptLab.exe` 后，它会检测本机 `OpenAI.Codex` 主包版本；点击“安装或更新入口”会备份扫描到的 Codex 快捷方式，再逐项替换为 `NextPromptLab.exe --launch-codex`。点击“还原原入口”会按原始字节恢复备份，并删除经用户选择创建的入口。Codex 正在运行时，该按钮禁用；完全退出后自动恢复可用。

从受管 ChatGPT 快捷方式启动时，NextPromptLab 会重新解析当前 Codex 包，动态分配一个 `127.0.0.1` CDP 端口，通过包身份启动 Codex，并自动运行 live controller。Codex 更新后不会继续使用旧的版本目录。

灰字建议、Tab 接受、中文输入法状态和草稿事务都由 Codex 原生编辑器处理。本项目不创建输入框、不覆盖编辑器、不监听全局 Tab，也不自动发送建议。

## 安装与还原

可从 [Releases](https://github.com/ichenyoulin-droid/NextPromptLab/releases) 下载编译好的 Windows 包，解压后使用；从源码检出时，先按下方“源码构建”生成可执行文件。运行时需要 Node.js 24 或更新版本。安装前会检查 Node 版本以及入口、控制器和运行时文件；检查失败时保留当前快捷方式。直接运行：

```powershell
.\NextPromptLab.exe
```

管理窗口包含三个操作：

- **安装或更新入口**：扫描用户/公共桌面顶层、用户/公共开始菜单及其子目录、快速启动和任务栏固定快捷方式。桌面中的工程或下载目录不会被递归扫描。根据包身份、目标或参数识别，避免仅凭 ChatGPT 名称误改网页入口。先检查全部冲突，再备份和替换；重复安装保留第一次备份。新版放在其他目录时，再次安装会迁移受管入口至当前目录。
- **还原原入口**：仅当当前快捷方式仍由 NextPromptLab 管理时恢复原文件；如果 Codex 更新器或用户在安装后改过该入口，会报告冲突并保留现状。
- **启动 Codex**：与安装后的 ChatGPT 快捷方式相同，自动选择端口、启动 Codex、等待 CDP 页面并安装预测适配。

缺少桌面入口时，安装完成后的弹窗可创建受管桌面快捷方式。缺少任务栏入口时，弹窗可准备受管快捷方式并打开其位置，由用户右键固定到任务栏；NextPromptLab 不直接修改 Windows 的任务栏固定数据库。两个选择均默认为“否”。

安装状态保存在 `%LOCALAPPDATA%\NextPromptLab\shortcut-v1`，采用 format 2 多入口事务记录，兼容迁移原来的 format 1 单入口记录。其中的 `.lnk` 是恢复所需的原始字节备份，不是重新拼装的近似快捷方式。安装未完成时，可以重试安装或还原；其他程序改过的入口会报告冲突并保留现状。

Codex 自动更新后，每次启动都会从 Windows 注册信息解析实际包目录和版本，并重新分析当前资源。结构或运行时接口不兼容时停用预测并提示更新；用户可选择直接打开原版 Codex。管理窗口重新获得焦点时也会更新版本信息。兼容检查失败不会禁止还原。若更新器改写了快捷方式，NextPromptLab 会报告冲突，不会覆盖更新器或用户的新内容。

可以独立检查结构，不启动 Codex 或预测服务：

```powershell
powershell.exe -ExecutionPolicy Bypass -File .\windows\NextPromptLab.ps1 -Compatibility
```

退出码 `0` 表示静态候选兼容，`21` 表示结构检查未通过，`16` 表示环境或文件不完整。最近一次诊断保存在 `%LOCALAPPDATA%\NextPromptLab\compatibility\latest.json`，包含版本、原因、检查项和资源指纹。只有启动后的 live controller 返回 `compatibility.state="verified"`，才表示原生接口也通过了验证。检查本身不发送模型请求。

安装时不会退出当前 Codex。首次从新入口启动前需要完全退出已有 Codex；Electron 已有单实例无法在运行后补加 CDP 参数。

## 支持范围

当前预测运行时支持以下组合：

- Windows 上本机 Codex，页面和模块合同匹配当前适配器；相同合同的不同版本自动接受，未知结构关闭预测；
- 顶层页面必须是 `app://-/index.html`；
- local 自定义提供方 / API-key 会话，原生 **Show predictions** 偏好仍然有效；
- Codex 由 NextPromptLab 指定入口或宿主使用明确的 `127.0.0.1` CDP 端口启动；
- CDP 的 `/json/list` 中恰好有一个符合条件的 Codex `page` 或 `webview` 目标。

NextPromptLab 不改写 ASAR、Codex 安装目录、账号配置或会话数据。它管理扫描到的经典 `.lnk` 快捷方式；Windows 注册的 `OpenAI.Codex_2p2nqsd0c76g0!App` 虚拟入口仍由系统管理，开始菜单可能同时显示原版与受管入口。页面导航或刷新会结束 live 安装，重新从受管入口启动会再次接入。

## 使用

开发或已有宿主仍可直接传入端口：

```powershell
node .\bin\nextpromptlab.mjs --port PORT
```

启动协调器使用统一的 60 秒等待预算，覆盖页面发现、加载和编辑器就绪；不会因原来的 40 次编辑器重试上限提前结束：

```powershell
node .\bin\nextpromptlab.mjs --port PORT --wait-ms 60000
```

成功后程序输出一行 JSON，`state` 为 `ready`，并保持 CDP 连接。按 Ctrl+C 会恢复原始 `cumberbatch` 服务；Codex 退出或 CDP 断开时控制器也会自行结束。

程序只访问 `http://127.0.0.1:PORT/json/list` 和该列表给出的同端口 `ws://127.0.0.1:PORT/devtools/...` 地址。端口无效、目标缺失、目标不唯一、页面尚无原生编辑器或运行时合约不匹配都会以非零状态退出。

作为库使用：

```js
import { attachLiveController, attachLiveControllerWhenReady } from './live-controller.mjs';

const controller = await attachLiveController({ port: 9222 });
console.log(controller.status());

// 退出前恢复原生服务并关闭 CDP WebSocket。
await controller.dispose();

// 启动器使用有界等待，允许 Codex 页面稍后出现。
const launched = await attachLiveControllerWhenReady({ port: 9222, startupTimeoutMs: 60000 });
```

## 模块

- `live-controller.mjs`：发现并严格校验单个本地 Codex 目标，建立 CDP WebSocket，选择主 frame 的默认执行上下文，装载 Cockpit runtime，并在启动截止时间内等待页面、执行上下文和原生编辑器就绪。
- `compatibility.mjs`、`bin/check-compatibility.mjs`：只读且有读取上限的本地 ASAR 结构检查，生成诊断与资源指纹，不执行归档中的代码。
- `windows/NextPromptLab.c`：原生管理窗口、版本检测以及安装/还原/启动命令入口。
- `windows/NextPromptLab.ps1`：使用 Windows 包注册信息和包身份启动 Codex，执行快捷方式的事务化备份、替换和恢复。
- `windows/NextPromptLabHost.c`：GUI 子系统包启动助手，创建无控制台的 PowerShell 子进程，保留包身份并传递退出码。
- `runtime/cockpit/predictions.js`：Cockpit 的预测运行时与原生服务适配器，执行上下文、授权、轮次、取消和返回值校验。
- `runtime/cockpit/predictions_live.js`：从现有 ProseMirror/React scope 取得 manager、原生偏好和 `appServices.cumberbatch`，仅代理预测接口。
- `runtime/cockpit/prediction-contracts.json`：静态检查与 live-v4 共享的完整接口映射、锚点和启动依赖描述。
- `runtime/cockpit/service_rspack.js`：执行 Cockpit 的页面路由判定；在支持的严格 CSP 页面上选择 live attach。
- `runtime/cockpit/predictions_rspack.js`：提供并测试上游 Rspack 合约变换器；控制器会装载它供路由校验，但本版没有 cold-start Fetch bridge，因此不会用它替换网络响应。
- `predictions.mjs`：0.3 的独立 sampler 兼容入口，只供已有宿主调用；它不在 0.6 live 产品路径中，也不会产生原生灰字或 Tab 行为。

完整调用图和 cold-start 边界见 [`docs/cockpit-path.md`](docs/cockpit-path.md)。

## 测试

运行全部 JavaScript 回归测试：

```powershell
npm test
```

只验证 CDP 控制器的目标校验、安装重试、失败回滚和释放：

```powershell
node --test --test-reporter=spec .\tests\live-controller.test.mjs
```

只验证旧 sampler 兼容入口：

```powershell
node --test --test-reporter=spec .\tests\predictions.test.mjs
```

## 源码构建

需要 Windows x64、Windows PowerShell 5.1、Node.js 24 或更新版本、Rust MSVC 工具链、Visual Studio C++ Build Tools、Windows SDK，以及提供 `gcc.exe` 和 `windres.exe` 的 MinGW-w64。把 Node.js、MinGW-w64 和 `rustc.exe` 加入 `PATH`；完整验收还要求 `codex.exe` 可从 `PATH` 启动。构建和测试使用 `D:\temp` 存放临时文件，需要该目录可写。

在仓库根目录执行以下命令。脚本会构建三个可执行文件，并运行 JavaScript、原生窗口、快捷方式事务、启动日志和隔离 App Server 验收：

```powershell
powershell.exe -ExecutionPolicy Bypass -File .\Build.ps1
```

MSVC 工具链优先通过开发者环境变量、`vswhere.exe` 或 Visual Studio 标准安装位置发现。使用自定义目录时可显式指定编译器和包含 `bin\Hostx64\x64\link.exe` 的 MSVC 版本目录，例如：

```powershell
.\Build.ps1 -Rustc '<Rust工具链目录>\bin\rustc.exe' -VcToolsRoot '<Visual Studio目录>\VC\Tools\MSVC\<版本>'
```

构建成功后，运行根目录的 `NextPromptLab.exe`，并保留其相邻的脚本、运行时和资源目录。可单独再次运行隔离验收：

```powershell
.\NextPromptCheck.exe --verify
```

构建产物、调试符号、本机配置、排查日志及快捷方式备份均由 `.gitignore` 排除，不进入源码提交。

快捷方式事务测试仅使用 `D:\temp` 中的隔离 Programs/State 目录：

```powershell
powershell.exe -ExecutionPolicy Bypass -File .\windows\Test-Installer.ps1
```

实际包身份和控制台创建回归（只运行隔离探针，不启动 Codex）：

```powershell
powershell.exe -ExecutionPolicy Bypass -File .\windows\Test-PackageHost.ps1
```

隔离验收使用临时 `CODEX_HOME`、真实本地 CLI App Server 和回环模型替身，不读取用户配置，不发送真实会话。控制器单测使用合成 CDP；它不等同于真实桌面 UI 验收。

## 明确限制

- 不支持 ChatGPT 直连、remote、SSH、cloud host 或未经验证的账号路径。
- 不支持 Cockpit API Service 的 bound OAuth；该组合需要 cold-start Rspack/Fetch bridge。
- 不接管已经运行且没有 CDP 的 Codex；需完全退出后从受管入口启动。
- 不注册 future-document preload，不跨页面刷新恢复，不执行 Cockpit 的启动 handoff/reload 流程。
- 不实现 `Runtime.addBinding`、`Fetch.enable` 或 `Fetch.fulfillRequest`；ASAR 检查只读，不改写官方资源，因此不覆盖 Cockpit 的完整 cold-start 路径。
- 未知或变化后的模块 ID、React scope、native service 合约会保持未安装状态，不会退回自写编辑器。
- 真实 `thread/sample` 会继承当前会话的模型和提供方，并产生对应模型用量。

## 来源与许可

本仓库按内容分别许可，完整范围、原始模板及来源哈希见 [`LICENSES/README.md`](LICENSES/README.md)。根目录 [MITNC-1.0 许可证](LICENSE) 仅适用于本项目拥有完整授权且不构成第三方材料改编作品的独立原创部分，版权人为 `ichenyoulin-droid`。MITNC 的排除对象与独立第三方工具使用范围以原文第 2 条为准。

`runtime/cockpit/**` 及其中的本地修改、适配代码和接口映射继续适用 [CC BY-NC-SA 4.0](LICENSES/Cockpit-CC-BY-NC-SA-4.0.txt)，限非商业且同方式共享。实现依据 [jlcodes99/cockpit-tools v1.6.6](https://github.com/jlcodes99/cockpit-tools/tree/bb68502ad7ea9a04fc86965e2622787ae8a7470d)，作者为 jlcodes99 与 Cockpit Tools 贡献者。上游设计见 [codex-native-predictions.md](https://github.com/jlcodes99/cockpit-tools/blob/bb68502ad7ea9a04fc86965e2622787ae8a7470d/docs/codex-native-predictions.md)。本项目保留来源署名、许可和拆分及修改说明；上述第三方及改编部分不改授 MITNC。

`upstream.json` 固定来源提交、文件哈希和行号映射。`Check-Upstream.ps1` 只把指定上游文本下载到内存比较，不执行远端内容；它不是自动升级器。

静态检查随包内置 [Acorn](https://github.com/acornjs/acorn) 8.15.0，用于解析 JavaScript 语法；运行时无需下载依赖。该第三方组件继续采用 MIT 许可，完整声明位于 [`vendor/LICENSE.acorn`](vendor/LICENSE.acorn)。解析官方资源不会执行资源中的代码。

本次许可调整不撤销此前已有效授出的 CC 或其他许可权利。后续贡献请按 [贡献指南](CONTRIBUTING.md) 保留相应来源和许可。
