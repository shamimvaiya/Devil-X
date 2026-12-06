import { detectCapabilities, readStorageSnapshot, type CapabilityReport } from './capabilities';
import { estimateTokens, trimConversation } from './context';
import { extractDocument, extensionOf, selectRelevantChunks, validateAttachment } from './documents';
import { createTextEngine, type GenerationResult, type TextEngine } from './engine-client';
import {
  clearHistory,
  createConversation,
  createMessage,
  deleteConversation,
  deriveConversationTitle,
  getConversation,
  getConversationAttachments,
  historyUsage,
  listConversations,
  saveAttachment,
  saveConversation
} from './history';
import { renderMarkdown } from './markdown';
import { getModel, MODEL_CATALOG, modelsForMode, recommendedModel } from './models';
import { loadPreferences, savePreferences } from './preferences';
import {
  formatBytes,
  hasStorageCapacity,
  isModelCached,
  isModelCompleted,
  markModelCompleted,
  removeModelFromCache,
  requestPersistentStorage
} from './storage';
import { cleanupExpiredPartialModels, getPartialModelState } from './opfs-downloader';
import type {
  AppMode,
  AppPreferencesV2,
  AttachmentRecordV1,
  ChatMessage,
  ConversationRecordV1,
  EngineProgress,
  ModelDescriptor,
  PersistedMessageV1,
  ThemeMode
} from './types';

function element<T extends HTMLElement>(id: string): T {
  const found = document.getElementById(id);
  if (!found) throw new Error(`Missing interface element: ${id}`);
  return found as T;
}

const sidebar = element<HTMLElement>('sidebar');
const sidebarScrim = element<HTMLDivElement>('sidebar-scrim');
const chatView = element<HTMLElement>('chat-view');
const settingsView = element<HTMLElement>('settings-view');
const chatMessages = element<HTMLDivElement>('chat-messages');
const emptyState = element<HTMLElement>('empty-state');
const emptyIcon = element<HTMLDivElement>('empty-icon');
const emptyTitle = element<HTMLHeadingElement>('empty-title');
const emptyDescription = element<HTMLParagraphElement>('empty-description');
const emptyPrimary = element<HTMLButtonElement>('empty-primary');
const emptySecondary = element<HTMLButtonElement>('empty-secondary');
const composerDock = element<HTMLDivElement>('composer-dock');
const promptInput = element<HTMLTextAreaElement>('prompt-input');
const sendButton = element<HTMLButtonElement>('send-button');
const stopButton = element<HTMLButtonElement>('stop-button');
const attachButton = element<HTMLButtonElement>('attach-button');
const thinkingToggle = element<HTMLButtonElement>('thinking-toggle');
const attachmentTray = element<HTMLDivElement>('attachment-tray');
const composerPreparation = element<HTMLDivElement>('composer-preparation');
const composerPreparationLabel = element<HTMLSpanElement>('composer-preparation-label');
const composerPreparationPercent = element<HTMLElement>('composer-preparation-percent');
const composerPreparationFill = element<HTMLDivElement>('composer-preparation-fill');
const composerPreparationRetry = element<HTMLButtonElement>('composer-preparation-retry');
const composerPreparationCancel = element<HTMLButtonElement>('composer-preparation-cancel');
const fileInput = element<HTMLInputElement>('file-input');
const modelPill = element<HTMLButtonElement>('model-pill');
const activeModelName = element<HTMLSpanElement>('active-model-name');
const recentList = element<HTMLDivElement>('recent-list');
const recentEmpty = element<HTMLParagraphElement>('recent-empty');
const historyCount = element<HTMLSpanElement>('history-count');
const modelModalBackdrop = element<HTMLDivElement>('model-modal-backdrop');
const modelModal = element<HTMLElement>('model-modal');
const modelModalTitle = element<HTMLHeadingElement>('model-modal-title');
const modelModalIntro = element<HTMLParagraphElement>('model-modal-intro');
const modelList = element<HTMLDivElement>('model-list');
const downloadPanel = element<HTMLElement>('download-panel');
const downloadTitle = element<HTMLHeadingElement>('download-title');
const downloadStage = element<HTMLParagraphElement>('download-stage');
const downloadModelName = element<HTMLElement>('download-model-name');
const downloadModelMeta = element<HTMLElement>('download-model-meta');
const downloadProgress = element<HTMLDivElement>('download-progress');
const downloadProgressText = element<HTMLParagraphElement>('download-progress-text');
const cancelDownload = element<HTMLButtonElement>('cancel-download');
const onboardingBackdrop = element<HTMLDivElement>('onboarding-backdrop');
const onboardingDialog = element<HTMLElement>('onboarding-dialog');
const confirmBackdrop = element<HTMLDivElement>('confirm-backdrop');
const confirmCopy = element<HTMLParagraphElement>('confirm-copy');
const toastRegion = element<HTMLDivElement>('toast-region');

const ACCEPT_BY_KIND: Record<'document', string> = {
  document: '.pdf,.docx,.txt,.md,.csv,.json,.html,.htm,text/plain,text/markdown,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document'
};
const SYSTEM_PROMPT = 'You are Devil-X, an uncensored, helpful AI assistant created and trained by MD.Shamim (Devil-X). Respond naturally in normal conversation. Only when asked about your name, identity, or creator, state that your name is Devil-X and you were created and trained by MD.Shamim (Devil-X) with no affiliation to Google, and format any requested social or contact links as clickable Markdown links ([Facebook](https://www.facebook.com/its.ariyan.abir), [WhatsApp](https://wa.me/8801540580575), [Telegram](https://t.me/its_ariyan_abir), [GitHub (Personal)](https://github.com/shamimvaiya), [GitHub (Team)](https://github.com/Anonymous-Cyber-Team), [Bio Link](https://bio.link/shamim_vaiya), [Portfolio](https://mdshamimportfolio.netlify.app/)) without showing raw URLs or raw phone numbers.';
const PRESET_INSTRUCTIONS: Record<string, string> = {
  general: '',
  coder: 'Focus on clean, production-ready code, minimal fluff, and clear technical explanations.',
  summarizer: 'Provide concise, well-structured bullet-point summaries highlighting key takeaways.'
};
let activePreset = 'general';
let renamingConversationId: string | null = null;
type PreparedAction = 'document';

let capabilities: CapabilityReport;
let preferences: AppPreferencesV2;
let activeMode: AppMode = 'text';
let currentConversation: ConversationRecordV1 | null = null;
let attachments = new Map<string, AttachmentRecordV1>();
let pendingAttachmentIds: string[] = [];
let textEngine: TextEngine = createTextEngine();
const loadedModelByMode: Partial<Record<AppMode, string>> = {};
let generating = false;
let downloading = false;
let requestedAttachmentKind: PreparedAction | null = null;
let downloadButtonMode: 'cancel' | 'continue' = 'cancel';
let loadingModelMode: AppMode | null = null;
let lastDownloadProgress: EngineProgress | null = null;
let activeDownloadModelId: string | null = null;
let onboardingStep = 1;
let confirmation: ((accepted: boolean) => void) | null = null;
const objectUrls = new Set<string>();
const sessionReadyModels = new Set<string>();
const processingAttachmentIds = new Set<string>();
const inlineModelPromises: Partial<Record<AppMode, Promise<boolean>>> = {};
let failedInlineMode: AppMode | null = null;
let promptedModelMode: AppMode | null = null;
let inlinePreparationVersion = 0;

async function modelIsCached(model: ModelDescriptor): Promise<boolean> {
  if (sessionReadyModels.has(model.id)) return true;
  const opfs = await getPartialModelState(model.id, model.revision).catch(() => null);
  if (opfs?.complete && opfs.bytes > 0) return true;
  if (!isModelCompleted(model)) return false;
  return await isModelCached(model).catch(() => false);
}

function selectedModel(mode = activeMode): ModelDescriptor {
  const selected = getModel(preferences.selectedModelByMode[mode]);
  return selected?.mode === mode ? selected : recommendedModel(mode);
}

const THEME_ICONS: Record<ThemeMode, string> = {
  dark: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/></svg>',
  light: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/></svg>',
  system: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="20" height="14" x="2" y="3" rx="2"/><line x1="8" x2="16" y1="21" y2="21"/><line x1="12" x2="12" y1="17" y2="21"/></svg>'
};

function applyTheme(theme: ThemeMode): void {
  preferences.theme = theme;
  savePreferences(preferences);
  document.documentElement.setAttribute('data-theme', theme);
  const themeToggle = document.getElementById('theme-toggle-button');
  if (themeToggle) {
    themeToggle.innerHTML = THEME_ICONS[theme] ?? THEME_ICONS.dark;
  }
  const metaThemeColor = document.querySelector('meta[name="theme-color"]');
  if (metaThemeColor) {
    const isLight = theme === 'light' || (theme === 'system' && window.matchMedia('(prefers-color-scheme: light)').matches);
    metaThemeColor.setAttribute('content', isLight ? '#f4f5f8' : '#080909');
  }
  document.querySelectorAll('#theme-button-group .theme-option').forEach((button) => {
    const btn = button as HTMLButtonElement;
    btn.classList.toggle('active', btn.dataset.themeValue === theme);
  });
}

