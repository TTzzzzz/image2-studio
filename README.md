# Image2 Studio

一个本地运行的文生图 / 图生图工作台，面向 OpenAI Images API 以及常见中转站兼容接口。本地用，免得中转没有生图功能，跑路历史消失。

## 启动

1. 安装 Node.js 18 或更高版本。
2. 双击 `start.bat`，或在当前目录运行：

   ```powershell
   node server.js
   ```

3. 浏览器访问 `http://127.0.0.1:4780`。

## 桌面版

运行桌面开发版：

```powershell
npm run desktop
```

打包 Windows 版本：

```powershell
npm run dist
```

构建结果输出到 `release` 目录，包括 NSIS 安装版和便携版。

## 功能

- 文生图：调用 `/v1/images/generations`。
- 图生图：调用 `/v1/images/edits`，支持单图或多图编辑，可选遮罩图。
- 支持添加多个 API，生成失败时按列表顺序自动切换。
- 每个 API 可选择接口类型：OpenAI 兼容、Stability AI、Replicate、Google Gemini。
- 支持调用主流生图模型，如 `gpt-image-2`、`stable-image`、`FLUX.1`、`Imagen` 等。
- 可一键读取 `~/.codex/config.toml` 和 `~/.codex/auth.json`，也可粘贴配置内容解析。
- 每个 API 可单独填写 Base URL、API Key、模型名，适合 OpenAI 官方或中转站。
- 测试连接后会读取该 API 的可用模型列表，每个 API 可选择模型，默认优先选中生图模型。
- 可选分辨率、质量、输出格式、背景、审核等级、输入保真度、图片数量。
- 生成结果和输入图片自动保存到本地 `data` 目录。
- 历史记录支持快速查看、复制提示词、删除，并可按原配置重新编辑后生成。

## 说明

API Key 默认保存在浏览器 localStorage 中，不会写入服务端历史文件；也可以勾选“仅本次会话保存”，改为存入 sessionStorage。默认 Base URL 为 `https://api.openai.com/v1`；如果中转站地址没有 `/v1`，服务端会自动补全。Codex 配置读取会访问本机 `~/.codex` 目录，但不会把 Key 写入服务端历史文件。
