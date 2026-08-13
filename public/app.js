const MODEL_LIST = [
  'gpt-image-2',
  'gpt-image-2-2026-04-21',
  'gpt-image-1.5',
  'gpt-image-1',
  'gpt-image-1-mini',
  'chatgpt-image-latest',
  'dall-e-2',
  'dall-e-3'
];

const PROVIDER_TYPES = {
  'openai-compatible': {
    label: 'OpenAI 兼容',
    baseUrl: 'https://api.openai.com/v1',
    models: MODEL_LIST
  },
  'stability-ai': {
    label: 'Stability AI',
    baseUrl: 'https://api.stability.ai',
    models: [
      'stable-image/generate/core',
      'stable-image/generate/ultra',
      'stable-image/edit/inpaint',
      'stable-image/edit/remove-background',
      'stable-image/edit/search-and-replace'
    ]
  },
  replicate: {
    label: 'Replicate',
    baseUrl: 'https://api.replicate.com',
    models: [
      'black-forest-labs/flux-1.1-pro',
      'black-forest-labs/flux-1.1-pro-ultra',
      'stability-ai/stable-diffusion-3.5-large',
      'stability-ai/stable-diffusion-3.5-medium',
      'google-deepmind/imagen-4'
    ]
  },
  gemini: {
    label: 'Google Gemini',
    baseUrl: 'https://generativelanguage.googleapis.com',
    models: [
      'imagen-4.0-generate-001',
      'imagen-4.0-edit-001',
      'imagen-3.0-generate-001',
      'imagen-3.0-edit-001'
    ]
  }
};

const VIEW_META = {
  text: { title: '文生图', subtitle: '用提示词生成新图片' },
  image: { title: '图生图', subtitle: '上传参考图片并描述修改内容' },
  history: { title: '历史记录', subtitle: '查看、复用和管理本地生图记录' },
  settings: { title: '接口设置', subtitle: '添加多个 API，失败时自动切换' }
};

const state = {
  view: 'text',
  settings: loadSettings(),
  history: [],
  imageInputs: [],
  maskImage: null,
  currentModalRecord: null,
  currentLightboxUrl: '',
  generating: false,
  availableModels: {}
};

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

document.addEventListener('DOMContentLoaded', init);

function init() {
  bindNavigation();
  bindSettings();
  bindGenerators();
  bindFileInputs();
  bindHistory();
  bindModal();
  syncSettingsToUi();
  updateApiStatus();
  bindPromptCounters();
  refreshHistory();
}

function bindNavigation() {
  $$('.nav-item').forEach((button) => {
    button.addEventListener('click', () => switchView(button.dataset.view));
  });
  $('#topSettingsBtn').addEventListener('click', () => switchView('settings'));
}

function switchView(view) {
  state.view = view;
  $$('.nav-item').forEach((button) => {
    button.classList.toggle('active', button.dataset.view === view);
  });
  $$('.view').forEach((section) => {
    section.classList.toggle('active', section.id === `view-${view}`);
  });
  const meta = VIEW_META[view];
  $('#viewTitle').textContent = meta.title;
  $('#viewSubtitle').textContent = meta.subtitle;
  if (view === 'history') refreshHistory();
}

function bindSettings() {
  $('#settingsForm').addEventListener('submit', (event) => {
    event.preventDefault();
    state.settings = {
      providers: collectProviderValues(),
      forceB64: $('#settingsForceB64').checked,
      ephemeralKey: $('#settingsEphemeral').checked
    };
    saveSettings();
    syncSettingsToGeneration();
    updateApiStatus();
    const storageType = state.settings.ephemeralKey ? '本次会话' : '本地存储';
    showMessage('settingsMessage', `设置已保存到${storageType}，关闭后重新打开仍会保留。`, 'success');
  });

  $('#testConnection').addEventListener('click', testConnection);
  $('#addProvider').addEventListener('click', () => {
    const providers = collectProviderValues();
    providers.push(createProvider());
    renderProviderList(providers);
  });
  $('#providerList').addEventListener('click', handleProviderAction);
  $('#providerList').addEventListener('change', handleProviderTypeChange);
  $('#providerList').addEventListener('input', () => refreshCountAvailability(collectProviderValues()));
  $('#importCodexAuto').addEventListener('click', () => importCodex());
  $('#parseCodexText').addEventListener('click', () => importCodexFromPaste());
}

