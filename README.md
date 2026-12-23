# NextPromptLab

为 Windows 版 Codex 接入下一条消息预测。在符合条件的对话中，建议以灰字显示在原生输入框，按 **Tab** 填入草稿，再由你决定是否发送。

## 快速开始

需要 **Windows x64、已安装的 Codex 和 Node.js 24 或更新版本**。当前支持本机自定义提供方 / API-key 会话，不支持 ChatGPT 直连、OAuth、SSH 或云端会话。

1. 从 [Releases](https://github.com/ichenyoulin-droid/NextPromptLab/releases/latest) 下载 Windows 压缩包，完整解压到固定目录，保留包内脚本和运行时文件。
2. 完全退出 Codex，运行 `NextPromptLab.exe`，点击 **安装或更新入口**。
3. 点击 **启动 Codex**，或使用安装后被接管的快捷方式启动。
4. 在 Codex 设置中开启 **显示预测消息**。进入已完成的对话，保持输入框为空，等待灰字建议。

预测沿用当前会话的模型和提供方，会产生相应模型用量。建议是否显示仍受 Codex 的对话、草稿与焦点状态影响。

## 入口管理与还原

安装时会扫描桌面、开始菜单、任务栏和快速启动中现有的 Codex 快捷方式，备份后将其启动目标改为 NextPromptLab。重复安装保留首次备份；移动解压目录后，可再次安装以更新入口位置。

- 缺少桌面或任务栏快捷方式时，会询问是否创建；任务栏入口需按提示手动固定。
- 管理范围是经典 `.lnk` 快捷方式。Windows 注册的开始菜单虚拟入口仍由系统管理，因此可能同时看到原版入口。
- 不再需要时，完全退出 Codex，点击 **还原原入口**。Codex 运行期间该按钮禁用。
- 如果快捷方式被用户或更新器改过，会提示冲突并保留当前内容。

NextPromptLab 不改写 Codex 安装文件、账号配置或会话数据。

## 兼容性

每次安装和启动都会检查本机 Codex 的资源结构，启动后再核对实际运行接口。Codex 更新后会重新检测；不兼容时停用预测并提示更新，也可以选择启动原版 Codex。

自动检查用于判断已有适配是否可用，不会自动生成新适配。页面刷新或导航会结束当前接入，需要完全退出 Codex 后从受管入口重新启动。

如果你已在本地适配新版 Codex，欢迎按 [贡献指南](CONTRIBUTING.md) 提交 PR，附上版本信息和脱敏后的验证结果。

## 开发文档

- [源码构建、测试与诊断](docs/development.md)
- [Cockpit 原生预测路径与实现边界](docs/cockpit-path.md)
- [版本更新记录](https://github.com/ichenyoulin-droid/NextPromptLab/releases)

## 来源与许可

项目基于 [jlcodes99 与贡献者的 Cockpit Tools](https://github.com/jlcodes99/cockpit-tools) 原生预测实现进行适配，按内容分别许可：

- NextPromptLab 独立原创部分：[MIT + NO CLAUDE（MITNC-1.0）](LICENSE)。
- `runtime/cockpit/**` 及其改编部分：[CC BY-NC-SA 4.0](LICENSES/Cockpit-CC-BY-NC-SA-4.0.txt)。
- [Acorn](https://github.com/acornjs/acorn)：[MIT](vendor/LICENSE.acorn)。

完整适用范围、固定来源和修改说明见 [许可说明](LICENSES/README.md)。
