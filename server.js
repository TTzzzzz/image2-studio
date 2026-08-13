import http from 'node:http';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import os from 'node:os';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.join(__dirname, 'public');
const dataDir = process.env.IMAGE2_DATA_DIR
  ? path.resolve(process.env.IMAGE2_DATA_DIR)
  : path.join(__dirname, 'data');
const imagesDir = path.join(dataDir, 'images');
const inputsDir = path.join(dataDir, 'inputs');
const historyFile = path.join(dataDir, 'history.json');

const PORT = Number(process.env.PORT || 4780);
const HOST = process.env.HOST || '127.0.0.1';
const MAX_BODY_BYTES = 80 * 1024 * 1024;
const DEFAULT_BASE_URL = 'https://api.openai.com/v1';
const REQUEST_TIMEOUT_MS = Number(process.env.REQUEST_TIMEOUT_MS || 180000);
const REMOTE_IMAGE_TIMEOUT_MS = Number(process.env.REMOTE_IMAGE_TIMEOUT_MS || 30000);
let historyQueue = Promise.resolve();

await ensureDataDirs();

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const pathname = decodeURIComponent(url.pathname);

    if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
      return serveFile(res, path.join(publicDir, 'index.html'), 'text/html; charset=utf-8');
    }

    if (req.method === 'GET' && pathname.startsWith('/public/')) {
      const relative = pathname.slice('/public/'.length);
      return servePublic(res, relative);
    }

    if (req.method === 'GET' && pathname === '/styles.css') {
      return serveFile(res, path.join(publicDir, 'styles.css'), 'text/css; charset=utf-8');
    }

    if (req.method === 'GET' && pathname === '/app.js') {
      return serveFile(res, path.join(publicDir, 'app.js'), 'text/javascript; charset=utf-8');
    }

    if (req.method === 'POST' && pathname === '/api/generate') {
      return handleGenerate(req, res);
    }

    if (req.method === 'POST' && pathname === '/api/test') {
      return handleTest(req, res);
    }

    if (req.method === 'GET' && pathname === '/api/import-codex') {
      return handleImportCodex(req, res);
    }

    if (req.method === 'POST' && pathname === '/api/import-codex') {
      return handleImportCodex(req, res);
    }

    if (req.method === 'GET' && pathname === '/api/history') {
      const history = await readHistory();
      return sendJson(res, 200, history.map(serializeRecord));
    }

    if (req.method === 'DELETE' && pathname.startsWith('/api/history/')) {
      const id = pathname.split('/')[3];
      return handleDeleteHistory(res, id);
    }

    if (req.method === 'GET' && pathname.startsWith('/api/files/')) {
      return handleFileRequest(res, pathname);
    }

    return sendJson(res, 404, { error: '接口不存在' });
  } catch (error) {
    console.error(error);
    return sendJson(res, 500, { error: safeErrorMessage(error) });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`Image2 Studio 已启动：http://${HOST}:${PORT}`);
});

async function ensureDataDirs() {
  await fs.mkdir(imagesDir, { recursive: true });
  await fs.mkdir(inputsDir, { recursive: true });
  if (!(await pathExists(historyFile))) {
    await writeJson(historyFile, []);
  }
}

async function handleGenerate(req, res) {
  const payload = await readJsonBody(req, MAX_BODY_BYTES);
  const mode = payload.mode === 'image' ? 'image' : 'text';
  const providers = normalizeProviders(payload.settings || {});
  const modelOverride = String(payload.model || '').trim();
  const prompt = String(payload.prompt || '').trim();

  if (!providers.length) {
    return sendJson(res, 400, { error: '请先在“接口设置”中添加至少一个 API。' });
  }
  if (!prompt) {
    return sendJson(res, 400, { error: '提示词不能为空。' });
  }
  if (mode === 'image' && (!Array.isArray(payload.inputImages) || payload.inputImages.length === 0)) {
    return sendJson(res, 400, { error: '图生图模式至少需要一张参考图片。' });
  }

  const id = randomUUID();
  const inputImages = await persistInputImages(id, payload.inputImages || [], payload.maskImage);
  const upstream = await requestUpstreamWithFailover({
    id,
    mode,
    payload,
    providers,
    modelOverride,
    prompt
  });

  if (!upstream.ok) {
    await cleanupFiles(inputImages.map((item) => item.path));
    return sendJson(res, upstream.status || 502, { error: upstream.error });
  }

  const generatedImages = await persistGeneratedImages(id, upstream.items, upstream.headers);
  const record = {
    id,
    createdAt: new Date().toISOString(),
    mode,
    model: upstream.model,
    prompt,
    negativePrompt: String(payload.negativePrompt || '').trim(),
    size: String(payload.size || 'auto').trim(),
    quality: String(payload.quality || 'auto').trim(),
    outputFormat: String(payload.outputFormat || 'auto').trim(),
    background: String(payload.background || 'auto').trim(),
    moderation: String(payload.moderation || 'auto').trim(),
    inputFidelity: String(payload.inputFidelity || '').trim(),
    n: Number(payload.n || 1),
    forceB64: Boolean(payload.forceB64),
    modelOverride,
    baseUrl: upstream.baseUrl,
    providerName: upstream.providerName,
    providerId: upstream.providerId,
    generatedImages,
    inputImages: inputImages.map(({ filename, mimeType, originalName }) => ({
      filename,
      mimeType,
      originalName
    }))
  };

  const serialized = await withHistoryLock(async () => {
    const history = await readHistory();
    history.unshift(record);
    await writeJson(historyFile, history);
    return serializeRecord(record);
  });
  return sendJson(res, 200, { record: serialized });
}