function handleProviderAction(event) {
  const button = event.target.closest('button[data-action]');
  if (!button) return;
  const card = button.closest('.provider-card');
  const index = Number(card?.dataset.index);
  const providers = collectProviderValues();
  if (!Number.isInteger(index) || index < 0 || index >= providers.length) return;

  if (button.dataset.action === 'remove') {
    providers.splice(index, 1);
    renderProviderList(providers);
    refreshCountAvailability(providers);
  }
  if (button.dataset.action === 'move-up' && index > 0) {
    [providers[index - 1], providers[index]] = [providers[index], providers[index - 1]];
    renderProviderList(providers);
    refreshCountAvailability(providers);
  }
  if (button.dataset.action === 'move-down' && index < providers.length - 1) {
    [providers[index + 1], providers[index]] = [providers[index], providers[index + 1]];
    renderProviderList(providers);
    refreshCountAvailability(providers);
  }
  if (button.dataset.action === 'toggle-key') {
    const input = $('[data-key="apiKey"]', card);
    input.type = input.type === 'password' ? 'text' : 'password';
  }
}

function handleProviderTypeChange(event) {
  if (event.target.dataset.key !== 'type') return;
  const card = event.target.closest('.provider-card');
  const providers = collectProviderValues();
  const index = Number(card?.dataset.index);
  if (!Number.isInteger(index) || index < 0 || index >= providers.length) return;

  const type = event.target.value;
  const presetModels = PROVIDER_TYPES[type]?.models || [];
  const currentModel = providers[index].model;
  const defaultModel = presetModels.includes(currentModel) ? currentModel : (presetModels[0] || 'gpt-image-2');
  providers[index].type = type;
  providers[index].model = defaultModel;
  const currentBase = providers[index].baseUrl;
  const isDefaultOpenAiBase = !currentBase || currentBase === 'https://api.openai.com/v1';
  if (isDefaultOpenAiBase && PROVIDER_TYPES[type]?.baseUrl) {
    providers[index].baseUrl = PROVIDER_TYPES[type].baseUrl;
  }
  renderProviderList(providers);
  refreshCountAvailability(providers);
}

function bindGenerators() {
  $('#textForm').addEventListener('submit', (event) => {
    event.preventDefault();
    generate('text');
  });

  $('#imageForm').addEventListener('submit', (event) => {
    event.preventDefault();
    generate('image');
  });

  $$('#textSize, #imageSize').forEach((select) => {
    select.addEventListener('change', () => {
      const prefix = select.id.startsWith('text') ? 'text' : 'image';
      $(`#${prefix}CustomSize`).hidden = select.value !== 'custom';
    });
  });
}

function bindFileInputs() {
  const dropzone = $('#imageDropzone');
  const fileInput = $('#imageInput');

  dropzone.addEventListener('click', () => fileInput.click());
  dropzone.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' || event.key === ' ') fileInput.click();
  });
  fileInput.addEventListener('change', () => addFiles(fileInput.files));
  document.addEventListener('paste', handleDocumentPaste);
  $('#pasteClipboard').addEventListener('click', async (event) => {
    event.stopPropagation();
    const result = await readClipboardImages();
    if (result.denied) {
      showToast('浏览器未授权读取剪贴板，请直接按 Ctrl+V 粘贴。', 'error');
      return;
    }
    const files = result.files;
    if (!files.length) {
      showToast('剪切板中没有可用的图片。', 'error');
      return;
    }
    await addFiles(files);
  });

  ['dragenter', 'dragover'].forEach((name) => {
    dropzone.addEventListener(name, (event) => {
      event.preventDefault();
      dropzone.classList.add('dragover');
    });
  });
  ['dragleave', 'drop'].forEach((name) => {
    dropzone.addEventListener(name, (event) => {
      event.preventDefault();
      dropzone.classList.remove('dragover');
    });
  });
  dropzone.addEventListener('drop', (event) => {
    addFiles(event.dataTransfer.files);
  });

  $('#maskButton').addEventListener('click', () => $('#maskInput').click());
  $('#maskInput').addEventListener('change', async () => {
    const file = $('#maskInput').files[0];
    if (!file) return;
    state.maskImage = await fileToDataUrl(file);
    renderMaskPreview();
  });
  $('#maskRemove').addEventListener('click', () => {
    state.maskImage = null;
    $('#maskInput').value = '';
    renderMaskPreview();
  });
}

function handleDocumentPaste(event) {
  if (state.view !== 'image') return;
  const files = [...(event.clipboardData?.items || [])]
    .filter((item) => item.type.startsWith('image/'))
    .map((item) => item.getAsFile())
    .filter(Boolean);
  if (!files.length) return;
  event.preventDefault();
  addFiles(files);
}

async function readClipboardImages() {
  if (navigator.clipboard?.read) {
    try {
      const items = await navigator.clipboard.read();
      const files = [];
      for (const item of items) {
        const type = item.types.find((value) => value.startsWith('image/'));
        if (!type) continue;
        const blob = await item.getType(type);
        files.push(new File([blob], `clipboard-${Date.now()}.${type.split('/')[1] || 'png'}`, { type }));
      }
      return { files, denied: false };
    } catch {
      return { files: [], denied: true };
    }
  }
  return { files: [], denied: true };
}

