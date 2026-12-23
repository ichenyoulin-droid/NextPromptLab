# 许可范围与来源

本仓库按内容分别许可。根目录 [`LICENSE`](../LICENSE) 中的 MITNC 仅适用于 NextPromptLab 拥有完整授权、且不构成第三方材料改编作品的独立原创部分。以下第三方及改编内容保留各自的原许可；文件中另有来源或许可声明时，应同时保留并遵守该声明。

| 内容 | 适用许可 | 说明 |
| --- | --- | --- |
| NextPromptLab 独立原创部分，例如原创 Windows 管理器及宿主、Rust 检查程序、启动控制器、构建脚本和原创测试、文档 | MIT + NO CLAUDE License，`LicenseRef-MITNC-1.0` | 版权人为 `ichenyoulin-droid`；以根目录 `LICENSE` 正文为准，不包含下列第三方内容及其改编部分。 |
| `runtime/cockpit/**`，包括其中的本地修改、适配代码和接口映射 | CC BY-NC-SA 4.0 | 保留 Cockpit Tools 来源与署名；这些文件不改授 MITNC。许可全文见 [`Cockpit-CC-BY-NC-SA-4.0.txt`](Cockpit-CC-BY-NC-SA-4.0.txt)。 |
| `vendor/acorn.mjs` | MIT | Acorn 8.15.0；原版权及完整许可见 [`vendor/LICENSE.acorn`](../vendor/LICENSE.acorn)。 |
| `MITNC-1.0-template.txt` | 模板自带的 MITNC-1.0 声明 | The Shop 发布的原始许可证模板精确副本，保留其原版权行，仅用于来源核验。 |

同一仓库、压缩包或可执行文件的分发不合并或替换这些许可。新增代码若构成 Cockpit 等第三方材料的改编，仍按相应上游许可处理；它不会仅因由本项目新增就自动成为 MITNC 独立原创部分。

## MITNC 原版与填写内容

模板来源：[`the-shop/mitnc`](https://github.com/the-shop/mitnc)，固定提交 [`c60939f0d38bcd3368c16680de33d2cf96adb87a`](https://github.com/the-shop/mitnc/blob/c60939f0d38bcd3368c16680de33d2cf96adb87a/LICENSE)。

- 归档模板：`MITNC-1.0-template.txt`，SHA-256：`2090F6C6012B88DE074E5C60DE0A0FCD54BCCAE4B6250BE747EBE0E90C9DFB71`。
- 根目录 `LICENSE`：SHA-256：`182FD08BF8C151EF7678D1DF2BF4937295BB10453B30BD653D3051E7C0DB0B04`。
- 唯一填写项：将模板的 `Copyright (c) 2026 The Shop` 替换为 `Copyright (c) 2026 ichenyoulin-droid`；其余正文及条款保持原样。

MITNC 的排除对象及适用范围以原文第 2 条为准，包括第 2(c) 条关于独立第三方为自身非 Anthropic 目的选择工具或服务的规定。这里采用原版条款，没有增设 README 例外，也不把它表述为禁止所有第三方使用 Claude 的条款或技术访问控制。

## Cockpit 归属与修改

来源为 [jlcodes99/cockpit-tools v1.6.6](https://github.com/jlcodes99/cockpit-tools/tree/bb68502ad7ea9a04fc86965e2622787ae8a7470d)，固定提交 `bb68502ad7ea9a04fc86965e2622787ae8a7470d`，作者为 jlcodes99 与 Cockpit Tools 贡献者。NextPromptLab 对运行时进行了拆分、版本适配和生命周期修复；原始文件、固定哈希、相同行映射及本地修改说明保留在 [`upstream.json`](../upstream.json)。

`Cockpit-CC-BY-NC-SA-4.0.txt` 精确保留本仓库原根目录的 CC BY-NC-SA 4.0 许可正文，SHA-256：`E66C269D4819AAAB34B49EF5220C4DDAB6756F21BB5180761A4EB8561F2B7BBD`。其官方法律文本见 [Creative Commons](https://creativecommons.org/licenses/by-nc-sa/4.0/legalcode.en)。

本次许可调整不撤销此前已有效授出的 CC 或其他许可权利；旧版本的合规接收者仍按当时取得的授权行使权利。后续修改与分发应保留上述第三方署名、许可及修改说明。