async function requestUpstreamWithFailover({ id, mode, payload, providers, modelOverride, prompt }) {
  const failures = [];
  for (const provider of providers) {
    const model = modelOverride || provider.model || 'gpt-image-2';
    const result = await requestUpstream({
      id,
      mode,
      payload,
      settings: provider,
      model,
      prompt
    });

    if (result.ok) {
      return {
        ...result,
        model,
        baseUrl: provider.baseUrl,
        providerName: provider.name,
        providerId: provider.id
      };
    }

    failures.push(`${provider.name || provider.baseUrl}: ${result.error}`);
  }

  return {
    ok: false,
    status: 502,
    error: `所有接口均不可用。${failures.join('；')}`
  };
}

async function requestUpstream({ id, mode, payload, settings, model, prompt }) {
  const type = String(settings.type || 'openai-compatible').trim();
  try {
    if (type === 'stability-ai') {
      return await requestStabilityAi({ mode, payload, settings, model, prompt });
    }
    if (type === 'replicate') {
      return await requestReplicate({ mode, payload, settings, model, prompt });
    }
    if (type === 'gemini') {
      return await requestGemini({ mode, payload, settings, model, prompt });
    }
    return await requestOpenAICompatible({ mode, payload, settings, model, prompt });
  } catch (error) {
    return { ok: false, status: 502, error: `请求上游接口失败：${safeErrorMessage(error)}` };
  }
}

async function requestOpenAICompatible({ mode, payload, settings, model, prompt }) {
  const baseUrl = settings.baseUrl;
  const headers = {
    Authorization: `Bearer ${settings.apiKey}`
  };

  let response;
  if (mode === 'text') {
    const body = {
      model,
      prompt,
      n: Number(payload.n || 1),
      size: String(payload.size || 'auto').trim(),
      quality: String(payload.quality || 'auto').trim()
    };
    addOptionalFields(body, payload);
    if (payload.forceB64 || model.startsWith('dall-e-2')) {
      body.response_format = 'b64_json';
    }
    response = await fetchWithTimeout(`${baseUrl}/images/generations`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
  } else {
    const form = new FormData();
    for (const item of payload.inputImages || []) {
      const image = await dataUrlToFilePart(item);
      if (image) {
        form.append('image', image.blob, image.filename);
      }
    }
    if (payload.maskImage) {
      const mask = await dataUrlToFilePart(payload.maskImage);
      if (mask) {
        form.append('mask', mask.blob, mask.filename);
      }
    }
    form.append('prompt', prompt);
    form.append('model', model);
    form.append('n', String(Number(payload.n || 1)));
    form.append('size', String(payload.size || 'auto').trim());
    form.append('quality', String(payload.quality || 'auto').trim());
    addOptionalFormFields(form, payload);
    if (payload.forceB64 || model.startsWith('dall-e-2')) {
      form.append('response_format', 'b64_json');
    }

    response = await fetchWithTimeout(`${baseUrl}/images/edits`, {
      method: 'POST',
      headers,
      body: form
    });
  }

  return parseUpstreamResponse(response);
}

async function requestStabilityAi({ mode, payload, settings, model, prompt }) {
  const baseUrl = settings.baseUrl;
  const form = new FormData();
  form.append('prompt', prompt);

  const outputFormat = String(payload.outputFormat || 'png').trim();
  form.append('output_format', outputFormat === 'auto' ? 'png' : outputFormat);
  appendStabilitySize(form, payload.size);

  if (mode === 'image') {
    const source = payload.inputImages?.[0];
    const image = source ? await dataUrlToFilePart(source) : null;
    if (!image) {
      return { ok: false, status: 400, error: 'Stability AI 图生图需要一张参考图片。' };
    }
    form.append('image', image.blob, image.filename);
  }

  const endpoint = mode === 'text' ? '/v2beta/stable-image/generate/core' : '/v2beta/stable-image/edit/inpaint';
  const response = await fetchWithTimeout(`${baseUrl}${endpoint}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${settings.apiKey}`,
      Accept: 'image/*'
    },
    body: form
  });

  return parseUpstreamResponse(response);
}

