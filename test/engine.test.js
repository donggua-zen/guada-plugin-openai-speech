'use strict';

const assert = require('node:assert/strict');
const { test, beforeEach, afterEach } = require('node:test');
const { createOpenAiCompatibleSpeechEngine } = require('../index.js');

const engine = createOpenAiCompatibleSpeechEngine();

const providerRuntime = {
  config: {
    credentialMode: 'provider',
    asrModel: 'whisper-1',
    ttsModel: 'tts-1',
  },
  providers: {
    providerId: {
      id: 'openai',
      name: 'OpenAI',
      type: 'openai',
      protocol: 'openai',
      apiUrl: 'https://api.openai.com/v1/',
      apiKey: 'sk-provider',
      headers: { 'X-Test': 'provider' },
    },
  },
};

const manualRuntime = {
  config: {
    credentialMode: 'manual',
    apiKey: 'sk-manual',
    baseUrl: 'https://token.agenthome.cc/v1/',
    asrModel: 'whisper-1',
    ttsModel: 'tts-1',
  },
  providers: {},
};

const originalFetch = global.fetch;

beforeEach(() => {
  global.fetch = originalFetch;
});

afterEach(() => {
  global.fetch = originalFetch;
});

test('provider 模式 ASR：使用宿主供应商地址/Key', async () => {
  const calls = [];
  global.fetch = async (url, init) => {
    calls.push([String(url), init]);
    return {
      ok: true,
      status: 200,
      json: async () => ({ text: ' 你好 ', duration: 1.2 }),
    };
  };

  const result = await engine.transcribe({
    audio: Buffer.from([1, 2, 3]),
    mimeType: 'audio/wav',
    language: 'zh',
    runtime: providerRuntime,
  });

  assert.equal(result.text, '你好');
  const [url, init] = calls[0];
  assert.equal(url, 'https://api.openai.com/v1/audio/transcriptions');
  assert.equal(init.headers.Authorization, 'Bearer sk-provider');
  assert.equal(init.headers['X-Test'], 'provider');
  const form = init.body;
  assert.ok(form.get('file'));
  assert.equal(form.get('model'), 'whisper-1');
  assert.equal(form.get('language'), 'zh');
  assert.equal(form.get('response_format'), 'json');
});

test('manual 模式 TTS：使用手动 Key 与自定义 baseUrl', async () => {
  const calls = [];
  global.fetch = async (url, init) => {
    calls.push([String(url), init]);
    return {
      ok: true,
      status: 200,
      headers: {
        get: (name) =>
          name.toLowerCase() === 'content-type' ? 'audio/wav' : null,
      },
      arrayBuffer: async () => new Uint8Array([4, 5, 6]).buffer,
    };
  };

  const result = await engine.synthesize({
    text: '你好，欢迎使用',
    voice: 'nova',
    runtime: manualRuntime,
  });

  assert.equal(result.contentType, 'audio/wav');
  assert.deepEqual([...result.audio], [4, 5, 6]);
  const [url, init] = calls[0];
  assert.equal(url, 'https://token.agenthome.cc/v1/audio/speech');
  assert.equal(init.headers.Authorization, 'Bearer sk-manual');
  assert.deepEqual(JSON.parse(init.body), {
    model: 'tts-1',
    input: '你好，欢迎使用',
    voice: 'nova',
    response_format: 'wav',
  });
});

test('provider 模式缺少供应商时抛 engine-not-configured', async () => {
  await assert.rejects(
    () =>
      engine.synthesize({
        text: '你好',
        voice: 'alloy',
        runtime: { config: { credentialMode: 'provider' }, providers: {} },
      }),
    (error) => {
      assert.equal(error.code, 'speech/engine-not-configured');
      assert.equal(error.httpStatus, 400);
      return true;
    },
  );
});

test('manual 模式缺少 API Key 时抛 engine-not-configured', async () => {
  await assert.rejects(
    () =>
      engine.transcribe({
        audio: Buffer.from([1]),
        mimeType: 'audio/wav',
        runtime: { config: { credentialMode: 'manual' }, providers: {} },
      }),
    (error) => {
      assert.equal(error.code, 'speech/engine-not-configured');
      assert.equal(error.httpStatus, 400);
      return true;
    },
  );
});

test('TTS 响应体中断时自动重试一次', async () => {
  let calls = 0;
  global.fetch = async () => {
    calls += 1;
    if (calls === 1) {
      return {
        ok: true,
        status: 200,
        headers: { get: () => 'audio/wav' },
        arrayBuffer: async () => {
          throw new TypeError('terminated');
        },
      };
    }
    return {
      ok: true,
      status: 200,
      headers: { get: () => 'audio/wav' },
      arrayBuffer: async () => new Uint8Array([7]).buffer,
    };
  };

  const result = await engine.synthesize({
    text: 'hello',
    voice: 'alloy',
    runtime: providerRuntime,
  });

  assert.equal(calls, 2);
  assert.deepEqual([...result.audio], [7]);
});

test('TTS 响应体连续中断时最多尝试 3 次后报错', async () => {
  let calls = 0;
  global.fetch = async () => {
    calls += 1;
    return {
      ok: true,
      status: 200,
      headers: { get: () => 'audio/wav' },
      arrayBuffer: async () => {
        throw new TypeError('terminated');
      },
    };
  };

  await assert.rejects(
    () =>
      engine.synthesize({
        text: 'hello',
        voice: 'alloy',
        runtime: providerRuntime,
      }),
    (error) => {
      assert.equal(error.code, 'speech/synthesis-failed');
      assert.equal(error.httpStatus, 502);
      return true;
    },
  );
  assert.equal(calls, 3);
});