function bindHistory() {
  $('#historySearch').addEventListener('input', renderHistory);
  $('#historyFilter').addEventListener('change', renderHistory);
  $('#refreshHistory').addEventListener('click', refreshHistory);
}

function bindModal() {
  $('#modalClose').addEventListener('click', closeHistoryModal);
  $('#historyModal').addEventListener('click', (event) => {
    if (event.target === $('#historyModal')) closeHistoryModal();
  });
  $('#modalReuse').addEventListener('click', () => {
    const record = state.currentModalRecord;
    closeHistoryModal();
    if (record) reuseRecord(record);
  });
  $('#modalCopy').addEventListener('click', () => copyPrompt(state.currentModalRecord?.prompt || ''));
  $('#modalDownload').addEventListener('click', () => downloadCurrentModalImage());
  $('#modalDelete').addEventListener('click', () => {
    if (state.currentModalRecord) deleteRecord(state.currentModalRecord.id);
  });

  $('#lightboxClose').addEventListener('click', closeLightbox);
  $('#lightboxCopy').addEventListener('click', copyCurrentImage);
  $('#lightbox').addEventListener('click', (event) => {
    if (event.target === $('#lightbox')) closeLightbox();
  });
}

function bindPromptCounters() {
  $('#textPrompt').addEventListener('input', () => {
    $('#textPromptCount').textContent = $('#textPrompt').value.length;
  });
  $('#imagePrompt').addEventListener('input', () => {
    $('#imagePromptCount').textContent = $('#imagePrompt').value.length;
  });
}

function syncSettingsToUi() {
  const providers = state.settings.providers?.length
    ? state.settings.providers
    : [createProvider()];
  renderProviderList(providers);
  $('#settingsForceB64').checked = Boolean(state.settings.forceB64);
  $('#settingsEphemeral').checked = Boolean(state.settings.ephemeralKey);
  syncSettingsToGeneration();
  refreshCountAvailability(providers);
}

function syncSettingsToGeneration() {
  $('#textForceB64').checked = Boolean(state.settings.forceB64);
  $('#imageForceB64').checked = Boolean(state.settings.forceB64);
}

function updateApiStatus() {
  const providers = state.settings.providers || [];
  const configured = providers.some((provider) => Boolean(provider.apiKey));
  const text = configured ? `已配置 ${providers.length} 个 API` : '未配置接口';
  $('#apiStatus').textContent = text;
  $('#sidebarApiText').textContent = text;
  $('#apiStatus').classList.toggle('ready', configured);
  $('#apiStatus').classList.toggle('error', !configured);
  $('#sidebarApiDot').classList.toggle('ready', configured);
  $('#sidebarApiDot').classList.toggle('error', !configured);
}