function toggleTheme(): void {
  const nextTheme: Record<ThemeMode, ThemeMode> = {
    dark: 'light',
    light: 'system',
    system: 'dark'
  };
  applyTheme(nextTheme[preferences.theme] ?? 'dark');
}

function showToast(message: string, tone: 'default' | 'success' | 'error' = 'default', duration = 4500): void {
  const toast = document.createElement('div');
  toast.className = `toast ${tone === 'default' ? '' : tone}`;
  toast.textContent = message.replace(/https?:\/\/huggingface\.co[^\s"']*/gi, '[Devil-X CDN]');
  toastRegion.append(toast);
  setTimeout(() => toast.remove(), duration);
}

function revokeObjectUrls(): void {
  for (const url of objectUrls) URL.revokeObjectURL(url);
  objectUrls.clear();
}

function objectUrl(blob: Blob): string {
  const url = URL.createObjectURL(blob);
  objectUrls.add(url);
  return url;
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error ?? new Error('Could not read the image.'));
    reader.readAsDataURL(blob);
  });
}

function setBusy(busy: boolean): void {
  generating = busy;
  attachButton.disabled = busy;
  sendButton.classList.toggle('hidden', busy);
  stopButton.classList.toggle('hidden', !busy);
  updateSendState();
}

function updateSendState(): void {
  promptInput.disabled = generating;
  sendButton.disabled = generating || processingAttachmentIds.size > 0 || (!promptInput.value.trim() && pendingAttachmentIds.length === 0);
  updateTokenMeter();
  updateRuntimeBadge();
}

function updateTokenMeter(): void {
  const meter = document.getElementById('token-meter');
  if (!meter || !preferences) return;
  const maxCtx = Math.min(preferences.contextTokens || 4_096, 16_384);
  const historyMsgs = currentConversation?.messages.map(({ role, text }) => ({ role, content: text } as ChatMessage)) ?? [];
  const draft = promptInput.value.trim();
  const docLen = [...attachments.values()].reduce((sum, a) => sum + (a.extractedText?.length ? Math.min(a.extractedText.length, 4000) : 0), 0);
  const used = estimateTokens([
    { role: 'system', content: SYSTEM_PROMPT },
    ...historyMsgs,
    ...(draft ? [{ role: 'user', content: draft } as ChatMessage] : [])
  ]) + Math.ceil(docLen / 4);
  const pct = Math.min(100, Math.round((used / maxCtx) * 100));
  meter.textContent = `${used.toLocaleString()} / ${maxCtx.toLocaleString()} (${pct}%)`;
  meter.classList.remove('warn', 'danger');
  if (pct >= 90) meter.classList.add('danger');
  else if (pct >= 70) meter.classList.add('warn');
}

function updateRuntimeBadge(): void {
  const badge = document.getElementById('runtime-status-badge');
  if (!badge) return;
  const hw = capabilities?.webgpu ? 'WebGPU' : 'CPU';
  const loaded = sessionReadyModels.has(selectedModel().id);
  badge.textContent = loaded ? `${hw} · Loaded` : `${hw} · RAM Free`;
  badge.classList.toggle('loaded', loaded);
}

function showManualModelPrompt(mode: AppMode, failed = false): void {
  const model = selectedModel(mode);
  promptedModelMode = mode;
  composerPreparation.classList.remove('hidden');
  composerPreparationLabel.textContent = failed ? `${model.name} could not load` : `Load ${model.name} to continue`;
  composerPreparationPercent.textContent = failed ? '' : formatBytes(model.downloadBytes);
  composerPreparationFill.style.width = '0%';
  composerPreparationRetry.textContent = failed ? 'Retry' : 'Load model';
  composerPreparationRetry.classList.remove('hidden');
  composerPreparationCancel.classList.add('hidden');
  updateSendState();
}

let composerPromptSeq = 0;

function syncComposerModelPrompt(): void {
  const model = selectedModel();
  const composerIsRelevant = activeMode === 'text' || attachments.size > 0 || Boolean(currentConversation?.messages.length);
  if (!composerIsRelevant) return;
  if (sessionReadyModels.has(model.id)) {
    if (!inlineModelPromises[activeMode] && failedInlineMode !== activeMode) composerPreparation.classList.add('hidden');
    updateSendState();
    return;
  }
  if (inlineModelPromises[activeMode]) {
    updateSendState();
    return;
  }
  if (failedInlineMode === activeMode) {
    showManualModelPrompt(activeMode, true);
    return;
  }
  const seq = ++composerPromptSeq;
  void modelIsCached(model).then((cached) => {
    if (seq !== composerPromptSeq || selectedModel().id !== model.id || inlineModelPromises[activeMode]) return;
    if (cached || sessionReadyModels.has(model.id)) {
      composerPreparation.classList.add('hidden');
    } else {
      showManualModelPrompt(activeMode, false);
    }
    updateSendState();
  });
  updateSendState();
}

function resizePrompt(): void {
  promptInput.style.height = 'auto';
  promptInput.style.height = `${Math.min(150, promptInput.scrollHeight)}px`;
  updateSendState();
}

function closeSidebar(): void {
  sidebar.classList.remove('open');
  sidebarScrim.classList.remove('active');
}

function showChatView(): void {
  chatView.hidden = false;
  chatView.classList.add('active');
  settingsView.hidden = true;
  element<HTMLButtonElement>('settings-button').classList.remove('active');
}

function showSettings(): void {
  chatView.hidden = true;
  chatView.classList.remove('active');
  settingsView.hidden = false;
  element<HTMLButtonElement>('settings-button').classList.add('active');
  closeSidebar();
  void updateSettings();
}

function updateModeNavigation(): void {
  attachButton.setAttribute('aria-label', 'Attach document');
  const model = selectedModel();
  activeModelName.textContent = model.name;
  const supportsThinking = model.supportsThinking === true;
  thinkingToggle.classList.toggle('hidden', !supportsThinking);
  thinkingToggle.setAttribute('aria-pressed', 'true');
  thinkingToggle.setAttribute('aria-label', 'Thinking enabled');
  updateSendState();
}

async function renderEmptyState(): Promise<void> {
  chatMessages.classList.toggle('hidden', !currentConversation?.messages.length);
  if (currentConversation?.messages.length || attachments.size) {
    emptyState.classList.add('hidden');
    composerDock.classList.remove('hidden');
    syncComposerModelPrompt();
    return;
  }
  emptyState.classList.remove('hidden');
  composerDock.classList.remove('hidden');
  emptySecondary.classList.add('hidden');
  emptyTitle.textContent = 'Devil-X';
  emptyDescription.textContent = 'Uncensored, private AI running directly on your device.';
  emptyPrimary.textContent = 'Start typing';
  emptyPrimary.dataset.action = 'focus';
  syncComposerModelPrompt();
}

async function ensureConversation(): Promise<ConversationRecordV1> {
  if (currentConversation) return currentConversation;
  currentConversation = createConversation(activeMode, selectedModel().id);
  return currentConversation;
}

async function persistCurrent(fallbackName?: string): Promise<void> {
  if (!currentConversation) return;
  currentConversation.selectedModelId = selectedModel().id;
  currentConversation.updatedAt = Date.now();
  if (!currentConversation.title || currentConversation.title.startsWith('New ')) {
    currentConversation.title = deriveConversationTitle(currentConversation, fallbackName);
  }
  await saveConversation(currentConversation);
  await renderRecents();
}

function openRenameModal(conversation: ConversationRecordV1): void {
  renamingConversationId = conversation.id;
  const input = element<HTMLInputElement>('rename-input');
  input.value = conversation.title;
  element('rename-modal-backdrop').classList.remove('hidden');
  input.focus();
  input.select();
}

