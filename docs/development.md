# 开发与诊断

安装和日常使用见 [README](../README.md)，适配贡献要求见 [贡献指南](../CONTRIBUTING.md)。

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

## 命令行与库调用

开发或已有宿主仍可直接传入端口：

```powershell
node .\bin\nextpromptlab.mjs --port PORT
```

启动协调器使用统一的 60 秒等待预算，覆盖页面发现、加载和编辑器就绪：

```powershell
node .\bin\nextpromptlab.mjs --port PORT --wait-ms 60000
```

成功后程序输出一行 JSON，`state` 为 `ready`，并保持 CDP 连接。按 Ctrl+C 会恢复原始 `cumberbatch` 服务；Codex 退出或 CDP 断开时控制器也会自行结束。

程序只访问 `http://127.0.0.1:PORT/json/list` 和该列表给出的同端口 `ws://127.0.0.1:PORT/devtools/...` 地址。端口无效、目标缺失、目标不唯一、页面尚无原生编辑器或运行时合约不匹配都会以非零状态退出。

作为库使用：

```js
import { attachLiveControllerWhenReady } from './live-controller.mjs';

const controller = await attachLiveControllerWhenReady({
  port: 9222,
  startupTimeoutMs: 60000,
});
console.log(controller.status());

// 退出前恢复原生服务并关闭 CDP WebSocket。
await controller.dispose();
```

## 兼容性诊断

可以独立检查结构，不启动 Codex 或预测服务：

```powershell
powershell.exe -ExecutionPolicy Bypass -File .\windows\NextPromptLab.ps1 -Compatibility
```

退出码 `0` 表示静态候选兼容，`21` 表示结构检查未通过，`16` 表示环境或文件不完整。最近一次诊断保存在 `%LOCALAPPDATA%\NextPromptLab\compatibility\latest.json`，包含版本、原因、检查项和资源指纹。只有启动后的 live controller 返回 `compatibility.state="verified"`，才表示原生接口也通过了验证。检查本身不发送模型请求。

启动状态保存在 `%LOCALAPPDATA%\NextPromptLab\logs\launcher.status.json`。`ready` 表示接口已接入，不保证当前对话立即显示建议；排查时还需核对原生预测偏好、会话是否结束、草稿是否为空和焦点状态。提交日志或截图前请按 [贡献指南](../CONTRIBUTING.md) 脱敏。

模块关系、请求校验与释放行为见 [Cockpit 路径说明](cockpit-path.md)。来源提交与文件映射记录在 `upstream.json`，可用 `Check-Upstream.ps1` 比较固定上游文本；该脚本不执行远端代码，也不自动升级适配。