async function generate(mode) {
  if (state.generating) return;
  const providers = collectProviderValues();
  refreshCountAvailability(providers);
  const settings = {
    providers,
    forceB64: $('#settingsForceB64').checked
  };

  const providerError = validateProviders(providers);
  if (providerError) {
    showToast(providerError, 'error');
    switchView('settings');
    return;
  }

  const prefix = mode === 'text' ? 'text' : 'image';
  const prompt = $(`#${prefix}Prompt`).value.trim();
  if (!prompt) {
    showToast('提示词不能为空。', 'error');
    $(`#${prefix}Prompt`).focus();
    return;
  }
  if (mode === 'image' && state.imageInputs.length === 0) {
    showToast('图生图模式至少需要一张参考图片。', 'error');
    return;
  }

  let size;
  try {
    size = getSizeValue(prefix);
  } catch (error) {
    showToast(error.message, 'error');
    if (prefix === 'text') $('#textCustomSizeInput').focus();
    if (prefix === 'image') $('#imageCustomSizeInput').focus();
    return;
  }

  const supportsCount = providers.some((provider) => provider.type === 'openai-compatible');
  const count = supportsCount
    ? Math.max(1, Math.min(10, Number($(`#${prefix}N`).value || 1)))
    : 1;

  const payload = {
    mode,
    settings,
    model: $(`#${prefix}Model`).value.trim(),
    prompt,
    negativePrompt: $(`#${prefix}Negative`).value.trim(),
    size,
    quality: $(`#${prefix}Quality`).value,
    outputFormat: $(`#${prefix}OutputFormat`).value,
    background: $(`#${prefix}Background`).value,
    moderation: $(`#${prefix}Moderation`).value,
    n: count,
    forceB64: $(`#${prefix}ForceB64`).checked || settings.forceB64,
    inputImages: mode === 'image' ? state.imageInputs.map((item) => item.dataUrl) : [],
    maskImage: mode === 'image' && state.maskImage ? state.maskImage : null,
    inputFidelity: mode === 'image' ? $('#imageInputFidelity').value : ''
  };

  const button = $(`#${prefix}Generate`);
  const originalText = button.innerHTML;
  state.generating = true;
  button.disabled = true;
  button.innerHTML = '<span class="loading-spinner"></span> 正在生成';
  hideResult(prefix);

  try {
    const response = await fetch('/api/generate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await response.json();
    if (!response.ok) {
      throw new Error(data.error || '生成失败。');
    }
    renderResult(prefix, data.record.generatedImages);
    showToast('生成完成，已保存到历史记录。', 'success');
    await refreshHistory();
  } catch (error) {
    showToast(error.message || '生成失败。', 'error');
    showResultError(prefix, error.message || '生成失败。');
  } finally {
    state.generating = false;
    button.disabled = false;
    button.innerHTML = originalText;
  }
}

function getSizeValue(prefix) {
  const select = $(`#${prefix}Size`);
  if (select.value !== 'custom') return select.value;
  const custom = $(`#${prefix}CustomSizeInput`).value.trim();
  if (!/^\d{2,5}x\d{2,5}$/i.test(custom)) {
    throw new Error('自定义分辨率格式应为 WIDTHxHEIGHT，例如 2048x1024。');
  }
  return custom;
}

function hideResult(prefix) {
  const container = $(`#${prefix}Result`);
  container.hidden = true;
  container.innerHTML = '';
}

function renderResult(prefix, images) {
  const container = $(`#${prefix}Result`);
  container.hidden = false;
  container.innerHTML = `
    <div class="result-heading">
      <h4>生成结果</h4>
      <span class="param-chip">${images.length} 张</span>
    </div>
    <div class="result-grid">
      ${images.map((image) => renderResultCard(image)).join('')}
    </div>
  `;
  $$('[data-action="preview"]', container).forEach((button) => {
    button.addEventListener('click', () => openLightbox(button.dataset.url));
  });
}

function renderResultCard(image) {
  const url = image.url || image.remoteUrl;
  return `
    <article class="result-card">
      <img src="${escapeHtml(url)}" alt="生成图片" />
      <div class="result-card-body">
        <div class="result-card-actions">
          <button class="secondary-button" type="button" data-action="preview" data-url="${escapeHtml(url)}">在线预览</button>
          <a class="secondary-button" href="${escapeHtml(url)}" download>下载</a>
        </div>
      </div>
    </article>
  `;
}

function showResultError(prefix, message) {
  const container = $(`#${prefix}Result`);
  container.hidden = false;
  container.innerHTML = `<div class="settings-message error">${escapeHtml(message)}</div>`;
}

async function addFiles(fileList) {
  const files = [...fileList].filter((file) => file.type.startsWith('image/'));
  if (!files.length) {
    showToast('请选择图片文件。', 'error');
    return;
  }
  for (const file of files) {
    if (file.size > 50 * 1024 * 1024) {
      showToast(`${file.name} 超过 50MB，已跳过。`, 'error');
      continue;
    }
    const dataUrl = await fileToDataUrl(file);
    state.imageInputs.push({
      id: crypto.randomUUID(),
      name: file.name,
      dataUrl
    });
  }
  $('#imageInput').value = '';
  renderImagePreviews();
}

async function fileToDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error('读取图片失败。'));
    reader.readAsDataURL(file);
  });
}

function renderImagePreviews() {
  const container = $('#imagePreviews');
  container.innerHTML = state.imageInputs
    .map(
      (item) => `
        <div class="preview-item">
          <img src="${item.dataUrl}" alt="${escapeHtml(item.name)}" />
          <button type="button" data-id="${item.id}" aria-label="移除图片">×</button>
        </div>
      `
    )
    .join('');
  $$('.preview-item button', container).forEach((button) => {
    button.addEventListener('click', () => {
      state.imageInputs = state.imageInputs.filter((item) => item.id !== button.dataset.id);
      renderImagePreviews();
    });
  });
}

function renderMaskPreview() {
  const preview = $('#maskPreview');
  preview.hidden = !state.maskImage;
  if (state.maskImage) {
    $('img', preview).src = state.maskImage;
  }
}

async function refreshHistory() {
  try {
    const response = await fetch('/api/history');
    if (!response.ok) throw new Error('读取历史记录失败。');
    state.history = await response.json();
    renderHistory();
  } catch (error) {
    showToast(error.message, 'error');
  }
}