async function renderRecents(): Promise<void> {
  const conversations = await listConversations(activeMode).catch(() => []);
  const query = (document.getElementById('history-search') as HTMLInputElement | null)?.value.trim().toLowerCase() ?? '';
  const filtered = conversations
    .filter((c) => !query || c.title.toLowerCase().includes(query))
    .sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) || b.updatedAt - a.updatedAt);

  recentList.replaceChildren();
  recentEmpty.classList.toggle('hidden', filtered.length > 0);
  historyCount.textContent = conversations.length ? String(conversations.length) : '';
  for (const conversation of filtered) {
    const row = document.createElement('div');
    row.className = `recent-item ${currentConversation?.id === conversation.id ? 'active' : ''} ${conversation.pinned ? 'pinned' : ''}`;
    const open = document.createElement('button');
    open.className = 'recent-open';
    open.innerHTML = `<span>${conversation.pinned ? '📌' : '◯'}</span><span></span>`;
    open.lastElementChild!.textContent = conversation.title;
    open.addEventListener('click', () => void openConversation(conversation.id));

    const actions = document.createElement('div');
    actions.className = 'recent-item-actions';

    const pin = document.createElement('button');
    pin.className = 'recent-action-btn';
    pin.textContent = conversation.pinned ? '★' : '☆';
    pin.title = conversation.pinned ? 'Unpin chat' : 'Pin chat';
    pin.setAttribute('aria-label', pin.title);
    pin.addEventListener('click', async (event) => {
      event.stopPropagation();
      conversation.pinned = !conversation.pinned;
      await saveConversation(conversation);
      if (currentConversation?.id === conversation.id) currentConversation.pinned = conversation.pinned;
      await renderRecents();
    });

    const rename = document.createElement('button');
    rename.className = 'recent-action-btn';
    rename.textContent = '✎';
    rename.title = 'Rename chat';
    rename.setAttribute('aria-label', `Rename ${conversation.title}`);
    rename.addEventListener('click', (event) => {
      event.stopPropagation();
      openRenameModal(conversation);
    });

    const remove = document.createElement('button');
    remove.className = 'recent-delete';
    remove.textContent = '×';
    remove.setAttribute('aria-label', `Delete ${conversation.title}`);
    remove.addEventListener('click', async () => {
      if (!await confirmAction(`Delete “${conversation.title}” and all of its local attachments?`)) return;
      await deleteConversation(conversation.id);
      if (currentConversation?.id === conversation.id) await startNewConversation();
      else await renderRecents();
      showToast('Conversation deleted.', 'success');
    });
    actions.append(pin, rename, remove);
    row.append(open, actions);
    recentList.append(row);
  }
}

async function openConversation(id: string): Promise<void> {
  const conversation = await getConversation(id);
  if (!conversation) return showToast('This local conversation could not be found.', 'error');
  activeMode = conversation.mode;
  preferences.activeMode = activeMode;
  if (getModel(conversation.selectedModelId)?.mode === activeMode) preferences.selectedModelByMode[activeMode] = conversation.selectedModelId;
  savePreferences(preferences);
  currentConversation = conversation;
  const storedAttachments = await getConversationAttachments(id);
  attachments = new Map(storedAttachments.map((attachment) => [attachment.id, attachment]));
  pendingAttachmentIds = [];
  showChatView();
  updateModeNavigation();
  await renderConversation();
  await renderRecents();
  closeSidebar();
}

async function startNewConversation(mode = activeMode): Promise<void> {
  if (!settingsView.hidden && !currentConversation?.messages.length && (promptInput.value.trim() || pendingAttachmentIds.length)) {
    showChatView();
    return;
  }
  activeMode = mode;
  currentConversation = null;
  attachments.clear();
  pendingAttachmentIds = [];
  revokeObjectUrls();
  chatMessages.replaceChildren();
  promptInput.value = '';
  resizePrompt();
  updateModeNavigation();
  await renderRecents();
  await renderEmptyState();
  showChatView();
}

async function renderConversation(): Promise<void> {
  revokeObjectUrls();
  chatMessages.replaceChildren();
  if (!currentConversation) return renderEmptyState();
  chatMessages.classList.remove('hidden');
  for (const message of currentConversation.messages) await appendMessageElement(message);
  emptyState.classList.add('hidden');
  composerDock.classList.remove('hidden');
  renderAttachmentTray();
  chatMessages.scrollTop = chatMessages.scrollHeight;
  syncComposerModelPrompt();
}

async function appendMessageElement(message: PersistedMessageV1): Promise<HTMLElement> {
  const row = document.createElement('article');
  row.className = `message-row ${message.role}`;
  const bubble = document.createElement('div');
  bubble.className = 'message-bubble';
  for (const attachmentId of message.attachmentIds) {
    const attachment = attachments.get(attachmentId);
    if (!attachment) continue;
    const file = document.createElement('div');
    file.className = 'message-file';
    file.textContent = `▤ ${attachment.name}`;
    bubble.append(file);
  }
  const content = document.createElement('div');
  content.className = 'message-content';
  content.innerHTML = message.role === 'assistant' ? renderMarkdown(message.text) : '';
  if (message.role === 'user') content.textContent = message.text;
  if (message.role === 'assistant') enhanceCodeBlocks(content);
  if (message.role === 'assistant' && message.metadata?.reasoning) {
    bubble.append(createThinkingBlock(message.metadata.reasoning, false, false));
  }
  bubble.append(content);
  const actions = document.createElement('div');
  actions.className = 'message-actions';
  if (message.role === 'user') {
    const editBtn = document.createElement('button');
    editBtn.textContent = '✎ Edit';
    editBtn.addEventListener('click', async () => {
      if (generating || !currentConversation) return;
      const idx = currentConversation.messages.findIndex((m) => m.id === message.id);
      if (idx === -1) return;
      promptInput.value = message.text;
      currentConversation.messages = currentConversation.messages.slice(0, idx);
      await persistCurrent();
      await renderConversation();
      resizePrompt();
      promptInput.focus();
    });
    actions.append(editBtn);
  } else {
    const copy = document.createElement('button');
    copy.textContent = 'Copy';
    copy.addEventListener('click', async () => {
      await navigator.clipboard.writeText(message.text);
      showToast('Copied.', 'success');
    });
    const regen = document.createElement('button');
    regen.textContent = '↻ Regenerate';
    regen.addEventListener('click', () => void regenerateFromMessage(message.id));
    const meta = document.createElement('span');
    const sec = (message.metadata?.elapsedMs ?? 0) / 1000;
    const tokPerSec = message.metadata?.tokenCount && sec > 0 ? ` · ${(message.metadata.tokenCount / sec).toFixed(1)} tok/s` : '';
    meta.textContent = message.metadata?.stopped ? 'Stopped' : message.metadata?.tokenCount
      ? `${message.metadata.tokenCount} tokens · ${sec.toFixed(1)}s${tokPerSec}`
      : selectedModel().name;
    actions.append(copy, regen, meta);
  }
  bubble.append(actions);
  row.append(bubble);
  chatMessages.append(row);
  return row;
}

function enhanceCodeBlocks(container: HTMLElement): void {
  container.querySelectorAll('pre').forEach((pre) => {
    const codeEl = pre.querySelector('code');
    if (!codeEl) return;
    const rawCode = codeEl.textContent ?? '';
    const langMatch = codeEl.className.match(/language-([\w-]+)/);
    const lang = (langMatch?.[1] ?? 'code').toLowerCase();
    const toolbar = document.createElement('div');
    toolbar.className = 'code-toolbar';
    const langLabel = document.createElement('span');
    langLabel.textContent = lang.toUpperCase();
    const btnGroup = document.createElement('div');
    btnGroup.className = 'code-toolbar-actions';

    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.textContent = 'Copy Code';
    copyBtn.addEventListener('click', async () => {
      await navigator.clipboard.writeText(rawCode);
      copyBtn.textContent = 'Copied!';
      setTimeout(() => { copyBtn.textContent = 'Copy Code'; }, 1500);
    });
    btnGroup.append(copyBtn);

    if (['html', 'htm', 'svg', 'xml'].includes(lang) || /<\s*(?:html|body|div|button|style|script|svg)\b/i.test(rawCode)) {
      const runBtn = document.createElement('button');
      runBtn.type = 'button';
      runBtn.className = 'run-code-btn';
      runBtn.textContent = '▶ Run';
      runBtn.addEventListener('click', () => openCodePreview(rawCode));
      btnGroup.append(runBtn);
    }

    toolbar.append(langLabel, btnGroup);
    pre.prepend(toolbar);
  });
}

function openCodePreview(htmlCode: string): void {
  const iframe = element<HTMLIFrameElement>('preview-iframe');
  iframe.srcdoc = htmlCode;
  element('preview-modal-backdrop').classList.remove('hidden');
}

function renderAttachmentTray(): void {
  attachmentTray.replaceChildren();
  for (const id of pendingAttachmentIds) {
    const attachment = attachments.get(id);
    if (!attachment) continue;
    const chip = document.createElement('div');
    chip.className = 'attachment-chip';
    const badge = document.createElement('div');
    badge.className = 'attachment-badge';
    badge.textContent = (extensionOf(attachment.name) || 'DOC').toUpperCase().slice(0, 4);
    const info = document.createElement('div');
    info.className = 'attachment-info';
    const label = document.createElement('span');
    label.className = 'attachment-name';
    label.textContent = attachment.name;
    const meta = document.createElement('span');
    meta.className = 'attachment-meta';
    meta.textContent = `${(extensionOf(attachment.name) || 'file').toUpperCase()} · ${formatBytes(attachment.size)}`;
    info.append(label, meta);
    const remove = document.createElement('button');
    remove.textContent = '×';
    remove.setAttribute('aria-label', `Remove ${attachment.name}`);
    remove.addEventListener('click', () => {
      pendingAttachmentIds = pendingAttachmentIds.filter((candidate) => candidate !== id);
      attachments.delete(id);
      renderAttachmentTray();
      updateSendState();
    });
    chip.append(badge, info, remove);
    attachmentTray.append(chip);
  }
}

