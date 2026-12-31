'use strict';

/**
 * OpenAI 兼容语音引擎外部插件（自包含 CommonJS）。
 *
 * OpenAI 兼容接口：
 * - ASR: POST {base}/v1/audio/transcriptions（multipart）
 * - TTS: POST {base}/v1/audio/speech（JSON，返回二进制音频）
 *
 * 双凭据：
 * - credentialMode=provider（默认）→ 宿主解析后的 OpenAI 兼容供应商实例；
 * - credentialMode=manual → runtime.config.apiKey + baseUrl。
 *
 * 不 import 宿主源码：生产环境只保证 CJS + Node 全局 fetch/FormData/Blob。
 *
 * 入口为 PluginApi v6：apply(ctx) → ctx.speech.register(engine)，
 * 入参与 v5 registerSpeechEngine 完全一致（SpeechEngine）。
 */

const ASR_TIMEOUT_MS = 60_000;
const TTS_TIMEOUT_MS = 90_000;
const MAX_AUDIO_BYTES = 20 * 1024 * 1024;
const DEFAULT_BASE_URL = 'https://api.openai.com';

const CODES = {
  engineNotConfigured: 'speech/engine-not-configured',
  providerUnauthorized: 'speech/provider-unauthorized',
  rateLimited: 'speech/rate-limited',
  quotaExceeded: 'speech/quota-exceeded',
  serviceUnavailable: 'speech/service-unavailable',
  invalidAudio: 'speech/invalid-audio',
  textRejected: 'speech/text-rejected',
  transcriptionFailed: 'speech/transcription-failed',
  synthesisFailed: 'speech/synthesis-failed',
};

function str(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function engineError(message, code, httpStatus) {
  const error = new Error(message);
  error.name = 'SpeechEngineError';
  error.code = code;
  error.httpStatus = typeof httpStatus === 'number' ? httpStatus : 502;
  return error;
}

/** 传输层中断（连接重置/响应体截断/超时）允许重试一次；HTTP 状态错误不重试。 */
function transientError(message, code, httpStatus) {
  const error = engineError(message, code, httpStatus);
  error.transient = true;
  return error;
}

/** 去掉末尾 / 与 /v1，避免拼出 /v1/v1/audio/* */
function trimBase(raw) {
  return str(raw).replace(/\/+$/, '').replace(/\/v1$/i, '');
}

function audioUrl(baseUrl, endpoint) {
  return `${trimBase(baseUrl)}/v1/audio/${endpoint}`;
}

function authHeaders(apiKey, extraHeaders) {
  return {
    ...(extraHeaders || {}),
    Authorization: `Bearer ${apiKey}`,
  };
}

/**
 * 供应商模式的基地址推导：
 * - openai / openai-response：直接使用供应商 apiUrl（通常已是 /v1）；
 * - 其他协议（anthropic/gemini/custom…）：只取 origin，再拼 /v1/audio/*。
 *   中转站通常在同一域名下同时暴露多协议，Anthropic 的路径前缀不一定适用于 OpenAI。
 * 若中转站的 OpenAI 接口在子路径（如 /openai/v1），请填写“API 地址”覆盖。
 */
function providerBaseUrl(provider) {
  const apiUrl = str(provider.apiUrl);
  if (!apiUrl) return DEFAULT_BASE_URL;
  if (provider.protocol === 'openai' || provider.protocol === 'openai-response') {
    return apiUrl;
  }
  try {
    return new URL(apiUrl).origin;
  } catch {
    return apiUrl;
  }
}

function mapStatus(status, operation) {
  const failed =
    operation === 'asr' ? CODES.transcriptionFailed : CODES.synthesisFailed;
  const label = operation === 'asr' ? '语音识别' : '语音合成';
  if (status === 401 || status === 403) {
    return {
      httpStatus: 502,
      code: CODES.providerUnauthorized,
      message: `${label}鉴权失败，请检查 API Key。`,
    };
  }
  if (status === 402) {
    return {
      httpStatus: 402,
      code: CODES.quotaExceeded,
      message: `${label}余额或配额不足。`,
    };
  }
  if (status === 429) {
    return {
      httpStatus: 429,
      code: CODES.rateLimited,
      message: `${label}请求过于频繁，请稍后再试。`,
    };
  }
  if (status === 400 || status === 413 || status === 415 || status === 422) {
    return {
      httpStatus: 400,
      code: operation === 'asr' ? CODES.invalidAudio : CODES.textRejected,
      message:
        operation === 'asr'
          ? '音频不被供应商接受，请检查格式或模型名。'
          : '文本不被供应商接受，请检查模型、音色或文本长度。',
    };
  }
  if (status === 404) {
    return {
      httpStatus: 502,
      code: failed,
      message: `${label}接口或模型不存在，请检查 API 地址与模型名。`,
    };
  }
  if (status === 503) {
    return {
      httpStatus: 503,
      code: CODES.serviceUnavailable,
      message: `${label}服务繁忙，请稍后重试。`,
    };
  }
  if (status === 408 || status === 504) {
    return {
      httpStatus: 504,
      code: failed,
      message: `${label}请求超时，请稍后再试。`,
    };
  }
  return {
    httpStatus: 502,
    code: failed,
    message: `${label}失败（供应商返回 ${status}）。`,
  };
}

function throwStatus(status, operation) {
  const mapped = mapStatus(status, operation);
  throw engineError(mapped.message, mapped.code, mapped.httpStatus);
}

async function fetchWithTimeout(url, init, timeoutMs, outerSignal, operation) {
  const controller = new AbortController();
  const onOuterAbort = () => controller.abort();
  let timedOut = false;

  if (outerSignal) {
    if (outerSignal.aborted) controller.abort();
    else outerSignal.addEventListener('abort', onOuterAbort, { once: true });
  }
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } catch (error) {
    if (timedOut) {
      throw transientError(
        '语音服务响应超时，请稍后再试。',
        operation === 'asr' ? CODES.transcriptionFailed : CODES.synthesisFailed,
        504,
      );
    }
    if (error && error.name === 'AbortError') {
      throw engineError(
        '语音请求已取消。',
        operation === 'asr' ? CODES.transcriptionFailed : CODES.synthesisFailed,
        499,
      );
    }
    throw transientError(
      '无法连接语音服务，请检查网络或 API 地址。',
      operation === 'asr' ? CODES.transcriptionFailed : CODES.synthesisFailed,
      502,
    );
  } finally {
    clearTimeout(timer);
    if (outerSignal) {
      outerSignal.removeEventListener('abort', onOuterAbort);
    }
  }
}