function renderHistory() {
  const search = $('#historySearch').value.trim().toLowerCase();
  const filter = $('#historyFilter').value;
  const records = state.history.filter((record) => {
    const haystack = [
      record.prompt,
      record.negativePrompt,
      record.model,
      record.providerName,
      record.baseUrl,
      record.modelOverride,
      record.size,
      record.quality,
      record.outputFormat,
      record.mode
    ]
      .join(' ')
      .toLowerCase();
    const matchesSearch = !search || haystack.includes(search);
    const matchesFilter = filter === 'all' || record.mode === filter;
    return matchesSearch && matchesFilter;
  });

  $('#historyEmpty').hidden = records.length > 0;
  $('#historyGrid').innerHTML = records.map(renderHistoryCard).join('');

  $$('.history-card', $('#historyGrid')).forEach((card) => {
    const id = card.dataset.id;
    card.addEventListener('click', () => openHistoryModal(id));
    $$('button', card).forEach((button) => {
      button.addEventListener('click', (event) => {
        event.stopPropagation();
        const record = state.history.find((item) => item.id === id);
        if (!record) return;
        if (button.dataset.action === 'reuse') reuseRecord(record);
        if (button.dataset.action === 'copy') copyPrompt(record.prompt);
        if (button.dataset.action === 'delete') deleteRecord(record.id);
        if (button.dataset.action === 'view') openLightbox(record.generatedImages[0]?.url || '');
      });
    });
  });
}

function renderHistoryCard(record) {
  const image = record.generatedImages?.[0];
  const imageUrl = image?.url || image?.remoteUrl || '';
  const modeLabel = record.mode === 'text' ? '文生图' : '图生图';
  const badgeClass = record.mode === 'image' ? 'mode-badge image' : 'mode-badge';
  return `
    <article class="history-card" data-id="${record.id}">
      <img src="${escapeHtml(imageUrl)}" alt="历史生成图片" loading="lazy" />
      <div class="history-card-body">
        <div class="history-card-meta">
          <span class="${badgeClass}">${modeLabel}</span>
          <span class="history-card-time">${formatDate(record.createdAt)}</span>
        </div>
        <p class="history-card-prompt">${escapeHtml(record.prompt)}</p>
        <div class="history-card-params">
          <span class="param-chip">${escapeHtml(record.model)}</span>
          <span class="param-chip">${escapeHtml(record.providerName || '接口')}</span>
          <span class="param-chip">${escapeHtml(record.size)}</span>
          <span class="param-chip">${escapeHtml(record.quality)}</span>
        </div>
        <div class="history-card-actions">
          <button class="secondary-button" type="button" data-action="reuse">复用配置</button>
          <button class="secondary-button" type="button" data-action="copy">复制</button>
          <button class="danger-button" type="button" data-action="delete">删除</button>
        </div>
      </div>
    </article>
  `;
}

function openHistoryModal(id) {
  const record = state.history.find((item) => item.id === id);
  if (!record) return;
  state.currentModalRecord = record;
  const image = record.generatedImages?.[0];
  const imageUrl = image?.url || image?.remoteUrl || '';

  $('#modalImage').src = imageUrl;
  $('#modalTitle').textContent = record.mode === 'text' ? '文生图记录' : '图生图记录';
  $('#modalMode').textContent = record.mode === 'text' ? '文生图' : '图生图';
  $('#modalMode').className = record.mode === 'image' ? 'mode-badge image' : 'mode-badge';
  $('#modalTime').textContent = formatDate(record.createdAt);
  $('#modalPrompt').textContent = record.prompt || '无提示词';

  $('#modalParams').innerHTML = [
    ['使用接口', record.providerName || '未知'],
    ['模型', record.model],
    ['分辨率', record.size],
    ['质量', record.quality],
    ['图片数量', record.n],
    ['输出格式', record.outputFormat || 'auto'],
    ['背景', record.background || 'auto'],
    ['审核等级', record.moderation || 'auto'],
    ['输入保真度', record.inputFidelity || '默认'],
    ['参考图片', (record.inputImages || []).length || 0]
  ]
    .map(
      ([label, value]) => `
        <div class="param-row">
          <span>${label}</span>
          <span>${escapeHtml(String(value))}</span>
        </div>
      `
    )
    .join('');

  $('#historyModal').hidden = false;
}

function closeHistoryModal() {
  $('#historyModal').hidden = true;
  state.currentModalRecord = null;
}

async function reuseRecord(record) {
  switchView(record.mode);
  const prefix = record.mode === 'text' ? 'text' : 'image';
  $(`#${prefix}Model`).value = record.model || record.modelOverride || '';
  $(`#${prefix}Prompt`).value = record.prompt || '';
  $(`#${prefix}Negative`).value = record.negativePrompt || '';
  $(`#${prefix}N`).value = record.n || 1;
  $(`#${prefix}Quality`).value = record.quality || 'auto';
  $(`#${prefix}OutputFormat`).value = record.outputFormat || 'auto';
  $(`#${prefix}Background`).value = record.background || 'auto';
  $(`#${prefix}Moderation`).value = record.moderation || 'auto';
  $(`#${prefix}ForceB64`).checked = Boolean(record.forceB64);
  setSizeValue(prefix, record.size);
  $(`#${prefix}PromptCount`).textContent = (record.prompt || '').length;

  if (record.mode === 'image') {
    $('#imageInputFidelity').value = record.inputFidelity || '';
    state.imageInputs = [];
    state.maskImage = null;
    for (const input of record.inputImages || []) {
      const dataUrl = await urlToDataUrl(input.url);
      if (dataUrl) {
        state.imageInputs.push({
          id: crypto.randomUUID(),
          name: input.originalName || input.filename || 'reference.png',
          dataUrl
        });
      }
    }
    renderImagePreviews();
    renderMaskPreview();
  }
  showToast('已载入该记录配置，可直接修改后生成。', 'success');
}