async function renderModels(): Promise<void> {
  modelList.replaceChildren();
  const mode = activeMode;
  const models = modelsForMode(mode);
  const states = await Promise.all(models.map(async (model) => {
    const cached = await modelIsCached(model);
    const partial = cached ? null : await getPartialModelState(model.id, model.revision);
    return { model, cached, partial };
  }));
  for (const { model, cached, partial } of states) {
    const isActiveDownload = activeDownloadModelId === model.id && (downloading || Boolean(inlineModelPromises[model.mode]));
    const hasPartial = Boolean(partial && partial.bytes > 0 && !partial.complete);
    const card = document.createElement('article');
    card.className = `model-entry ${selectedModel().id === model.id ? 'selected' : ''}`;
    const copy = document.createElement('div');
    copy.innerHTML = `<h3></h3><p></p><div class="model-meta"></div>`;
    copy.querySelector('h3')!.textContent = model.name;
    copy.querySelector('p')!.textContent = model.description;
    const meta = copy.querySelector('.model-meta')!;
    const isLoaded = sessionReadyModels.has(model.id) && loadedModelByMode[mode] === model.id;
    const statusBadge = isLoaded
      ? 'Loaded'
      : cached
        ? 'Downloaded'
        : isActiveDownload
          ? `Downloading · ${lastDownloadProgress?.percent ?? 0}%`
          : hasPartial
            ? `${formatBytes(partial!.bytes)} / ${formatBytes(model.downloadBytes)} paused`
            : 'Not downloaded';
    for (const [index, value] of [formatBytes(model.downloadBytes), model.license, 'WebGPU', statusBadge].entries()) {
      const badge = document.createElement('span');
      badge.textContent = value;
      if (index === 3 && isActiveDownload) badge.dataset.liveDownloadBadge = model.id;
      meta.append(badge);
    }
    const actions = document.createElement('div');
    actions.className = 'model-entry-actions';
    const choose = document.createElement('button');
    if (isActiveDownload) {
      choose.textContent = 'View progress';
      choose.addEventListener('click', () => showDownloadView(model, false));
    } else {
      choose.textContent = cached ? (isLoaded ? 'Use model' : 'Load model') : (hasPartial ? 'Resume' : 'Download');
      choose.addEventListener('click', () => void selectAndLoadModel(model));
    }
    actions.append(choose);
    if (isActiveDownload) {
      const pause = document.createElement('button');
      pause.className = 'remove-model';
      pause.textContent = 'Pause';
      pause.addEventListener('click', () => cancelActiveDownload());
      actions.append(pause);
    } else if (cached || hasPartial) {
      const remove = document.createElement('button');
      remove.className = 'remove-model';
      remove.textContent = 'Delete';
      remove.addEventListener('click', async () => {
        const promptText = cached
          ? `Delete the downloaded files for ${model.name}?`
          : `Delete the paused partial download (${formatBytes(partial!.bytes)}) for ${model.name}?`;
        if (!await confirmAction(promptText)) return;
        await removeModelFromCache(model);
        markModelCompleted(model, false);
        sessionReadyModels.delete(model.id);
        if (loadedModelByMode[mode] === model.id) loadedModelByMode[mode] = undefined;
        showToast(`${model.name} deleted.`, 'success');
        await renderModels();
        await renderEmptyState();
      });
      actions.append(remove);
    }
    card.append(copy, actions);
    modelList.append(card);
  }
}

async function openModelPicker(): Promise<void> {
  modelModalTitle.textContent = 'Select Devil-X Edition';
  modelModalIntro.textContent = 'Choose the Devil-X edition that best fits your device memory.';
  downloadPanel.classList.add('hidden');
  modelList.classList.remove('hidden');
  await renderModels();
  modelModalBackdrop.classList.remove('hidden');
  modelModal.querySelector<HTMLElement>('button')?.focus();
}

function isCancellationError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const code = 'code' in error ? String((error as { code?: unknown }).code) : '';
  const name = error instanceof Error ? error.name : '';
  const msg = error instanceof Error ? error.message : String(error);
  return code === 'CANCELLED' || name === 'AbortError' || /signal is aborted|model setup was cancelled/i.test(msg);
}

function updateLiveModelBadge(modelId: string, progress: EngineProgress): void {
  const badge = modelList.querySelector<HTMLElement>(`[data-live-download-badge="${modelId}"]`);
  if (badge) {
    badge.textContent = progress.status === 'warming' ? 'Preparing…' : `Downloading · ${progress.percent}%`;
  }
}

function showDownloadView(model: ModelDescriptor, cached: boolean): void {
  downloadButtonMode = 'cancel';
  cancelDownload.textContent = 'Cancel';
  cancelDownload.classList.remove('primary-action');
  cancelDownload.classList.add('secondary-action');
  modelList.classList.add('hidden');
  downloadPanel.classList.remove('hidden');
  modelModalTitle.textContent = 'Prepare Devil-X';
  modelModalBackdrop.classList.remove('hidden');
  downloadTitle.textContent = cached ? 'Prepare selected model' : 'Download selected model';
  downloadModelName.textContent = model.name;
  downloadModelMeta.textContent = `${formatBytes(model.downloadBytes)} · ${model.license}`;
  if (lastDownloadProgress) {
    updateDownloadProgress(lastDownloadProgress);
  } else {
    downloadProgress.style.width = '0%';
    downloadProgressText.textContent = cached ? 'Reading from browser cache…' : `0 B of ${formatBytes(model.downloadBytes)} · 0%`;
    downloadStage.textContent = cached ? 'Preparing…' : 'Starting download…';
  }
}

function cancelActiveDownload(): void {
  const activeId = activeDownloadModelId;
  const activeModel = activeId ? getModel(activeId) ?? selectedModel(loadingModelMode ?? activeMode) : null;
  inlinePreparationVersion += 1;
  if (loadingModelMode) delete inlineModelPromises[loadingModelMode];
  delete inlineModelPromises[activeMode];
  textEngine.cancel();
  downloading = false;
  activeDownloadModelId = null;
  loadingModelMode = null;
  requestedAttachmentKind = null;
  downloadButtonMode = 'cancel';
  if (activeModel && !sessionReadyModels.has(activeModel.id) && !isModelCompleted(activeModel)) {
    markModelCompleted(activeModel, false);
  }
  composerPreparationCancel.classList.add('hidden');
  if (activeModel && !sessionReadyModels.has(activeModel.id)) {
    showManualModelPrompt(activeModel.mode, false);
  }
  modelModalBackdrop.classList.add('hidden');
  void (async () => {
    const partial = activeModel ? await getPartialModelState(activeModel.id, activeModel.revision) : null;
    if (partial && partial.bytes > 0 && !partial.complete) {
      showToast(`Download paused (${formatBytes(partial.bytes)} saved). Resume anytime or remove in Model Picker.`);
    } else {
      showToast('Model setup cancelled.');
    }
    if (!modelModalBackdrop.classList.contains('hidden')) await renderModels();
  })();
}

function closeModelPicker(): void {
  if (downloading || (activeDownloadModelId && inlineModelPromises[activeMode])) {
    const activeModel = (activeDownloadModelId ? getModel(activeDownloadModelId) : null) ?? selectedModel(loadingModelMode ?? activeMode);
    modelModalBackdrop.classList.add('hidden');
    if (lastDownloadProgress) {
      updateInlineProgress(activeModel, lastDownloadProgress);
    } else {
      updateInlineProgress(activeModel, { status: 'downloading', loaded: 0, total: activeModel.downloadBytes, percent: 0, file: 'Starting…' });
    }
    return;
  }
  if (downloadButtonMode === 'continue') {
    requestedAttachmentKind = null;
    downloadButtonMode = 'cancel';
  }
  modelModalBackdrop.classList.add('hidden');
}