function describeProviderError(payload) {
  const raw =
    (payload && payload.error && payload.error.message) ||
    (payload && payload.error) ||
    (payload && payload.message) ||
    (payload && payload.detail);
  if (typeof raw === 'string') return raw.slice(0, 200);
  return '供应商返回了错误响应';
}

/**
 * 双凭据解析：
 * - credentialMode=provider（默认）→ 宿主解析后的 OpenAI 兼容供应商；
 * - credentialMode=manual → runtime.config.apiKey + baseUrl。
 */
function resolveAuth(runtime) {
  const config = (runtime && runtime.config) || {};
  const providers = (runtime && runtime.providers) || {};
  const mode = str(config.credentialMode) || 'provider';
  const overrideBaseUrl = str(config.baseUrl);

  if (mode !== 'manual') {
    const provider = providers.providerId;
    if (!provider) {
      throw engineError(
        '请选择供应商（或在凭据来源中改为手动 API Key）',
        CODES.engineNotConfigured,
        400,
      );
    }
    return {
      // 手填地址优先；否则按协议推导，避免直接复用 Anthropic/Gemini 的路径
      baseUrl: overrideBaseUrl || providerBaseUrl(provider),
      headers: authHeaders(provider.apiKey, provider.headers),
    };
  }

  const apiKey = str(config.apiKey);
  if (!apiKey) {
    throw engineError(
      '请填写 API Key',
      CODES.engineNotConfigured,
      400,
    );
  }
  if (!overrideBaseUrl) {
    throw engineError(
      '请填写 API 地址（手动填写 Key 时必填）',
      CODES.engineNotConfigured,
      400,
    );
  }
  return {
    baseUrl: overrideBaseUrl,
    headers: authHeaders(apiKey),
  };
}