async function requestReplicate({ mode, payload, settings, model, prompt }) {
  const baseUrl = settings.baseUrl;
  const [modelPath, version] = String(model || '').split(':');
  if (!modelPath) {
    return { ok: false, status: 400, error: 'Replicate 模型应填写为 owner/model 或 owner/model:version。' };
  }

  const input = { prompt };
  appendReplicateSize(input, payload.size);
  if (payload.negativePrompt) input.negative_prompt = payload.negativePrompt;
  if (mode === 'image') {
    const source = payload.inputImages?.[0];
    if (source) input.image = source;
  }

  const body = {
    input
  };
  if (version) body.version = version;

  const createResponse = await fetchWithTimeout(`${baseUrl}/v1/models/${encodeURIComponent(modelPath)}/predictions`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${settings.apiKey}`,
      'Content-Type': 'application/json',
      'Prefer': 'wait=120'
    },
    body: JSON.stringify(body)
  });
  const createJson = await createResponse.json().catch(() => ({}));
  if (!createResponse.ok) {
    return { ok: false, status: createResponse.status, error: extractUpstreamError(JSON.stringify(createJson), createResponse.status) };
  }

  let prediction = createJson;
  const getUrl = prediction?.urls?.get;
  if (getUrl && !['succeeded', 'failed', 'canceled'].includes(prediction.status)) {
    for (let attempt = 0; attempt < 60; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 2000));
      const pollResponse = await fetchWithTimeout(getUrl, {
        headers: { Authorization: `Bearer ${settings.apiKey}` }
      }, REQUEST_TIMEOUT_MS);
      prediction = await pollResponse.json().catch(() => ({}));
      if (['succeeded', 'failed', 'canceled'].includes(prediction.status)) break;
    }
  }

  if (prediction.status === 'failed' || prediction.status === 'canceled') {
    return { ok: false, status: 502, error: prediction.error || 'Replicate 任务失败。' };
  }

  const output = prediction.output;
  if (!output) {
    return { ok: false, status: 502, error: 'Replicate 未返回图片。' };
  }

  const images = (Array.isArray(output) ? output : [output])
    .map((item) => {
      if (typeof item === 'string') return { url: item };
      if (item?.url) return { url: item.url };
      if (item?.image) return { url: item.image };
      return { url: item?.url || item?.image || '' };
    })
    .filter((item) => item.url);

  if (!images.length) {
    return { ok: false, status: 502, error: 'Replicate 返回内容中没有图片。' };
  }
  return { ok: true, status: 200, items: images, headers: new Headers() };
}

async function requestGemini({ mode, payload, settings, model, prompt }) {
  const baseUrl = settings.baseUrl;
  const modelName = model || 'imagen-4.0-generate-001';
  const aspectRatio = stabilityAspectRatio(payload.size);
  const mimeType = outputFormatMime(payload.outputFormat);
  const instances = [];

  if (mode === 'image') {
    const source = payload.inputImages?.[0];
    const part = source ? await dataUrlToFilePart(source) : null;
    if (!part) {
      return { ok: false, status: 400, error: 'Gemini 图生图需要一张参考图片。' };
    }
    instances.push({
      prompt,
      image: { bytesBase64Encoded: part.buffer.toString('base64') }
    });
  } else {
    instances.push({ prompt });
  }

  const body = {
    instances,
    parameters: {
      sampleCount: Math.max(1, Math.min(4, Number(payload.n || 1))),
      aspectRatio,
      outputOptions: { mimeType }
    }
  };

  const response = await fetchWithTimeout(`${baseUrl}/v1beta/models/${encodeURIComponent(modelName)}:predict`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': settings.apiKey
    },
    body: JSON.stringify(body)
  });

  const text = await response.text();
  if (!response.ok) {
    return { ok: false, status: response.status, error: extractUpstreamError(text, response.status) };
  }

  let json;
  try {
    json = JSON.parse(text);
  } catch {
    return { ok: false, status: 502, error: 'Gemini 返回了无法解析的内容。' };
  }

  const predictions = Array.isArray(json.predictions) ? json.predictions : [];
  const items = predictions
    .map((prediction) => {
      const b64 = prediction?.bytesBase64Encoded;
      if (b64) return { b64, mimeType };
      return null;
    })
    .filter(Boolean);

  if (!items.length) {
    return { ok: false, status: 502, error: 'Gemini 未返回图片。' };
  }
  return { ok: true, status: 200, items, headers: response.headers };
}

async function parseUpstreamResponse(response) {
  const contentType = response.headers.get('content-type') || '';
  let rawText = '';
  let rawBuffer = null;

  if (contentType.includes('image/')) {
    rawBuffer = Buffer.from(await response.arrayBuffer());
  } else {
    rawText = await response.text();
  }

  if (!response.ok) {
    return { ok: false, status: response.status, error: extractUpstreamError(rawText, response.status) };
  }

  if (rawBuffer) {
    const mimeType = contentType.split(';')[0].trim() || 'image/png';
    return {
      ok: true,
      status: response.status,
      items: [{ buffer: rawBuffer, mimeType }],
      headers: response.headers
    };
  }

  let json;
  try {
    json = JSON.parse(rawText);
  } catch {
    if (rawText.trim()) {
      return { ok: false, status: 502, error: '上游接口返回了无法解析的内容。' };
    }
    return { ok: false, status: 502, error: '上游接口未返回图片数据。' };
  }

  const items = extractImageItems(json);
  if (!items.length) {
    return { ok: false, status: 502, error: '上游接口返回成功，但没有找到图片数据。' };
  }
  return { ok: true, status: response.status, items, headers: response.headers };
}

function appendStabilitySize(form, size) {
  const ratio = stabilityAspectRatio(size);
  if (ratio) {
    form.append('aspect_ratio', ratio);
    return;
  }
  const parsed = parseSize(size);
  if (parsed) {
    form.append('width', String(parsed.width));
    form.append('height', String(parsed.height));
  }
}

function stabilityAspectRatio(size) {
  const map = {
    '1024x1024': '1:1',
    '1536x1024': '3:2',
    '1024x1536': '2:3',
    '2048x2048': '1:1',
    '2560x1440': '16:9',
    '3840x2160': '16:9',
    '2160x3840': '9:16'
  };
  if (size && size !== 'auto') return map[size] || '';
  return '1:1';
}

function appendReplicateSize(input, size) {
  const parsed = parseSize(size);
  if (!parsed) {
    input.width = 1024;
    input.height = 1024;
    return;
  }
  input.width = parsed.width;
  input.height = parsed.height;
}

function parseSize(size) {
  const match = /^(\d{2,5})x(\d{2,5})$/i.exec(String(size || '').trim());
  if (!match) return null;
  return { width: Number(match[1]), height: Number(match[2]) };
}

function outputFormatMime(format) {
  const value = String(format || 'png').toLowerCase();
  if (value === 'jpeg' || value === 'jpg') return 'image/jpeg';
  if (value === 'webp') return 'image/webp';
  return 'image/png';
}

function addOptionalFields(body, payload) {
  const fields = [
    ['output_format', 'outputFormat'],
    ['background', 'background'],
    ['moderation', 'moderation']
  ];
  for (const [apiName, payloadName] of fields) {
    const value = String(payload[payloadName] || '').trim();
    if (value && value !== 'auto') {
      body[apiName] = value;
    }
  }
}

function addOptionalFormFields(form, payload) {
  const fields = [
    ['output_format', 'outputFormat'],
    ['background', 'background'],
    ['moderation', 'moderation'],
    ['input_fidelity', 'inputFidelity']
  ];
  for (const [apiName, payloadName] of fields) {
    const value = String(payload[payloadName] || '').trim();
    if (value && value !== 'auto' && value !== 'none') {
      form.append(apiName, value);
    }
  }
}

function extractImageItems(payload) {
  const items = [];
  const add = (candidate) => {
    if (!candidate) return;
    if (candidate.b64_json) {
      items.push({ b64: candidate.b64_json, mimeType: candidate.content_type || candidate.mime_type || '' });
      return;
    }
    if (candidate.url) {
      items.push({ url: candidate.url, mimeType: candidate.content_type || candidate.mime_type || '' });
    }
  };

  for (const key of ['data', 'output', 'images', 'result']) {
    if (Array.isArray(payload[key])) {
      payload[key].forEach(add);
    }
  }

  if (payload.data && typeof payload.data === 'object') add(payload.data);
  if (payload.image && typeof payload.image === 'object') add(payload.image);
  return items;
}

async function persistInputImages(id, inputImages, maskImage) {
  const saved = [];
  const all = [];
  for (let index = 0; index < inputImages.length; index += 1) {
    all.push({ source: inputImages[index], role: 'input', index });
  }
  if (maskImage) {
    all.push({ source: maskImage, role: 'mask', index: 0 });
  }

  for (const item of all) {
    const part = await dataUrlToFilePart(item.source);
    if (!part) continue;
    const ext = mimeToExt(part.mimeType);
    const filename = `${id}_${item.role}_${item.index}.${ext}`;
    const targetPath = path.join(inputsDir, filename);
    await fs.writeFile(targetPath, part.buffer);
    saved.push({
      path: targetPath,
      filename,
      mimeType: part.mimeType,
      originalName: item.source?.name || filename
    });
  }
  return saved;
}

async function persistGeneratedImages(id, items, upstreamHeaders) {
  const saved = [];
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    let buffer = item.buffer;
    let mimeType = item.mimeType || '';

    if (!buffer && item.b64) {
      const parsed = parseDataUrlOrBase64(item.b64);
      if (parsed) {
        buffer = parsed.buffer;
        mimeType = mimeType || parsed.mimeType;
      }
    }

    if (!buffer && item.url) {
      try {
        const fetched = await fetchRemoteImage(item.url);
        buffer = fetched.buffer;
        mimeType = mimeType || fetched.mimeType;
      } catch {
        saved.push({ remoteUrl: item.url, mimeType: mimeType || 'image/png' });
        continue;
      }
    }

    if (!buffer) {
      saved.push({ remoteUrl: item.url || '', mimeType: mimeType || 'image/png' });
      continue;
    }

    mimeType = mimeType || 'image/png';
    const ext = mimeToExt(mimeType);
    const filename = `${id}_${index + 1}.${ext}`;
    await fs.writeFile(path.join(imagesDir, filename), buffer);
    saved.push({
      filename,
      mimeType,
      bytes: buffer.length
    });
  }
  return saved;
}

async function fetchRemoteImage(url) {
  const response = await fetchWithTimeout(url, {}, REMOTE_IMAGE_TIMEOUT_MS);
  if (!response.ok) {
    throw new Error(`下载图片失败：${response.status}`);
  }
  const buffer = Buffer.from(await response.arrayBuffer());
  const mimeType = (response.headers.get('content-type') || 'image/png').split(';')[0].trim();
  return { buffer, mimeType };
}

async function dataUrlToFilePart(source) {
  if (!source) return null;
  if (typeof source === 'string') {
    const parsed = parseDataUrlOrBase64(source);
    if (!parsed) return null;
    const ext = mimeToExt(parsed.mimeType);
    return {
      buffer: parsed.buffer,
      mimeType: parsed.mimeType,
      filename: source.name || `image.${ext}`,
      blob: new Blob([parsed.buffer], { type: parsed.mimeType })
    };
  }
  if (typeof source === 'object') {
    const value = source.dataUrl || source.url || source.b64 || source.base64;
    if (!value) return null;
    const parsed = parseDataUrlOrBase64(value);
    if (!parsed) return null;
    const ext = mimeToExt(parsed.mimeType);
    return {
      buffer: parsed.buffer,
      mimeType: parsed.mimeType,
      filename: source.name || source.filename || `image.${ext}`,
      blob: new Blob([parsed.buffer], { type: parsed.mimeType })
    };
  }
  return null;
}

function parseDataUrlOrBase64(value) {
  if (!value || typeof value !== 'string') return null;
  const trimmed = value.trim();
  const dataMatch = /^data:([^;]+);base64,(.+)$/is.exec(trimmed);
  if (dataMatch) {
    return {
      mimeType: dataMatch[1].trim() || 'image/png',
      buffer: Buffer.from(dataMatch[2], 'base64')
    };
  }
  const base64Match = /^[A-Za-z0-9+/=\r\n\s]+$/.test(trimmed);
  if (base64Match && trimmed.length > 40) {
    return {
      mimeType: 'image/png',
      buffer: Buffer.from(trimmed, 'base64')
    };
  }
  return null;
}

async function handleTest(req, res) {
  const payload = await readJsonBody(req, 2 * 1024 * 1024);
  const providers = normalizeProviders(payload.settings || {});
  if (!providers.length) {
    return sendJson(res, 400, { error: '请先添加至少一个 API。' });
  }

  const results = [];
  for (const provider of providers) {
    results.push(await testProvider(provider));
  }

  const success = results.filter((item) => item.ok);
  const verified = results.filter((item) => item.verified);
  const message = success.length
    ? `${success.length}/${results.length} 个接口可用，${verified.length}/${results.length} 个已实际验证`
    : `全部接口连接失败：${results.map((item) => item.message).join('；')}`;

  return sendJson(res, 200, {
    ok: success.length > 0,
    status: success.length ? success[0].status : results[results.length - 1]?.status,
    results,
    message
  });
}

async function testProvider(provider) {
  const type = String(provider.type || 'openai-compatible').trim();
  try {
    if (type === 'stability-ai') {
      return {
        name: provider.name || provider.baseUrl,
        baseUrl: provider.baseUrl,
        ok: true,
        verified: false,
        status: 200,
        modelCount: presetModels('stability-ai').length,
        models: presetModels('stability-ai'),
        message: '已加载 Stability AI 预设模型列表，未实际验证 Key'
      };
    }
    if (type === 'replicate') {
      try {
        const response = await fetchWithTimeout(`${provider.baseUrl}/v1/models`, {
          headers: { Authorization: `Bearer ${provider.apiKey}` }
        }, REQUEST_TIMEOUT_MS);
        const text = await response.text();
        let models = [];
        try {
          const json = JSON.parse(text);
          const list = Array.isArray(json.results) ? json.results : [];
          models = list
            .map((item) => [item.owner, item.name].filter(Boolean).join('/'))
            .filter(Boolean);
        } catch {
          models = [];
        }
        if (!models.length) models = presetModels('replicate');
        return {
          name: provider.name || provider.baseUrl,
          baseUrl: provider.baseUrl,
          ok: response.ok,
          verified: response.ok,
          status: response.status,
          modelCount: models.length,
          models,
          message: response.ok ? `连接成功，读取到 ${models.length} 个模型` : extractUpstreamError(text, response.status)
        };
      } catch (error) {
        return {
          name: provider.name || provider.baseUrl,
          baseUrl: provider.baseUrl,
          ok: false,
          verified: false,
          status: 502,
          modelCount: 0,
          models: [],
          message: safeErrorMessage(error)
        };
      }
    }
    if (type === 'gemini') {
      try {
        const response = await fetchWithTimeout(`${provider.baseUrl}/v1beta/models`, {
          headers: { 'x-goog-api-key': provider.apiKey }
        }, REQUEST_TIMEOUT_MS);
        const text = await response.text();
        let models = [];
        try {
          const json = JSON.parse(text);
          const list = Array.isArray(json.models) ? json.models : [];
          models = list
            .map((item) => String(item.name || '').replace(/^models\//, ''))
            .filter(Boolean);
        } catch {
          models = [];
        }
        if (!models.length) models = presetModels('gemini');
        return {
          name: provider.name || provider.baseUrl,
          baseUrl: provider.baseUrl,
          ok: response.ok,
          verified: response.ok,
          status: response.status,
          modelCount: models.length,
          models,
          message: response.ok ? `连接成功，读取到 ${models.length} 个模型` : extractUpstreamError(text, response.status)
        };
      } catch (error) {
        return {
          name: provider.name || provider.baseUrl,
          baseUrl: provider.baseUrl,
          ok: false,
          verified: false,
          status: 502,
          modelCount: 0,
          models: [],
          message: safeErrorMessage(error)
        };
      }
    }

    const response = await fetchWithTimeout(`${provider.baseUrl}/models`, {
      headers: { Authorization: `Bearer ${provider.apiKey}` }
    }, REQUEST_TIMEOUT_MS);
    const text = await response.text();
    let modelCount = 0;
    let models = [];
    try {
      const json = JSON.parse(text);
      modelCount = Array.isArray(json.data) ? json.data.length : 0;
      models = Array.isArray(json.data) ? json.data.map((item) => item.id).filter(Boolean) : [];
    } catch {
      modelCount = 0;
      models = [];
    }
    return {
      name: provider.name || provider.baseUrl,
      baseUrl: provider.baseUrl,
      ok: response.ok,
      verified: response.ok,
      status: response.status,
      modelCount,
      models,
      message: response.ok ? `连接成功，读取到 ${modelCount} 个模型` : extractUpstreamError(text, response.status)
    };
  } catch (error) {
    return {
      name: provider.name || provider.baseUrl,
      baseUrl: provider.baseUrl,
      ok: false,
      verified: false,
      status: 502,
      modelCount: 0,
      models: [],
      message: safeErrorMessage(error)
    };
  }
}

function presetModels(type) {
  const map = {
    'stability-ai': [
      'stable-image/generate/core',
      'stable-image/generate/ultra',
      'stable-image/edit/inpaint',
      'stable-image/edit/remove-background',
      'stable-image/edit/search-and-replace'
    ],
    replicate: [
      'black-forest-labs/flux-1.1-pro',
      'black-forest-labs/flux-1.1-pro-ultra',
      'stability-ai/stable-diffusion-3.5-large',
      'stability-ai/stable-diffusion-3.5-medium',
      'google-deepmind/imagen-4'
    ],
    gemini: [
      'imagen-4.0-generate-001',
      'imagen-4.0-edit-001',
      'imagen-3.0-generate-001',
      'imagen-3.0-edit-001'
    ]
  };
  return map[type] || [];
}

async function handleImportCodex(req, res) {
  const payload = req.method === 'POST' ? await readJsonBody(req, 2 * 1024 * 1024) : {};
  const configText = String(payload.configText || '').trim();
  const authText = String(payload.authText || '').trim();

  let providers = [];
  if (configText && authText) {
    providers = parseCodexText(configText, authText);
  } else {
    const home = os.homedir();
    const configPath = path.join(home, '.codex', 'config.toml');
    const authPath = path.join(home, '.codex', 'auth.json');
    const [config, auth] = await Promise.all([
      readTextIfExists(configPath),
      readTextIfExists(authPath)
    ]);
    if (!config || !auth) {
      return sendJson(res, 404, {
        error: '未找到 ~/.codex/config.toml 或 ~/.codex/auth.json。也可粘贴内容后解析。'
      });
    }
    providers = parseCodexText(config, auth);
  }

  if (!providers.length) {
    return sendJson(res, 400, { error: '未能从 Codex 配置中识别出 API 信息。' });
  }

  return sendJson(res, 200, {
    providers,
    message: `识别到 ${providers.length} 个 API`
  });
}

async function readTextIfExists(filePath) {
  try {
    return await fs.readFile(filePath, 'utf8');
  } catch {
    return '';
  }
}

function parseCodexText(configText, authText) {
  const config = parseSimpleToml(configText);
  let auth = {};
  try {
    auth = JSON.parse(authText);
  } catch {
    auth = parseSimpleAuth(authText);
  }

  const apiKey = String(auth.OPENAI_API_KEY || '').trim();
  const model = String(config.model || config.model_provider || '').trim();
  const baseUrl = pickBaseUrl(config);
  if (!apiKey || !baseUrl) return [];

  return [
    {
      id: cryptoId(),
      name: config.model_provider || 'Codex OpenAI',
      baseUrl: normalizeBaseUrl(baseUrl),
      apiKey,
      model: model || 'gpt-image-2',
      type: 'openai-compatible'
    }
  ];
}

function pickBaseUrl(config) {
  const providerSections = config.providers || {};
  const names = Object.keys(providerSections);
  if (names.length) {
    for (const name of names) {
      const provider = providerSections[name];
      if (provider.base_url) return provider.base_url;
    }
  }
  return config.base_url || '';
}

function parseSimpleToml(text) {
  const result = { providers: {} };
  let section = '';
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;

    const sectionMatch = /^\[(.+)\]$/.exec(line);
    if (sectionMatch) {
      section = sectionMatch[1].trim();
      continue;
    }

    const keyValue = /^([A-Za-z0-9_.-]+)\s*=\s*(.+)$/.exec(line);
    if (!keyValue) continue;
    const key = keyValue[1].trim();
    const value = parseTomlValue(keyValue[2].trim());
    if (value == null) continue;

    if (section === 'model_providers.OpenAI') {
      result.providers.OpenAI = result.providers.OpenAI || {};
      result.providers.OpenAI[key] = value;
    } else if (section.startsWith('model_providers.')) {
      const name = section.slice('model_providers.'.length);
      result.providers[name] = result.providers[name] || {};
      result.providers[name][key] = value;
    } else {
      result[key] = value;
    }
  }
  return result;
}

function parseTomlValue(value) {
  if (value.startsWith('"') && value.endsWith('"')) {
    return value.slice(1, -1).replace(/\\"/g, '"');
  }
  if (value === 'true') return true;
  if (value === 'false') return false;
  if (/^-?\d+$/.test(value)) return Number(value);
  return value.replace(/^["']|["']$/g, '');
}

function parseSimpleAuth(text) {
  const result = {};
  for (const match of text.matchAll(/["']?([A-Z0-9_]+)["']?\s*:\s*["']([^"']+)["']/g)) {
    result[match[1]] = match[2];
  }
  return result;
}

function cryptoId() {
  return randomUUID();
}

async function handleDeleteHistory(res, id) {
  if (!/^[a-f0-9-]{36}$/i.test(id || '')) {
    return sendJson(res, 400, { error: '记录 ID 无效。' });
  }
  const record = await withHistoryLock(async () => {
    const history = await readHistory();
    const found = history.find((item) => item.id === id);
    if (!found) return null;
    const nextHistory = history.filter((item) => item.id !== id);
    await writeJson(historyFile, nextHistory);
    return found;
  });
  if (!record) {
    return sendJson(res, 404, { error: '记录不存在。' });
  }
  for (const image of record.generatedImages || []) {
    if (image.filename) await deleteIfExists(path.join(imagesDir, image.filename));
  }
  for (const image of record.inputImages || []) {
    if (image.filename) await deleteIfExists(path.join(inputsDir, image.filename));
  }
  return sendJson(res, 200, { ok: true });
}

async function handleFileRequest(res, pathname) {
  const parts = pathname.split('/');
  const id = parts[3];
  const kind = parts[4];
  const filename = parts[5];
  if (!id || !kind || !filename || path.basename(filename) !== filename) {
    return sendJson(res, 400, { error: '文件路径无效。' });
  }
  const history = await readHistory();
  const record = history.find((item) => item.id === id);
  if (!record) {
    return sendJson(res, 404, { error: '记录不存在。' });
  }

  let filePath = null;
  let mimeType = 'image/png';
  if (kind === 'generated') {
    const found = (record.generatedImages || []).find((item) => item.filename === filename);
    if (found) {
      filePath = path.join(imagesDir, filename);
      mimeType = found.mimeType || mimeType;
    }
  } else if (kind === 'input') {
    const found = (record.inputImages || []).find((item) => item.filename === filename);
    if (found) {
      filePath = path.join(inputsDir, filename);
      mimeType = found.mimeType || mimeType;
    }
  }
  if (!filePath) {
    return sendJson(res, 404, { error: '文件不存在。' });
  }
  return serveFile(res, filePath, mimeType);
}

async function servePublic(res, relative) {
  const safe = path.normalize(relative).replace(/^(\.\.[\/\\])+/, '');
  const filePath = path.join(publicDir, safe);
  if (!filePath.startsWith(publicDir)) {
    return sendJson(res, 403, { error: '禁止访问。' });
  }
  const ext = path.extname(filePath).toLowerCase();
  const mime = mimeMap[ext] || 'application/octet-stream';
  return serveFile(res, filePath, mime);
}

async function serveFile(res, filePath, mimeType) {
  try {
    const data = await fs.readFile(filePath);
    res.writeHead(200, {
      'Content-Type': mimeType,
      'Content-Length': data.length,
      'Cache-Control': 'no-store'
    });
    res.end(data);
  } catch {
    res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: '文件不存在。' }));
  }
}

function normalizeProviders(settings) {
  if (Array.isArray(settings.providers)) {
    return settings.providers
      .map((provider, index) => {
        const baseUrl = String(provider?.baseUrl || '').trim();
        const apiKey = String(provider?.apiKey || '').trim();
        if (!baseUrl || !apiKey) return null;
        return {
          id: String(provider?.id || `provider-${index + 1}`),
          name: String(provider?.name || `API ${index + 1}`).trim(),
          baseUrl: normalizeProviderBaseUrl(baseUrl, provider?.type),
          apiKey,
          model: String(provider?.model || 'gpt-image-2').trim(),
          type: String(provider?.type || 'openai-compatible').trim()
        };
      })
      .filter(Boolean);
  }

  const baseUrl = String(settings.baseUrl || '').trim();
  const apiKey = String(settings.apiKey || '').trim();
  if (!baseUrl || !apiKey) return [];
  return [
    {
      id: 'provider-1',
      name: 'API 1',
      baseUrl: normalizeProviderBaseUrl(baseUrl, settings.type),
      apiKey,
      model: String(settings.model || 'gpt-image-2').trim(),
      type: String(settings.type || 'openai-compatible').trim()
    }
  ];
}

function normalizeBaseUrl(value) {
  let url = value || DEFAULT_BASE_URL;
  if (!/^https?:\/\//i.test(url)) {
    url = `https://${url}`;
  }
  url = url.replace(/\/+$/, '');
  if (!/(^|\/)v\d+$/i.test(url)) {
    url = `${url}/v1`;
  }
  return url.replace(/\/+$/, '');
}