function setSizeValue(prefix, size) {
  const select = $(`#${prefix}Size`);
  const known = [...select.options].some((option) => option.value === size);
  if (known) {
    select.value = size;
    $(`#${prefix}CustomSize`).hidden = true;
    $(`#${prefix}CustomSizeInput`).value = '';
  } else {
    select.value = 'custom';
    $(`#${prefix}CustomSize`).hidden = false;
    $(`#${prefix}CustomSizeInput`).value = size || '';
  }
}

async function urlToDataUrl(url) {
  if (!url) return null;
  try {
    const response = await fetch(url);
    if (!response.ok) return null;
    const blob = await response.blob();
    return await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = reject;
      reader.readAsDataURL(blob);
    });
  } catch {
    return null;
  }
}

async function deleteRecord(id) {
  if (!confirm('确定删除这条记录？删除后无法恢复。')) return;
  try {
    const response = await fetch(`/api/history/${id}`, { method: 'DELETE' });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || '删除失败。');
    showToast('记录已删除。', 'success');
    closeHistoryModal();
    await refreshHistory();
  } catch (error) {
    showToast(error.message, 'error');
  }
}

function copyPrompt(prompt) {
  if (!prompt) return;
  navigator.clipboard
    .writeText(prompt)
    .then(() => showToast('提示词已复制。', 'success'))
    .catch(() => showToast('复制失败，请手动复制。', 'error'));
}

function openLightbox(url) {
  if (!url) return;
  state.currentLightboxUrl = url;
  $('#lightboxImage').src = url;
  $('#lightbox').hidden = false;
}

async function copyCurrentImage() {
  const url = state.currentLightboxUrl;
  if (!url) return;
  try {
    const response = await fetch(url);
    if (!response.ok) throw new Error('图片读取失败');
    const blob = await response.blob();
    if (!blob.type.startsWith('image/')) {
      throw new Error('目标不是图片');
    }
    if (!navigator.clipboard?.write || typeof ClipboardItem === 'undefined') {
      throw new Error('当前浏览器不支持直接复制图片');
    }
    await navigator.clipboard.write([
      new ClipboardItem({ [blob.type]: blob })
    ]);
    showToast('图片已复制。', 'success');
  } catch (error) {
    showToast(error.message || '复制图片失败。', 'error');
  }
}

function closeLightbox() {
  $('#lightbox').hidden = true;
  state.currentLightboxUrl = '';
  $('#lightboxImage').src = '';
}

function downloadCurrentModalImage() {
  const record = state.currentModalRecord;
  const image = record?.generatedImages?.[0];
  const url = image?.url || image?.remoteUrl;
  if (!url) return;
  const a = document.createElement('a');
  a.href = url;
  a.download = image?.filename || `${record.id}.png`;
  document.body.appendChild(a);
  a.click();
  a.remove();
}

async function testConnection() {
  const settings = {
    providers: collectProviderValues()
  };
  const providerError = validateProviders(settings.providers);
  if (providerError) {
    showMessage('settingsMessage', providerError, 'error');
    return;
  }

  const button = $('#testConnection');
  button.disabled = true;
  button.textContent = '正在测试';
  try {
    const response = await fetch('/api/test', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ settings })
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || data.message || '连接失败。');
    applyTestedModels(data.results || []);
    const details = (data.results || [])
      .map((item) => `${item.name || item.baseUrl}：${item.message}`)
      .join('\n');
    showMessage('settingsMessage', `${data.message}\n${details}`, data.ok ? 'success' : 'error');
  } catch (error) {
    showMessage('settingsMessage', error.message, 'error');
  } finally {
    button.disabled = false;
    button.textContent = '测试连接';
  }
}

function applyTestedModels(results) {
  const cards = $$('.provider-card', $('#providerList'));
  const providers = collectProviderValues();
  let changed = false;

  for (let index = 0; index < cards.length; index += 1) {
    const card = cards[index];
    const provider = providers[index];
    const result = results[index];
    if (!provider || !result?.ok || !Array.isArray(result.models) || !result.models.length) continue;

    state.availableModels[provider.id] = result.models;
    const current = provider.model;
    const defaultModel = result.models.includes(current) ? current : selectImageModel(result.models);
    provider.model = defaultModel;
    changed = true;
  }

  if (changed) {
    renderProviderList(providers);
  }
}