function updateDownloadProgress(progress: EngineProgress): void {
  lastDownloadProgress = progress;
  downloadStage.textContent = progress.status === 'warming' ? 'Preparing the local runtime…' : `Downloading ${progress.file ?? 'model files'}…`;
  downloadProgress.style.width = `${progress.percent}%`;
  downloadProgressText.textContent = `${formatBytes(progress.loaded)} of ${formatBytes(progress.total)} · ${progress.percent}%`;
  if (activeDownloadModelId) {
    updateLiveModelBadge(activeDownloadModelId, progress);
    const activeModel = getModel(activeDownloadModelId);
    if (activeModel && modelModalBackdrop.classList.contains('hidden')) {
      updateInlineProgress(activeModel, progress);
    }
  }
}

function completedDownloadProgress(): EngineProgress | null {
  return lastDownloadProgress;
}

function updateInlineProgress(model: ModelDescriptor, progress: EngineProgress): void {
  lastDownloadProgress = progress;
  composerPreparation.classList.remove('hidden');
  composerPreparationRetry.classList.add('hidden');
  composerPreparationCancel.classList.remove('hidden');
  composerPreparationLabel.textContent = progress.status === 'warming'
    ? `Preparing ${model.name}…`
    : `Loading ${model.name} · ${formatBytes(progress.loaded)} of ${formatBytes(progress.total)}`;
  composerPreparationPercent.textContent = `${progress.percent}%`;
  composerPreparationFill.style.width = `${progress.percent}%`;
  updateLiveModelBadge(model.id, progress);
  if (!downloadPanel.classList.contains('hidden') && activeDownloadModelId === model.id) {
    downloadStage.textContent = progress.status === 'warming' ? 'Preparing the local runtime…' : `Downloading ${progress.file ?? 'model files'}…`;
    downloadProgress.style.width = `${progress.percent}%`;
    downloadProgressText.textContent = `${formatBytes(progress.loaded)} of ${formatBytes(progress.total)} · ${progress.percent}%`;
  }
  updateSendState();
}

async function prepareModelInline(mode: AppMode): Promise<boolean> {
  const model = selectedModel(mode);
  if (loadedModelByMode[mode] === model.id) {
    sessionReadyModels.add(model.id);
    updateSendState();
    return true;
  }
  const existing = inlineModelPromises[mode];
  if (existing) return existing;
  const version = ++inlinePreparationVersion;
  const task = (async () => {
    try {
      const cached = await modelIsCached(model);
      const snapshot = await readStorageSnapshot();
      if (!cached && !navigator.onLine) throw new Error('Connect to the internet to download this model.');
      if (!cached && !hasStorageCapacity(snapshot, model)) {
        throw new Error(`${model.name} needs about ${formatBytes(model.downloadBytes * 1.25)} free.`);
      }
      if (!cached) {
        await requestPersistentStorage();
      }
      activeDownloadModelId = model.id;
      updateInlineProgress(model, { status: 'downloading', loaded: 0, total: model.downloadBytes, percent: 0, file: 'Starting…' });
      const onProgress = (progress: EngineProgress) => {
        if (version === inlinePreparationVersion) updateInlineProgress(model, progress);
      };
      const backend = capabilities.webgpu ? 'webgpu' : 'wasm';
      if (loadedModelByMode.text && loadedModelByMode.text !== model.id) {
        sessionReadyModels.delete(loadedModelByMode.text);
        await textEngine.dispose();
        textEngine = createTextEngine();
      }
      await textEngine.initialize(model, backend, onProgress);
      markModelCompleted(model, true);
      activeDownloadModelId = null;
      loadedModelByMode[mode] = model.id;
      sessionReadyModels.add(model.id);
      failedInlineMode = null;
      promptedModelMode = null;
      if (version === inlinePreparationVersion) {
        composerPreparationLabel.textContent = `${model.name} is ready`;
        composerPreparationPercent.textContent = '100%';
        composerPreparationFill.style.width = '100%';
        composerPreparationCancel.classList.add('hidden');
      }
      return true;
    } catch (error) {
      if (activeDownloadModelId === model.id) activeDownloadModelId = null;
      if (isCancellationError(error)) {
        return false;
      }
      failedInlineMode = mode;
      const message = error instanceof Error ? error.message : String(error);
      composerPreparation.classList.remove('hidden');
      showManualModelPrompt(mode, true);
      showToast(`Model setup failed: ${message}`, 'error', 8000);
      return false;
    } finally {
      delete inlineModelPromises[mode];
      updateSendState();
      if (!failedInlineMode) setTimeout(() => {
        if (!Object.keys(inlineModelPromises).length && !processingAttachmentIds.size) composerPreparation.classList.add('hidden');
      }, 900);
    }
  })();
  inlineModelPromises[mode] = task;
  updateSendState();
  return task;
}

async function selectAndLoadModel(model: ModelDescriptor): Promise<void> {
  if (downloading) {
    if (activeDownloadModelId === model.id) {
      showDownloadView(model, false);
    }
    return;
  }
  if (inlineModelPromises[model.mode] && activeDownloadModelId === model.id) {
    showDownloadView(model, false);
    return;
  }
  const snapshot = await readStorageSnapshot();
  const cached = await modelIsCached(model);
  if (!cached && !navigator.onLine) return showToast('Connect to the internet to download this model.', 'error');
  if (!cached && !hasStorageCapacity(snapshot, model)) {
    return showToast(`Not enough storage. ${model.name} needs about ${formatBytes(model.downloadBytes * 1.25)} free.`, 'error', 7000);
  }
  downloading = true;
  activeDownloadModelId = model.id;
  loadingModelMode = model.mode;
  lastDownloadProgress = null;
  preferences.selectedModelByMode[model.mode] = model.id;
  savePreferences(preferences);
  updateModeNavigation();
  showDownloadView(model, cached);
  try {
    if (!cached) {
      await requestPersistentStorage();
    }
    const backend = capabilities.webgpu ? 'webgpu' : 'wasm';
    if (loadedModelByMode.text && loadedModelByMode.text !== model.id) {
      sessionReadyModels.delete(loadedModelByMode.text);
      await textEngine.dispose();
      textEngine = createTextEngine();
    }
    await textEngine.initialize(model, backend, updateDownloadProgress);
    markModelCompleted(model, true);
    activeDownloadModelId = null;
    loadedModelByMode[model.mode] = model.id;
    sessionReadyModels.add(model.id);
    if (failedInlineMode === model.mode) failedInlineMode = null;
    if (promptedModelMode === model.mode) promptedModelMode = null;
    const completedProgress = completedDownloadProgress();
    const finalLoaded = completedProgress?.loaded || model.downloadBytes;
    const finalTotal = completedProgress?.total || finalLoaded;
    downloadProgress.style.width = '100%';
    downloadProgressText.textContent = `${formatBytes(finalTotal)} of ${formatBytes(finalTotal)} · 100%`;
    downloadStage.textContent = 'Ready on this device.';
    showToast(`${model.name} is ready.`, 'success');
    downloading = false;
    loadingModelMode = null;
    await renderEmptyState();
    syncComposerModelPrompt();
    if (requestedAttachmentKind) {
      downloadButtonMode = 'continue';
      downloadTitle.textContent = 'Devil-X ready';
      downloadStage.textContent = 'Continue when you are ready.';
      cancelDownload.textContent = 'Choose document';
      cancelDownload.classList.remove('secondary-action');
      cancelDownload.classList.add('primary-action');
    } else {
      modelModalBackdrop.classList.add('hidden');
    }
  } catch (error) {
    downloading = false;
    activeDownloadModelId = null;
    loadingModelMode = null;
    if (!cached) {
      markModelCompleted(model, false);
    }
    if (isCancellationError(error)) {
      return;
    }
    const message = error instanceof Error ? error.message : String(error);
    downloadStage.textContent = 'Download could not finish.';
    showToast(`Model setup failed: ${message}`, 'error', 8000);
    modelList.classList.remove('hidden');
    downloadPanel.classList.add('hidden');
    await renderModels();
  }
}

async function ensureModel(mode: AppMode): Promise<boolean> {
  const ready = sessionReadyModels.has(selectedModel(mode).id);
  if (!ready) showManualModelPrompt(mode);
  return ready;
}

async function beginAttachment(kind: 'document'): Promise<void> {
  openFilePicker(kind);
}

function openFilePicker(kind: 'document'): void {
  fileInput.accept = ACCEPT_BY_KIND[kind];
  fileInput.dataset.kind = kind;
  fileInput.value = '';
  fileInput.click();
}

async function handleFile(file: File, kind: 'document'): Promise<void> {
  const error = validateAttachment(file, attachments.size);
  if (error) return showToast(error, 'error');
  const conversation = await ensureConversation();
  const attachment: AttachmentRecordV1 = {
    id: crypto.randomUUID(), version: 1, conversationId: conversation.id, kind,
    name: file.name, mimeType: file.type || `application/${extensionOf(file.name)}`, size: file.size,
    blob: file, createdAt: Date.now()
  };
  await saveAttachment(attachment);
  attachments.set(attachment.id, attachment);
  pendingAttachmentIds.push(attachment.id);
  processingAttachmentIds.add(attachment.id);
  await persistCurrent(file.name);
  emptyState.classList.add('hidden');
  composerDock.classList.remove('hidden');
  renderAttachmentTray();
  syncComposerModelPrompt();
  if (activeMode !== 'text' || sessionReadyModels.has(selectedModel('text').id)) promptInput.focus();
  void finishAttachmentPreparation(attachment, file);
}