function normalizeProviderBaseUrl(value, type) {
  const normalized = normalizeUrlProtocol(value);
  if (String(type || 'openai-compatible') === 'openai-compatible') {
    return normalizeBaseUrl(normalized);
  }
  return normalized.replace(/\/+$/, '');
}

function normalizeUrlProtocol(value) {
  let url = String(value || '').trim();
  if (!/^https?:\/\//i.test(url)) {
    url = `https://${url}`;
  }
  return url.replace(/\/+$/, '');
}

async function fetchWithTimeout(url, options = {}, timeoutMs = REQUEST_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function withHistoryLock(task) {
  const run = historyQueue.then(task, task);
  historyQueue = run.catch(() => {});
  return run;
}

async function readHistory() {
  try {
    const parsed = JSON.parse(await fs.readFile(historyFile, 'utf8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function serializeRecord(record) {
  return {
    ...record,
    generatedImages: (record.generatedImages || []).map((image) => ({
      ...image,
      url: image.filename ? `/api/files/${record.id}/generated/${image.filename}` : image.remoteUrl || ''
    })),
    inputImages: (record.inputImages || []).map((image) => ({
      ...image,
      url: image.filename ? `/api/files/${record.id}/input/${image.filename}` : ''
    }))
  };
}

function readJsonBody(req, limit) {
  return readBody(req, limit).then((buffer) => {
    if (!buffer.length) return {};
    try {
      return JSON.parse(buffer.toString('utf8'));
    } catch {
      throw new Error('请求体不是有效 JSON。');
    }
  });
}

async function readBody(req, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) {
      throw new Error('请求内容过大。');
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function sendJson(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

function safeErrorMessage(error) {
  if (!error) return '未知错误';
  return error.message || String(error);
}

function extractUpstreamError(text, status) {
  if (!text) return friendlyUpstreamError('', status);
  let rawMessage = '';
  try {
    const json = JSON.parse(text);
    rawMessage = json.error?.message || json.message || '';
  } catch {
    rawMessage = text.length > 800 ? text.slice(0, 800) : text;
  }
  return friendlyUpstreamError(rawMessage, status);
}

function friendlyUpstreamError(rawMessage, status) {
  const message = String(rawMessage || '');
  if (message.toLowerCase().includes('image generation is not enabled')) {
    return '当前 API Key 未开通生图权限，请更换带生图能力的 API。';
  }
  if (status === 401 || status === 403) {
    return message
      ? `API Key 无效或没有权限（${message}）`
      : 'API Key 无效或没有权限。';
  }
  if (status === 429) {
    return message
      ? `请求过于频繁或额度不足（${message}）`
      : '请求过于频繁或额度不足。';
  }
  if (/timeout|aborted|abort/i.test(message)) {
    return '请求超时，请稍后重试。';
  }
  if (/quota|insufficient|balance|credit/i.test(message)) {
    return `当前 API 额度不足（${message}）`;
  }
  if (message) return message;
  return `上游接口返回 ${status}。`;
}

async function cleanupFiles(paths) {
  await Promise.all(paths.filter(Boolean).map((filePath) => deleteIfExists(filePath)));
}

async function deleteIfExists(filePath) {
  try {
    await fs.unlink(filePath);
  } catch {
    // Ignore missing files.
  }
}

async function writeJson(filePath, data) {
  await fs.writeFile(filePath, JSON.stringify(data, null, 2), 'utf8');
}

async function pathExists(filePath) {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

function mimeToExt(mimeType, outputFormat) {
  const mime = String(mimeType || '').toLowerCase();
  const format = String(outputFormat || '').toLowerCase();
  if (mime.includes('jpeg') || mime.includes('jpg') || format === 'jpeg') return 'jpg';
  if (mime.includes('webp') || format === 'webp') return 'webp';
  if (mime.includes('gif') || format === 'gif') return 'gif';
  if (format === 'png') return 'png';
  return 'png';
}

const mimeMap = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml'
};