async function transcribeOnce(request) {
  const auth = resolveAuth(request.runtime);
  const config = request.runtime.config || {};
  const model = str(config.asrModel) || 'whisper-1';

  const form = new FormData();
  const audioBytes = new Uint8Array(request.audio);
  form.append(
    'file',
    new Blob([audioBytes.buffer], { type: 'audio/wav' }),
    'recording.wav',
  );
  form.append('model', model);
  if (
    request.language &&
    request.language !== 'auto' &&
    request.language.trim()
  ) {
    form.append('language', request.language.trim());
  }
  form.append('response_format', 'json');

  const response = await fetchWithTimeout(
    audioUrl(auth.baseUrl, 'transcriptions'),
    {
      method: 'POST',
      headers: auth.headers,
      body: form,
    },
    ASR_TIMEOUT_MS,
    request.signal,
    'asr',
  );

  if (!response.ok) throwStatus(response.status, 'asr');

  let payload = null;
  try {
    payload = await response.json();
  } catch {
    throw transientError(
      '语音识别失败：响应中断，请重试。',
      CODES.transcriptionFailed,
      502,
    );
  }
  if (payload && payload.error) {
    throw engineError(
      `语音识别失败：${describeProviderError(payload)}`,
      CODES.transcriptionFailed,
      502,
    );
  }

  const text = payload && typeof payload.text === 'string' ? payload.text : '';
  return {
    text: text.trim(),
    model,
    durationMs:
      payload && typeof payload.duration === 'number'
        ? Math.round(payload.duration * 1000)
        : undefined,
  };
}

async function synthesizeOnce(request) {
  const auth = resolveAuth(request.runtime);
  const config = request.runtime.config || {};
  const model = str(config.ttsModel) || 'tts-1';
  const voice = str(request.voice) || 'alloy';

  const body = {
    model,
    input: request.text,
    voice,
    response_format: 'wav',
  };
  const speed =
    typeof request.speed === 'number' && Number.isFinite(request.speed)
      ? Math.min(2, Math.max(0.5, request.speed))
      : 1;
  if (speed !== 1) body.speed = speed;

  const response = await fetchWithTimeout(
    audioUrl(auth.baseUrl, 'speech'),
    {
      method: 'POST',
      headers: {
        ...auth.headers,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    },
    TTS_TIMEOUT_MS,
    request.signal,
    'tts',
  );

  if (!response.ok) throwStatus(response.status, 'tts');

  const rawType = (response.headers.get('content-type') || '')
    .split(';')[0]
    .trim()
    .toLowerCase();
  if (rawType.includes('json') || rawType.startsWith('text/')) {
    const text = await response.text().catch(() => '');
    throw engineError(
      `语音合成失败：${text.slice(0, 200) || '供应商返回了非音频响应'}`,
      CODES.synthesisFailed,
      502,
    );
  }

  const contentLength = Number(response.headers.get('content-length') || 0);
  if (contentLength > MAX_AUDIO_BYTES) {
    throw engineError('合成音频过大', CODES.synthesisFailed, 502);
  }
  const arrayBuffer = await response.arrayBuffer().catch(() => {
    throw transientError(
      '语音合成失败：音频传输中断，请重试。',
      CODES.synthesisFailed,
      502,
    );
  });
  if (arrayBuffer.byteLength === 0) {
    throw engineError(
      '供应商返回了空音频',
      CODES.synthesisFailed,
      502,
    );
  }

  return {
    audio: Buffer.from(arrayBuffer),
    contentType:
      !rawType || rawType === 'application/octet-stream'
        ? 'audio/wav'
        : rawType,
    model,
  };
}

/** 传输中断最多重试 2 次（共 3 次尝试）；HTTP 状态错误与用户取消不重试。 */
const MAX_TRANSIENT_ATTEMPTS = 3;

async function withRetry(fn) {
  let lastError;
  for (let attempt = 0; attempt < MAX_TRANSIENT_ATTEMPTS; attempt += 1) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      if (!error || error.transient !== true) throw error;
    }
  }
  throw lastError;
}

async function transcribe(request) {
  return withRetry(() => transcribeOnce(request));
}