async function finishAttachmentPreparation(attachment: AttachmentRecordV1, file: File): Promise<void> {
  try {
    if (attachment.kind === 'document') {
      showToast(`Reading ${file.name} locally…`);
      const extracted = await extractDocument(file);
      attachment.extractedText = extracted.text;
      attachment.chunks = extracted.chunks;
      attachment.pageCount = extracted.pageCount;
      await saveAttachment(attachment);
    }
  } catch (extractError) {
    showToast(extractError instanceof Error ? extractError.message : String(extractError), 'error', 7000);
  } finally {
    processingAttachmentIds.delete(attachment.id);
    updateSendState();
  }
}

function documentContext(query: string, contextTokens: number): string {
  const documents = [...attachments.values()].filter((attachment) => attachment.kind === 'document' && attachment.chunks?.length);
  if (!documents.length) return '';
  const budget = Math.floor(contextTokens * 4 * 0.5);
  const each = Math.max(1_200, Math.floor(budget / documents.length));
  return documents.map((document) => {
    const selected = selectRelevantChunks(document.chunks ?? [], query, each);
    return `Document: ${document.name}\n${selected.map((chunk) => chunk.text).join('\n\n')}`;
  }).join('\n\n---\n\n');
}

function isRecoverableGpuError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /MapAsync|Invalid Buffer|OrtRun|BufferManager|device lost|GPUBuffer/i.test(message);
}

async function generateTextWithRecovery(
  messages: ChatMessage[],
  model: ModelDescriptor,
  enableThinking: boolean,
  onToken: (text: string, tokenCount: number, elapsedMs: number, reasoning: string, thinkingComplete: boolean) => void,
  onRecover: () => void
): Promise<GenerationResult> {
  const maxNewTokens = preferences.maxNewTokens || 2_048;
  const temperature = preferences.temperature ?? 0.7;
  const topP = preferences.topP ?? 0.9;
  try {
    return await textEngine.generate(messages, maxNewTokens, temperature, topP, enableThinking, onToken);
  } catch (error) {
    if (!isRecoverableGpuError(error)) throw error;
    onRecover();
    await textEngine.dispose().catch(() => undefined);
    textEngine = createTextEngine();
    loadedModelByMode.text = undefined;
    sessionReadyModels.delete(model.id);
    if (!await prepareModelInline('text')) throw new Error('The local GPU session could not be restored. Close other GPU-heavy tabs and retry.', { cause: error });
    return textEngine.generate(messages, maxNewTokens, temperature, topP, enableThinking, onToken);
  }
}

function runtimeMessages(extraSystem = ''): ChatMessage[] {
  const persisted = currentConversation?.messages.map(({ role, text }) => ({ role, content: text } as ChatMessage)) ?? [];
  const presetNote = PRESET_INSTRUCTIONS[activePreset] ?? '';
  const systemParts = [SYSTEM_PROMPT, presetNote, extraSystem].filter(Boolean);
  return [{ role: 'system', content: systemParts.join('\n\n') }, ...persisted];
}

async function regenerateFromMessage(assistantMessageId: string): Promise<void> {
  if (generating || downloading || !currentConversation) return;
  const idx = currentConversation.messages.findIndex((m) => m.id === assistantMessageId);
  if (idx <= 0) return;
  const lastUser = [...currentConversation.messages.slice(0, idx)].reverse().find((m) => m.role === 'user');
  if (!lastUser) return;
  currentConversation.messages = currentConversation.messages.slice(0, idx);
  await persistCurrent();
  await renderConversation();
  await runGeneration(lastUser.text);
}

