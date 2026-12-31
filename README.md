# OpenAI 兼容语音插件

GuaDa 的外部语音引擎插件，注册 `openai-compatible` 引擎（ASR + TTS），支持两种凭据来源：

- **供应商**：复用「模型供应商」中已配置的 OpenAI 兼容实例；
- **手动 API Key**：单独填写 Key 与 API 地址（地址必填）。

## 接口

- ASR：`POST {base}/v1/audio/transcriptions`，multipart：`file`、`model`、可选 `language`、`response_format=json`
- TTS：`POST {base}/v1/audio/speech`，JSON：`{ model, input, voice, response_format: "wav", speed? }`
- 鉴权：`Authorization: Bearer <apiKey>`
- 手动填写 API Key 时**必须填写 API 地址**（例如 `https://api.openai.com/v1` 或任意 OpenAI 兼容网关）

供应商模式**不按 type/protocol 过滤**：所有已启用且配置了 `apiUrl + apiKey` 的供应商都会出现在下拉里。
本插件只复用其凭据与地址，是否真的支持 `/v1/audio/*` 由所选供应商决定。

### 地址推导与覆盖

- `openai` / `openai-response` 供应商：直接使用其 `apiUrl`；
- 其他协议（`anthropic` / `gemini` / custom 等）：只取 `apiUrl` 的 **origin**，再拼 `/v1/audio/*`，
  避免把 Anthropic 的 `/api/anthropic` 等路径带到 OpenAI 请求上；
- 中转站的 OpenAI 接口在子路径时（如 `https://relay/openai/v1`），在引擎配置的「API 地址」
  填写覆盖值即可；手动填写 API Key 时该字段必填。

## 开发链接（手动）

Windows（目录硬链接不可用，使用 junction）：

```bat
mklink /J "D:\AI\ai_chat\plugins\openai-speech" "D:\AI\guada_plugins\guada-plugin-openai-speech"
```

macOS / Linux（在 ai_chat 仓库根执行）：

```bash
ln -s ../guada_plugins/guada-plugin-openai-speech plugins/openai-speech
```

不要通过插件页的「卸载/更新」删除这个链接目录；删除链接请手动操作：

```bat
rmdir "D:\AI\ai_chat\plugins\openai-speech"
```

## 启用

1. 启动 `pnpm dev:backend` 或 `pnpm dev:electron`；
2. 打开「插件」页，启用 **OpenAI 兼容语音**（`category=user`，默认禁用）；
3. 设置 → 语音 → 选择 OpenAI 兼容语音；
4. 凭据来源选「供应商」并选择已配置的 OpenAI 兼容供应商，或选「手动 API Key」填写 Key/地址；
5. 按需调整识别/朗读模型（默认 `whisper-1` / `tts-1`）。

## 测试

```bash
node --test test/engine.test.js
```

测试使用 mock `fetch`，不会产生真实计费请求。

## 版本

`manifest.json` 的 `apiVersion` 为 6，入口为 v6 `apply(ctx)` → `ctx.speech.register(engine)`（入参与 v5 `registerSpeechEngine` 一致），依赖宿主提供的语音引擎条件配置契约。