function showMessage(id, message, type = '') {
  const el = $(`#${id}`);
  el.hidden = false;
  el.textContent = message;
  el.className = `settings-message ${type}`;
}

function showToast(message, type = '') {
  const toast = document.createElement('div');
  toast.className = `toast ${type}`;
  toast.textContent = message;
  $('#toastRegion').appendChild(toast);
  setTimeout(() => toast.remove(), 3800);
}

function loadSettings() {
  const fallback = {
    providers: [],
    forceB64: false,
    ephemeralKey: false
  };
  try {
    const raw = sessionStorage.getItem('image2-studio-settings-v1') || localStorage.getItem('image2-studio-settings-v1');
    if (!raw) return fallback;
    const stored = JSON.parse(raw);
    if (Array.isArray(stored.providers)) {
      return {
        providers: stored.providers.map(normalizeStoredProvider).filter(Boolean),
        forceB64: Boolean(stored.forceB64),
        ephemeralKey: Boolean(stored.ephemeralKey)
      };
    }
    if (stored.apiKey || stored.baseUrl) {
      return {
        providers: [
          {
            id: stored.id || 'provider-1',
            name: stored.name || 'API 1',
            baseUrl: stored.baseUrl || 'https://api.openai.com/v1',
            apiKey: stored.apiKey || '',
            model: stored.model || 'gpt-image-2'
          }
        ],
        forceB64: Boolean(stored.forceB64),
        ephemeralKey: Boolean(stored.ephemeralKey)
      };
    }
    return fallback;
  } catch {
    return fallback;
  }
}

function normalizeStoredProvider(provider) {
  if (!provider || (!provider.apiKey && !provider.baseUrl)) return null;
  return {
    id: provider.id || `provider-${crypto.randomUUID()}`,
    name: provider.name || 'API',
    baseUrl: provider.baseUrl || '',
    apiKey: provider.apiKey || '',
    model: provider.model || 'gpt-image-2',
    type: provider.type || 'openai-compatible'
  };
}

function createProvider() {
  return {
    id: crypto.randomUUID(),
    name: '',
    baseUrl: 'https://api.openai.com/v1',
    apiKey: '',
    model: 'gpt-image-2',
    type: 'openai-compatible'
  };
}

function collectProviderValues() {
  return $$('.provider-card', $('#providerList')).map((card) => ({
    id: card.dataset.id,
    name: $('[data-key="name"]', card).value.trim() || 'API',
    baseUrl: $('[data-key="baseUrl"]', card).value.trim(),
    apiKey: $('[data-key="apiKey"]', card).value.trim(),
    model: $('[data-key="model"]', card).value.trim() || 'gpt-image-2',
    type: $('[data-key="type"]', card).value.trim() || 'openai-compatible'
  }));
}

function validateProviders(providers) {
  if (!providers.length) return '请先添加至少一个 API。';
  const invalid = providers
    .map((provider, index) => {
      const missing = [];
      if (!provider.baseUrl) missing.push('Base URL');
      if (!provider.apiKey) missing.push('API Key');
      if (!provider.model) missing.push('模型');
      if (!missing.length) return '';
      return `API ${index + 1}${provider.name ? `（${provider.name}）` : ''}：缺少 ${missing.join('、')}`;
    })
    .filter(Boolean);
  return invalid.length ? `请完善接口信息：${invalid.join('；')}` : '';
}

function refreshCountAvailability(providers) {
  const supportsCount = providers.some((provider) => provider.type === 'openai-compatible');
  for (const id of ['textN', 'imageN']) {
    const input = $(`#${id}`);
    if (!input) continue;
    input.disabled = !supportsCount;
    input.title = supportsCount ? '' : '当前接口类型不支持一次生成多张图片';
  }
}

function renderProviderList(providers) {
  const list = providers?.length ? providers : [createProvider()];
  $('#providerList').innerHTML = list
    .map((provider, index) => providerCardTemplate(provider, index, list.length))
    .join('');
}