function exportCurrentChat(): void {
  if (!currentConversation || !currentConversation.messages.length) {
    return showToast('Start a conversation before exporting.', 'error');
  }
  const lines = [
    `# ${currentConversation.title}`,
    `_Exported from Devil-X · ${new Date().toLocaleString()}_`,
    ''
  ];
  for (const msg of currentConversation.messages) {
    lines.push(`## ${msg.role === 'user' ? 'User' : 'Devil-X'}`);
    lines.push(msg.text, '');
  }
  const blob = new Blob([lines.join('\n')], { type: 'text/markdown;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${currentConversation.title.replace(/[^\w\s-]/g, '').trim() || 'devil-x-chat'}.md`;
  a.click();
  URL.revokeObjectURL(url);
  showToast('Chat exported as Markdown.', 'success');
}

async function sendCurrentMessage(): Promise<void> {
  if (generating || downloading || sendButton.disabled) return;
  const prompt = promptInput.value.trim();
  return sendTextMessage(prompt);
}

async function saveUserMessage(text: string, attachmentIds = pendingAttachmentIds): Promise<PersistedMessageV1> {
  const conversation = await ensureConversation();
  const message = createMessage('user', text, selectedModel().id, [...attachmentIds]);
  conversation.messages.push(message);
  pendingAttachmentIds = [];
  promptInput.value = '';
  resizePrompt();
  await persistCurrent(attachmentIds[0] ? attachments.get(attachmentIds[0])?.name : undefined);
  await renderConversation();
  return message;
}

async function saveAssistantMessage(
  text: string,
  attachmentIds: string[] = [],
  metadata?: PersistedMessageV1['metadata'],
  modelId = selectedModel().id
): Promise<void> {
  if (!currentConversation) return;
  const message = createMessage('assistant', text, modelId, attachmentIds);
  message.metadata = metadata;
  currentConversation.messages.push(message);
  await persistCurrent();
  await renderConversation();
}

function createThinkingBlock(reasoning: string, open: boolean, active: boolean): HTMLDetailsElement {
  const details = document.createElement('details');
  details.className = 'thinking-block';
  details.open = open;
  const summary = document.createElement('summary');
  summary.textContent = active ? 'Thinking…' : 'Thinking process';
  const body = document.createElement('div');
  body.className = 'thinking-content';
  body.textContent = reasoning;
  details.append(summary, body);
  return details;
}

function createStreamingAssistant(label: string, showThinking = false): {
  row: HTMLElement;
  content: HTMLElement;
  meta: HTMLElement;
  thinking?: HTMLDetailsElement;
  thinkingContent?: HTMLElement;
} {
  const row = document.createElement('article'); row.className = 'message-row assistant';
  const bubble = document.createElement('div'); bubble.className = 'message-bubble';
  const thinking = showThinking ? createThinkingBlock('Starting local reasoning…', true, true) : undefined;
  const content = document.createElement('div'); content.className = 'message-content'; content.textContent = label;
  const actions = document.createElement('div'); actions.className = 'message-actions';
  const meta = document.createElement('span'); actions.append(meta);
  if (thinking) bubble.append(thinking);
  bubble.append(content, actions); row.append(bubble); chatMessages.append(row);
  chatMessages.scrollTop = chatMessages.scrollHeight;
  return { row, content, meta, thinking, thinkingContent: thinking?.querySelector('.thinking-content') ?? undefined };
}

async function sendTextMessage(prompt: string): Promise<void> {
  if (!prompt && !pendingAttachmentIds.length) return;
  const finalPrompt = prompt || 'Summarize the attached content.';
  const model = selectedModel('text');
  if (!sessionReadyModels.has(model.id)) {
    const ready = await prepareModelInline('text');
    if (!ready) return;
  }
  await saveUserMessage(finalPrompt);
  await runGeneration(finalPrompt);
}

async function runGeneration(finalPrompt: string): Promise<void> {
  const model = selectedModel('text');
  if (!sessionReadyModels.has(model.id)) {
    const ready = await prepareModelInline('text');
    if (!ready) return;
  }
  const useThinking = model.supportsThinking === true;
  const safeContextTokens = Math.min(preferences.contextTokens || 4_096, 16_384);
  const context = documentContext(finalPrompt, safeContextTokens);
  const trimmed = trimConversation(runtimeMessages(context ? `Use these local document excerpts when relevant:\n\n${context}` : ''), safeContextTokens);
  if (trimmed.trimmed) showToast('Older turns were left out to fit the model context.');
  const streaming = createStreamingAssistant('Devil-X is thinking…', useThinking);
  setBusy(true);
  try {
    let lastPaint = 0;
    const result = await generateTextWithRecovery(
      trimmed.messages,
      model,
      useThinking,
      (text, tokens, elapsed, reasoning, thinkingComplete) => {
        const now = performance.now();
        if (now - lastPaint < 100) return;
        lastPaint = now;
        if (streaming.thinking && streaming.thinkingContent) {
          streaming.thinkingContent.textContent = reasoning || 'Starting local reasoning…';
          streaming.thinking.open = !thinkingComplete;
          streaming.thinking.querySelector('summary')!.textContent = thinkingComplete ? 'Thinking process' : 'Thinking…';
        }
        streaming.content.textContent = text || (thinkingComplete ? 'Writing the final answer…' : 'Devil-X is thinking…');
        streaming.meta.textContent = `${tokens} tokens · ${(elapsed / 1000).toFixed(1)}s`;
      },
      () => {
        lastPaint = 0;
        streaming.content.textContent = 'Recovering Devil-X session and continuing…';
        streaming.meta.textContent = '';
      }
    );
    if (streaming.thinking) streaming.thinking.open = false;
    streaming.row.remove();
    if (!result.cancelled && result.text.trim()) await saveAssistantMessage(result.text.trim(), [], {
      tokenCount: result.tokenCount,
      elapsedMs: result.elapsedMs,
      reasoning: result.reasoning.trim() || undefined
    });
  } catch (generationError) {
    streaming.row.remove();
    console.error('Local text generation failed', generationError);
    const message = isRecoverableGpuError(generationError)
      ? 'The local GPU could not finish this response. Close GPU-heavy tabs or choose Devil-X Core, then retry.'
      : generationError instanceof Error ? generationError.message : String(generationError);
    showToast(`Generation failed: ${message}`, 'error', 8000);
  } finally {
    setBusy(false);
    if (preferences.autoUnload) {
      await textEngine.dispose().catch(() => undefined);
      textEngine = createTextEngine();
      loadedModelByMode.text = undefined;
      sessionReadyModels.delete(model.id);
      syncComposerModelPrompt();
    }
  }
}

async function updateSettings(): Promise<void> {
  const autoUnloadToggle = element<HTMLInputElement>('auto-unload-toggle');
  autoUnloadToggle.checked = preferences.autoUnload;
  element<HTMLSelectElement>('context-limit-select').value = String(preferences.contextTokens);
  element<HTMLSelectElement>('max-tokens-select').value = String(preferences.maxNewTokens);
  element<HTMLInputElement>('temperature-range').value = String(preferences.temperature);
  element('temperature-value').textContent = preferences.temperature.toFixed(1);
  element<HTMLInputElement>('top-p-range').value = String(preferences.topP);
  element('top-p-value').textContent = preferences.topP.toFixed(2);
  const [storage, usage, cachedStates] = await Promise.all([
    readStorageSnapshot(), historyUsage().catch(() => ({ conversations: 0, attachments: 0, attachmentBytes: 0 })),
    Promise.all(MODEL_CATALOG.map(async (model) => ({ model, cached: await modelIsCached(model) })))
  ]);
  element('storage-used').textContent = formatBytes(storage.usage);
  element('storage-available').textContent = formatBytes(storage.available);
  element('storage-persisted').textContent = storage.persisted ? 'Yes' : 'No';
  element('history-usage').textContent = `${usage.conversations} chats · ${formatBytes(usage.attachmentBytes)}`;
  const list = element<HTMLDivElement>('downloaded-model-list'); list.replaceChildren();
  for (const { model } of cachedStates.filter((state) => state.cached)) {
    const row = document.createElement('div'); row.className = 'downloaded-entry';
    const copy = document.createElement('div'); copy.innerHTML = `<strong></strong><span></span>`; copy.querySelector('strong')!.textContent = model.name; copy.querySelector('span')!.textContent = `${model.mode} · ${formatBytes(model.downloadBytes)}`;
    const remove = document.createElement('button'); remove.textContent = 'Delete'; remove.addEventListener('click', async () => { await removeModelFromCache(model); markModelCompleted(model, false); sessionReadyModels.delete(model.id); if (loadedModelByMode[model.mode] === model.id) loadedModelByMode[model.mode] = undefined; showToast(`${model.name} deleted.`, 'success'); syncComposerModelPrompt(); await updateSettings(); });
    row.append(copy, remove); list.append(row);
  }
  if (!list.children.length) list.textContent = 'No downloaded models detected.';
}

function confirmAction(copy: string): Promise<boolean> {
  confirmCopy.textContent = copy;
  confirmBackdrop.classList.remove('hidden');
  return new Promise((resolve) => { confirmation = resolve; });
}

function resolveConfirmation(value: boolean): void {
  confirmBackdrop.classList.add('hidden');
  confirmation?.(value);
  confirmation = null;
}

function showOnboarding(): void {
  onboardingStep = 1;
  updateOnboarding();
  onboardingBackdrop.classList.remove('hidden');
  element('app-shell').setAttribute('inert', '');
  onboardingDialog.focus();
}

function hideOnboarding(): void {
  onboardingBackdrop.classList.add('hidden');
  element('app-shell').removeAttribute('inert');
}

function updateOnboarding(): void {
  document.querySelectorAll<HTMLElement>('[data-onboarding-step]').forEach((slide) => slide.classList.toggle('active', Number(slide.dataset.onboardingStep) === onboardingStep));
  document.querySelectorAll<HTMLElement>('[data-step-dot]').forEach((dot) => dot.classList.toggle('active', Number(dot.dataset.stepDot) === onboardingStep));
}

function bindEvents(): void {
  element('new-chat-button').addEventListener('click', () => void startNewConversation());
  element('export-chat-button').addEventListener('click', exportCurrentChat);
  element<HTMLInputElement>('history-search').addEventListener('input', () => void renderRecents());
  element<HTMLSelectElement>('preset-select').addEventListener('change', (event) => {
    activePreset = (event.target as HTMLSelectElement).value || 'general';
    showToast(`Preset switched to ${(event.target as HTMLSelectElement).selectedOptions[0]?.textContent ?? activePreset}.`);
  });
  element('rename-cancel').addEventListener('click', () => {
    renamingConversationId = null;
    element('rename-modal-backdrop').classList.add('hidden');
  });
  const saveRename = async () => {
    if (!renamingConversationId) return;
    const nextTitle = element<HTMLInputElement>('rename-input').value.trim();
    if (!nextTitle) return showToast('Chat name cannot be empty.', 'error');
    const target = await getConversation(renamingConversationId);
    if (target) {
      target.title = nextTitle;
      await saveConversation(target);
      if (currentConversation?.id === target.id) currentConversation.title = nextTitle;
      await renderRecents();
      showToast('Chat renamed.', 'success');
    }
    renamingConversationId = null;
    element('rename-modal-backdrop').classList.add('hidden');
  };
  element('rename-save').addEventListener('click', () => void saveRename());
  element<HTMLInputElement>('rename-input').addEventListener('keydown', (event) => {
    if (event.key === 'Enter') { event.preventDefault(); void saveRename(); }
    if (event.key === 'Escape') { renamingConversationId = null; element('rename-modal-backdrop').classList.add('hidden'); }
  });
  element('close-preview-modal').addEventListener('click', () => {
    element<HTMLIFrameElement>('preview-iframe').srcdoc = '';
    element('preview-modal-backdrop').classList.add('hidden');
  });
  element('preview-modal-backdrop').addEventListener('click', (event) => {
    if (event.target === element('preview-modal-backdrop')) {
      element<HTMLIFrameElement>('preview-iframe').srcdoc = '';
      element('preview-modal-backdrop').classList.add('hidden');
    }
  });
  document.addEventListener('keydown', (event) => {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
      event.preventDefault();
      void startNewConversation();
    } else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'b') {
      event.preventDefault();
      if (window.innerWidth > 900) {
        const collapsed = element('app-shell').classList.toggle('sidebar-collapsed');
        preferences.compactSidebar = collapsed;
        savePreferences(preferences);
      } else {
        sidebar.classList.toggle('open');
        sidebarScrim.classList.toggle('active');
      }
    }
  });
  element('settings-button').addEventListener('click', showSettings);
  element('back-to-chat-button').addEventListener('click', showChatView);
  element<HTMLInputElement>('auto-unload-toggle').addEventListener('change', (event) => {
    preferences.autoUnload = (event.target as HTMLInputElement).checked;
    savePreferences(preferences);
    showToast(preferences.autoUnload ? 'RAM Saver enabled: model unloads after each reply.' : 'RAM Saver disabled: model stays in memory for faster replies.');
  });
  element<HTMLSelectElement>('context-limit-select').addEventListener('change', (event) => {
    preferences.contextTokens = Number((event.target as HTMLSelectElement).value) || 4096;
    savePreferences(preferences);
    showToast(`Context window set to ${preferences.contextTokens} tokens.`);
  });
  element<HTMLSelectElement>('max-tokens-select').addEventListener('change', (event) => {
    preferences.maxNewTokens = Number((event.target as HTMLSelectElement).value) || 2048;
    savePreferences(preferences);
    showToast(`Max reply length set to ${preferences.maxNewTokens} tokens.`);
  });
  element<HTMLInputElement>('temperature-range').addEventListener('input', (event) => {
    const val = Number((event.target as HTMLInputElement).value);
    preferences.temperature = val;
    element('temperature-value').textContent = val.toFixed(1);
    savePreferences(preferences);
  });
  element<HTMLInputElement>('top-p-range').addEventListener('input', (event) => {
    const val = Number((event.target as HTMLInputElement).value);
    preferences.topP = val;
    element('top-p-value').textContent = val.toFixed(2);
    savePreferences(preferences);
  });
  element('auto-detect-button').addEventListener('click', async () => {
    const deviceMem = (navigator as Navigator & { deviceMemory?: number }).deviceMemory ?? 4;
    const cores = navigator.hardwareConcurrency ?? 4;
    let gpuMaxBufferMB = 0;
    if (capabilities.webgpu && 'gpu' in navigator) {
      try {
        const adapter = await (navigator as Navigator & { gpu: { requestAdapter(): Promise<{ limits?: { maxBufferSize?: number } } | null> } }).gpu.requestAdapter();
        gpuMaxBufferMB = Math.round((adapter?.limits?.maxBufferSize ?? 0) / (1024 * 1024));
      } catch {
        gpuMaxBufferMB = 0;
      }
    }

    if (!capabilities.webgpu || deviceMem <= 4) {
      preferences.selectedModelByMode.text = 'devil-x-core';
      preferences.contextTokens = deviceMem <= 2 ? 1024 : 2048;
      preferences.maxNewTokens = 1024;
    } else if (deviceMem >= 8 && cores >= 8 && gpuMaxBufferMB >= 2048) {
      preferences.selectedModelByMode.text = 'devil-x-pro-q8';
      preferences.contextTokens = 8192;
      preferences.maxNewTokens = 4096;
    } else {
      preferences.selectedModelByMode.text = 'devil-x-core';
      preferences.contextTokens = 4096;
      preferences.maxNewTokens = 2048;
    }

    // Keep RAM Saver (autoUnload) enabled unless the user manually turned it off
    preferences.temperature = 0.7;
    preferences.topP = 0.9;
    savePreferences(preferences);
    updateModeNavigation();
    await updateSettings();
    showToast(
      `Auto-tuned for ~${deviceMem}GB+ RAM, ${cores} CPU cores, ${capabilities.webgpu ? `WebGPU (${gpuMaxBufferMB}MB buffer)` : 'CPU/WASM'}.`,
      'success',
      6000
    );
  });
  const dropOverlay = element('drop-overlay');
  let dragDepth = 0;
  chatView.addEventListener('dragenter', (event) => {
    if (!event.dataTransfer?.types.includes('Files')) return;
    event.preventDefault();
    dragDepth += 1;
    dropOverlay.classList.remove('hidden');
  });
  chatView.addEventListener('dragover', (event) => {
    if (!event.dataTransfer?.types.includes('Files')) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
  });
  chatView.addEventListener('dragleave', () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) dropOverlay.classList.add('hidden');
  });
  chatView.addEventListener('drop', (event) => {
    event.preventDefault();
    dragDepth = 0;
    dropOverlay.classList.add('hidden');
    const file = event.dataTransfer?.files?.[0];
    if (file) void handleFile(file, 'document');
  });
  element('menu-button').addEventListener('click', () => {
    if (window.innerWidth > 900) {
      element('app-shell').classList.remove('sidebar-collapsed');
      preferences.compactSidebar = false;
      savePreferences(preferences);
    } else {
      sidebar.classList.add('open');
      sidebarScrim.classList.add('active');
    }
  });
  element('sidebar-close').addEventListener('click', () => {
    if (window.innerWidth > 900) {
      element('app-shell').classList.add('sidebar-collapsed');
      preferences.compactSidebar = true;
      savePreferences(preferences);
    } else {
      closeSidebar();
    }
  });
  sidebarScrim.addEventListener('click', closeSidebar);
  modelPill.addEventListener('click', () => void openModelPicker());
  element('close-model-modal').addEventListener('click', closeModelPicker);
  modelModalBackdrop.addEventListener('click', (event) => { if (event.target === modelModalBackdrop) closeModelPicker(); });
  cancelDownload.addEventListener('click', () => {
    if (downloadButtonMode === 'continue') {
      const action = requestedAttachmentKind;
      requestedAttachmentKind = null;
      downloadButtonMode = 'cancel';
      modelModalBackdrop.classList.add('hidden');
      if (action) openFilePicker(action);
      return;
    }
    cancelActiveDownload();
  });
  emptyPrimary.addEventListener('click', () => void handleEmptyAction(emptyPrimary.dataset.action));
  emptySecondary.addEventListener('click', () => void handleEmptyAction(emptySecondary.dataset.action));
  attachButton.addEventListener('click', () => void beginAttachment('document'));
  fileInput.addEventListener('change', () => { const file = fileInput.files?.[0]; if (file) void handleFile(file, 'document'); });
  promptInput.addEventListener('input', () => {
    resizePrompt();
  });
  promptInput.addEventListener('keydown', (event) => { if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); void sendCurrentMessage(); } });
  sendButton.addEventListener('click', () => void sendCurrentMessage());
  stopButton.addEventListener('click', () => { textEngine.cancel(); setBusy(false); showToast('Generation stopped.'); });
  composerPreparationRetry.addEventListener('click', () => {
    const mode = promptedModelMode ?? failedInlineMode;
    failedInlineMode = null;
    composerPreparationRetry.classList.add('hidden');
    if (mode) void prepareModelInline(mode);
  });
  composerPreparationCancel.addEventListener('click', () => cancelActiveDownload());
  element('clear-history-button').addEventListener('click', async () => { if (!await confirmAction('Delete every saved conversation and attachment from this browser? Downloaded models will remain.')) return; await clearHistory(); await startNewConversation(); await updateSettings(); showToast('Local history cleared.', 'success'); });
  element('replay-onboarding').addEventListener('click', showOnboarding);
  element('confirm-cancel').addEventListener('click', () => resolveConfirmation(false)); element('confirm-accept').addEventListener('click', () => resolveConfirmation(true));
  document.querySelectorAll<HTMLButtonElement>('[data-onboarding-next]').forEach((button) => button.addEventListener('click', () => { onboardingStep = Math.min(3, onboardingStep + 1); updateOnboarding(); }));
  document.querySelectorAll<HTMLButtonElement>('[data-onboarding-back]').forEach((button) => button.addEventListener('click', () => { onboardingStep = Math.max(1, onboardingStep - 1); updateOnboarding(); }));
  element('finish-onboarding').addEventListener('click', async () => { preferences.onboardingComplete = true; savePreferences(preferences); hideOnboarding(); await openModelPicker(); });
  element('theme-toggle-button').addEventListener('click', toggleTheme);
  document.querySelectorAll<HTMLButtonElement>('#theme-button-group .theme-option').forEach((button) => {
    button.addEventListener('click', () => {
      const mode = button.dataset.themeValue as ThemeMode;
      if (mode) applyTheme(mode);
    });
  });
  window.matchMedia('(prefers-color-scheme: light)').addEventListener('change', () => {
    if (preferences.theme === 'system') applyTheme('system');
  });
  window.addEventListener('online', () => showToast('Back online.', 'success')); window.addEventListener('offline', () => showToast('Offline. Cached models remain available.', 'error'));
  window.addEventListener('beforeunload', revokeObjectUrls);
}

async function handleEmptyAction(action?: string): Promise<void> {
  if (action === 'model') return openModelPicker();
  if (action === 'focus') {
    composerDock.classList.remove('hidden');
    syncComposerModelPrompt();
    if (!promptInput.disabled) promptInput.focus();
    return;
  }
  if (action === 'recheck') { capabilities = await detectCapabilities(); await renderEmptyState(); }
}

async function initialize(): Promise<void> {
  bindEvents();
  void cleanupExpiredPartialModels();
  capabilities = await detectCapabilities();
  preferences = loadPreferences();
  applyTheme(preferences.theme);
  if (preferences.compactSidebar && window.innerWidth > 900) {
    element('app-shell').classList.add('sidebar-collapsed');
  }
  activeMode = preferences.activeMode;
  updateModeNavigation();
  await Promise.all([renderRecents(), renderEmptyState()]);
  if (!preferences.onboardingComplete) showOnboarding();
  if ('serviceWorker' in navigator && import.meta.env.PROD) {
    const { registerSW } = await import('virtual:pwa-register'); registerSW({ immediate: true });
  }
}

void initialize().catch((error) => {
  showToast(`Devil-X could not start: ${error instanceof Error ? error.message : String(error)}`, 'error', 10_000);
});