async function synthesize(request) {
  return withRetry(() => synthesizeOnce(request));
}

function createOpenAiCompatibleSpeechEngine() {
  return {
    id: 'openai-compatible',
    name: 'OpenAI 兼容语音',
    description:
      'OpenAI 兼容语音接口（/v1/audio/speech 与 /v1/audio/transcriptions），支持供应商或手动 Key。',
    version: '1.0.0',
    capabilities: {
      asr: {
        languages: ['auto', 'zh', 'en', 'ja', 'ko', 'yue'],
        supportsLanguageHint: true,
        maxAudioSeconds: 120,
        requiredConfig: [],
      },
      tts: {
        voices: [
          { id: 'alloy', name: 'Alloy' },
          { id: 'ash', name: 'Ash' },
          { id: 'coral', name: 'Coral' },
          { id: 'echo', name: 'Echo' },
          { id: 'fable', name: 'Fable' },
          { id: 'nova', name: 'Nova' },
          { id: 'onyx', name: 'Onyx' },
          { id: 'sage', name: 'Sage' },
          { id: 'shimmer', name: 'Shimmer' },
        ],
        supportsSpeed: true,
        maxCharacters: 2000,
        requiredConfig: [],
      },
    },
    configFields: [
      {
        key: 'credentialMode',
        label: '凭据来源',
        type: 'segmented',
        required: true,
        default: 'provider',
        appliesTo: ['asr', 'tts'],
        options: [
          { label: '使用供应商', value: 'provider' },
          { label: '手动 Key', value: 'manual' },
        ],
        description: '复用「模型供应商」中已配置的供应商，或单独填写 API Key 与 API 地址。',
      },
      {
        key: 'providerId',
        label: '供应商',
        type: 'provider',
        required: true,
        appliesTo: ['asr', 'tts'],
        // 不按 type/protocol 过滤：只复用凭据，具体是否支持 /v1/audio/* 由用户判断
        showWhen: { key: 'credentialMode', equals: ['provider'] },
        description: '复用「模型供应商」中已配置凭据的实例；请选择其 API 地址支持 /v1/audio/* 的供应商',
      },
      {
        key: 'apiKey',
        label: 'API Key',
        type: 'password',
        required: true,
        appliesTo: ['asr', 'tts'],
        showWhen: { key: 'credentialMode', equals: ['manual'] },
        placeholder: 'sk-...',
        description: '仅保存在本机语音设置中，不会下发到前端',
      },
      {
        key: 'baseUrl',
        label: 'API 地址',
        type: 'text',
        appliesTo: ['asr', 'tts'],
        requiredWhen: { key: 'credentialMode', equals: ['manual'] },
        placeholder: 'https://api.openai.com/v1',
        placeholderFrom: 'providerBaseUrl',
        description:
          '「使用供应商」时可留空，自动使用该供应商的 API 地址（非 OpenAI 协议只取域名）；「手动 Key」时必填',
      },
      {
        key: 'asrModel',
        label: '识别模型',
        type: 'text',
        appliesTo: ['asr'],
        default: 'whisper-1',
        placeholder: 'whisper-1',
      },
      {
        key: 'ttsModel',
        label: '朗读模型',
        type: 'text',
        appliesTo: ['tts'],
        default: 'tts-1',
        placeholder: 'tts-1',
      },
    ],
    transcribe,
    synthesize,
  };
}
class OpenAiCompatibleSpeechPlugin {
  constructor() {
    this.manifest = {
      id: 'openai-speech',
      name: 'OpenAI 兼容语音',
      version: '1.0.1',
      description:
        'OpenAI 兼容语音接口（/v1/audio/speech 与 /v1/audio/transcriptions），支持供应商或手动 Key。',
      category: 'user',
      apiVersion: 6,
    };
  }

  /** 装载期：注册语音引擎（禁用再启用不会重复 apply） */
  async apply(ctx) {
    ctx.speech.register(createOpenAiCompatibleSpeechEngine());
  }
}

module.exports = OpenAiCompatibleSpeechPlugin;
module.exports.default = OpenAiCompatibleSpeechPlugin;
module.exports.createOpenAiCompatibleSpeechEngine =
  createOpenAiCompatibleSpeechEngine;