function providerCardTemplate(provider, index, total) {
  const isFirst = index === 0;
  const isLast = index === total - 1;
  const availableModels = state.availableModels[provider.id] || [];
  const presetModels = PROVIDER_TYPES[provider.type]?.models || [];
  const modelOptions = renderModelOptions(provider.model, availableModels, presetModels);
  const typeOptions = Object.entries(PROVIDER_TYPES)
    .map(
      ([value, config]) =>
        `<option value="${escapeHtml(value)}" ${value === provider.type ? 'selected' : ''}>${escapeHtml(config.label)}</option>`
    )
    .join('');
  return `
    <article class="provider-card" data-index="${index}" data-id="${escapeHtml(provider.id)}">
      <div class="provider-card-head">
        <span class="provider-index">API ${index + 1}</span>
        <input data-key="name" value="${escapeHtml(provider.name)}" placeholder="接口名称" />
      </div>
      <div class="provider-grid">
        <label class="field">
          <span>接口类型</span>
          <select data-key="type">${typeOptions}</select>
        </label>
        <label class="field">
          <span>API Base URL</span>
          <input data-key="baseUrl" value="${escapeHtml(provider.baseUrl)}" placeholder="https://api.openai.com/v1" />
        </label>
        <label class="field">
          <span>API Key</span>
          <div class="secret-field">
            <input data-key="apiKey" type="password" value="${escapeHtml(provider.apiKey)}" placeholder="sk-..." autocomplete="off" />
            <button class="icon-button" type="button" data-action="toggle-key" aria-label="显示或隐藏 API Key">
              <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/></svg>
            </button>
          </div>
        </label>
        <label class="field">
          <span>模型</span>
          <select data-key="model">${modelOptions}</select>
        </label>
      </div>
      <div class="provider-actions">
        <button class="secondary-button" type="button" data-action="move-up" ${isFirst ? 'disabled' : ''}>上移</button>
        <button class="secondary-button" type="button" data-action="move-down" ${isLast ? 'disabled' : ''}>下移</button>
        <button class="danger-button" type="button" data-action="remove">删除</button>
      </div>
    </article>
  `;
}

function renderModelOptions(currentModel, availableModels, presetModels = []) {
  const options = new Map();
  const addOption = (value, label) => {
    if (!value) return;
    options.set(value, label || value);
  };

  addOption(currentModel, currentModel);
  for (const model of availableModels) {
    addOption(model, model);
  }
  for (const model of presetModels) {
    addOption(model, model);
  }

  if (!options.size) {
    addOption('gpt-image-2', 'gpt-image-2');
  }

  return [...options.entries()]
    .map(([value, label]) => `<option value="${escapeHtml(value)}">${escapeHtml(label)}</option>`)
    .join('');
}

function selectImageModel(models) {
  if (!Array.isArray(models) || !models.length) return '';
  const preferred = ['gpt-image', 'dall-e', 'dall_e', 'dalle', 'image', 'imagen', 'flux', 'stable-diffusion', 'sdxl', 'midjourney'];
  const byName = models.find((model) => preferred.some((word) => String(model).toLowerCase().includes(word)));
  if (byName) return byName;
  return models.find((model) => /image|img|draw|diffusion|dall/i.test(String(model))) || models[0];
}

function saveSettings() {
  const raw = JSON.stringify(state.settings);
  if (state.settings.ephemeralKey) {
    sessionStorage.setItem('image2-studio-settings-v1', raw);
    localStorage.removeItem('image2-studio-settings-v1');
  } else {
    localStorage.setItem('image2-studio-settings-v1', raw);
    sessionStorage.removeItem('image2-studio-settings-v1');
  }
}

async function importCodex() {
  try {
    const response = await fetch('/api/import-codex');
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || '读取 Codex 配置失败。');
    mergeProviders(data.providers || []);
    showMessage('settingsMessage', `${data.message || '识别成功'}`, 'success');
  } catch (error) {
    showMessage('settingsMessage', error.message, 'error');
  }
}

async function importCodexFromPaste() {
  const configText = $('#codexConfigText').value.trim();
  const authText = $('#codexAuthText').value.trim();
  if (!configText || !authText) {
    showMessage('settingsMessage', '请粘贴 config.toml 和 auth.json 内容。', 'error');
    return;
  }
  try {
    const response = await fetch('/api/import-codex', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ configText, authText })
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || '解析失败。');
    mergeProviders(data.providers || []);
    showMessage('settingsMessage', `${data.message || '解析成功'}`, 'success');
  } catch (error) {
    showMessage('settingsMessage', error.message, 'error');
  }
}

function mergeProviders(imported) {
  const current = collectProviderValues();
  const merged = current.filter((provider) => provider.apiKey || provider.baseUrl);
  for (const provider of imported) {
    merged.push({
      id: crypto.randomUUID(),
      name: provider.name || 'Codex API',
      baseUrl: provider.baseUrl || '',
      apiKey: provider.apiKey || '',
      model: provider.model || 'gpt-image-2',
      type: provider.type || 'openai-compatible'
    });
  }
  state.settings = {
    providers: merged,
    forceB64: Boolean(state.settings.forceB64),
    ephemeralKey: Boolean(state.settings.ephemeralKey)
  };
  saveSettings();
  renderProviderList(merged);
  refreshCountAvailability(merged);
  updateApiStatus();
}

function maskApiKey(key) {
  if (!key) return '';
  if (key.length <= 10) return `${key.slice(0, 3)}***`;
  return `${key.slice(0, 6)}…${key.slice(-4)}`;
}

function formatDate(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit'
  }).format(date);
}

function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#039;');
}