test('上游 503 映射为 service-unavailable', async () => {
  global.fetch = async () => ({ ok: false, status: 503 });

  await assert.rejects(
    () => engine.transcribe({ audio: Buffer.from([1]), runtime: providerRuntime }),
    (error) => {
      assert.equal(error.code, 'speech/service-unavailable');
      assert.equal(error.httpStatus, 503);
      return true;
    },
  );
});

test('非 OpenAI 协议供应商自动取 origin 再拼 /v1/audio', async () => {
  let url = '';
  global.fetch = async (requestUrl) => {
    url = String(requestUrl);
    return {
      ok: true,
      status: 200,
      headers: { get: () => 'audio/wav' },
      arrayBuffer: async () => new Uint8Array([1]).buffer,
    };
  };

  await engine.synthesize({
    text: 'hello',
    voice: 'alloy',
    runtime: {
      config: { credentialMode: 'provider' },
      providers: {
        providerId: {
          id: 'relay',
          name: 'Relay',
          type: 'custom',
          protocol: 'anthropic',
          apiUrl: 'https://relay.example.com/api/anthropic/v1',
          apiKey: 'sk-relay',
          headers: { 'anthropic-version': '2023-06-01' },
        },
      },
    },
  });

  assert.equal(url, 'https://relay.example.com/v1/audio/speech');
});

test('openai-response 协议保留完整 apiUrl', async () => {
  let url = '';
  global.fetch = async (requestUrl) => {
    url = String(requestUrl);
    return {
      ok: true,
      status: 200,
      headers: { get: () => 'audio/wav' },
      arrayBuffer: async () => new Uint8Array([1]).buffer,
    };
  };

  await engine.synthesize({
    text: 'hello',
    voice: 'alloy',
    runtime: {
      config: { credentialMode: 'provider' },
      providers: {
        providerId: {
          id: 'responses',
          name: 'Responses',
          type: 'openai-response',
          protocol: 'openai-response',
          apiUrl: 'https://relay.example.com/v1/',
          apiKey: 'sk-responses',
        },
      },
    },
  });

  assert.equal(url, 'https://relay.example.com/v1/audio/speech');
});

test('provider 模式可用 baseUrl 覆盖自动推导', async () => {
  let url = '';
  global.fetch = async (requestUrl) => {
    url = String(requestUrl);
    return {
      ok: true,
      status: 200,
      headers: { get: () => 'audio/wav' },
      arrayBuffer: async () => new Uint8Array([1]).buffer,
    };
  };

  await engine.synthesize({
    text: 'hello',
    voice: 'alloy',
    runtime: {
      config: {
        credentialMode: 'provider',
        baseUrl: 'https://relay.example.com/openai/v1',
      },
      providers: {
        providerId: {
          id: 'relay',
          name: 'Relay',
          type: 'custom',
          protocol: 'anthropic',
          apiUrl: 'https://relay.example.com/api/anthropic',
          apiKey: 'sk-relay',
        },
      },
    },
  });

  assert.equal(
    url,
    'https://relay.example.com/openai/v1/audio/speech',
  );
});

test('manual 模式缺少 API 地址时报错，不再回退官方地址', async () => {
  await assert.rejects(
    () =>
      engine.synthesize({
        text: 'hello',
        voice: 'alloy',
        runtime: {
          config: { credentialMode: 'manual', apiKey: 'sk-manual' },
          providers: {},
        },
      }),
    (error) => {
      assert.equal(error.code, 'speech/engine-not-configured');
      assert.equal(error.httpStatus, 400);
      return true;
    },
  );
});

test('引擎暴露双凭据字段与条件显示', () => {
  assert.equal(engine.id, 'openai-compatible');
  const fields = engine.configFields.reduce((acc, field) => {
    acc[field.key] = field;
    return acc;
  }, {});
  assert.equal(fields.credentialMode.type, 'segmented');
  assert.equal(fields.credentialMode.default, 'provider');
  assert.deepEqual(fields.providerId.showWhen, {
    key: 'credentialMode',
    equals: ['provider'],
  });
  // 不按供应商 type/protocol 过滤：只复用凭据，接受所有已配置凭据的供应商
  assert.equal(fields.providerId.providerTypes, undefined);
  assert.equal(fields.providerId.providerProtocols, undefined);
  assert.equal(fields.providerId.excludeProviderTypes, undefined);
  assert.equal(fields.apiKey.type, 'password');
  assert.deepEqual(fields.apiKey.showWhen, {
    key: 'credentialMode',
    equals: ['manual'],
  });
  assert.equal(fields.baseUrl.default, undefined);
  assert.equal(fields.baseUrl.showWhen, undefined);
  assert.deepEqual(fields.baseUrl.requiredWhen, {
    key: 'credentialMode',
    equals: ['manual'],
  });
  assert.equal(fields.baseUrl.placeholderFrom, 'providerBaseUrl');
  assert.equal(engine.capabilities.tts.voices.some((v) => v.id === 'alloy'), true);
});
