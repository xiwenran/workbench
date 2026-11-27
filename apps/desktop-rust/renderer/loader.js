const accountNotice = document.getElementById('account-notice');
const accountActions = document.getElementById('account-actions');
const accountActionError = document.getElementById('account-action-error');
const decoder = new TextDecoder();
const encoder = new TextEncoder();
const threadList = document.getElementById('thread-list');
const sessionSearch = document.getElementById('session-search');
const archiveList = document.getElementById('archive-list');
const threadMenu = document.getElementById('thread-menu');
const threadMenuTrigger = document.getElementById('thread-menu-trigger');
const transcriptScroll = document.getElementById('transcript').parentElement;
let lastTranscriptTop = 0;
const processDialog = document.getElementById('conversation-process-dialog');
const processContent = document.getElementById('conversation-process-content');
const messageDialog = document.getElementById('conversation-message-dialog');
const filePreviewDialog = document.getElementById('conversation-file-dialog');
const filePreviewTitle = document.getElementById('conversation-file-title');
const filePreviewStatus = document.getElementById('conversation-file-status');
const filePreviewText = document.getElementById('conversation-file-text');
const filePreviewImage = document.getElementById('conversation-file-image');
const filePreviewGallery = document.getElementById('conversation-image-gallery');
const inspectorToggle = document.getElementById('conversation-inspector-toggle');
const inspectorList = document.getElementById('conversation-inspector-list');
const inspectorPreview = document.getElementById('conversation-inspector-preview');
const threadProject = document.getElementById('thread-project');
const composerQuota = document.getElementById('composer-quota');
const composerRateLimits = document.getElementById('composer-rate-limits');
const composerContextUsage = document.getElementById('composer-context-usage');
const composerContextMeter = document.getElementById('composer-context-meter');
const composerApprovalMode = document.getElementById('composer-approval-mode');
const newConversationMenu = document.getElementById('new-conversation-menu');
let contextUsage;
const snapshotDialog = document.getElementById('conversation-snapshot-dialog');
const snapshotImage = document.getElementById('conversation-snapshot-image');
const snapshotStatus = document.getElementById('conversation-snapshot-status');
const snapshotOpen = document.getElementById('capture-snapshot');
const snapshotSave = document.getElementById('save-snapshot');
const sketchDialog = document.getElementById('conversation-sketch-dialog');
const approvalPanel = document.getElementById('approval-panel');
const publishingConfirmation = document.getElementById('publishing-confirmation');
let publishingConfirmationThread;
let publishingConfirmationVersion = 0;

function renderPublishingConfirmation(thread, ticket, message = '') {
  publishingConfirmation.replaceChildren();
  publishingConfirmation.hidden = !ticket || !ticket.id || ticket.status === 'dismissed';
  if (publishingConfirmation.hidden) return;
  const card = document.createElement('section');
  card.className = 'approval-card';
  card.setAttribute('aria-label', '排期确认');
  const preview = ticket.preview ?? {};
  const browserPreview = preview.operation === 'browser_preview';
  const browserSubmit = preview.operation === 'browser_submit';
  if (browserPreview) card.setAttribute('aria-label', '比特图文预览确认');
  if (browserSubmit) card.setAttribute('aria-label', '比特图文发布确认');
  const line = (tag, value) => {
    const element = document.createElement(tag);
    element.textContent = value;
    card.append(element);
    return element;
  };
  line('strong', browserPreview
    ? (ticket.status === 'browser_preview_ready' ? '比特图文预览已就绪' : '比特图文预览确认')
    : browserSubmit
      ? (ticket.status !== 'browser_submitted' ? '比特图文发布确认'
        : ticket.job?.receipt?.state === 'accepted' ? '小红书已受理，待核验' : '本次提交结果待核对')
      : (ticket.status === 'enqueued' ? '已加入排期' : '排期确认'));
  line('p', preview.title ?? '');
  const date = new Date(preview.publishTime);
  const scheduled = Number.isFinite(date.getTime())
    ? new Intl.DateTimeFormat('zh-CN', {dateStyle:'medium',timeStyle:'short'}).format(date)
    : preview.publishTime ?? '';
  const platform = ({xiaohongshu:'小红书', douyin:'抖音'})[preview.platform];
  line('p', [platform, preview.account, scheduled, Number.isInteger(preview.imageCount) ? preview.imageCount + ' 张图片' : null]
    .filter(Boolean).join(' · '));
  if (preview.platform === 'douyin') line('p', preview.musicName ? '配乐 ' + preview.musicName : '无配乐');
  if (preview.description) {
    const description = line('p', preview.description);
    description.style.whiteSpace = 'pre-wrap';
  }
  if (Array.isArray(preview.tags) && preview.tags.length) {
    line('p', preview.tags.map(tag => '#' + tag).join(' '));
  }
  if (ticket.status === 'enqueued' && ticket.job?.id) line('p', '排期编号 ' + ticket.job.id);
  if (ticket.status === 'browser_preview_ready' && ticket.job?.declarationLabel) {
    const topics = Number.isInteger(ticket.job.topicCount) ? ticket.job.topicCount + ' 个话题已绑定' : '';
    line('p', [topics, ticket.job.declarationLabel].filter(Boolean).join(' · '));
  }
  if (browserSubmit && preview.declarationLabel) line('p', preview.declarationLabel);
  if (ticket.status === 'browser_submitted' && ticket.job?.receipt?.taskId) {
    line('p', '作品编号 ' + ticket.job.receipt.taskId);
  }
  if (message) line('p', message).setAttribute('role', 'status');
  if (ticket.status === 'pending' || ticket.status === 'saving') {
    const actions = document.createElement('div');
    actions.className = 'dialog-actions';
    let declaration;
    const reviewFields = new Map();
    if (browserSubmit) {
      for (const [field, text] of [
        ['rightsConfirmed','确认已获得图文使用授权'],
        ['factsConfirmed','确认内容与事实相符'],
        ['platformRulesConfirmed','确认内容和发布方式符合平台规则'],
      ]) {
        const label = document.createElement('label');
        const input = document.createElement('input');
        input.type = 'checkbox';
        input.disabled = ticket.status === 'saving';
        reviewFields.set(field, input);
        label.append(input, text);
        line('p', '').append(label);
      }
    }
    if (browserPreview) {
      const label = document.createElement('label');
      label.textContent = '平台内容类型声明 ';
      declaration = document.createElement('select');
      declaration.setAttribute('aria-label', '平台内容类型声明');
      for (const [value, text] of [['','请选择'],['none','无内容类型声明'],
        ['aiGenerated','笔记含AI合成内容'],['commercial','内容包含营销广告']]) {
        const option = document.createElement('option');
        option.value = value;
        option.textContent = text;
        declaration.append(option);
      }
      declaration.disabled = ticket.status === 'saving';
      label.append(declaration);
      card.append(label);
    }
    for (const [confirm, label] of [[true, browserSubmit ? '确认发布这条图文'
      : browserPreview ? '确认在比特上传并预览' : '确认加入排期'], [false, '取消']]) {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = label;
      const update = () => { button.disabled = ticket.status === 'saving' ||
        (confirm && browserPreview && !declaration?.value) ||
        (confirm && browserSubmit && [...reviewFields.values()].some(input => !input.checked)); };
      update();
      declaration?.addEventListener('change', update);
      for (const input of reviewFields.values()) input.addEventListener('change', update);
      button.addEventListener('click', () => {
        const review = browserSubmit && confirm
          ? Object.fromEntries([...reviewFields].map(([key, input]) => [key,input.checked]))
          : undefined;
        void decidePublishingConfirmation(thread, ticket, confirm, confirm ? declaration?.value : undefined, review);
      });
      actions.append(button);
    }
    card.append(actions);
  }
  publishingConfirmation.append(card);
}

function publishingConfirmationPath(thread) {
  return '/api/conversations/' + encodeURIComponent(thread) + '/publishing-approval';
}

async function refreshPublishingConfirmation(thread) {
  const revision = ++publishingConfirmationVersion;
  try {
    const response = await fetch(publishingConfirmationPath(thread), {credentials:'same-origin'});
    if (!response.ok) return;
    const ticket = await response.json();
    if (thread === publishingConfirmationThread && revision === publishingConfirmationVersion) {
      renderPublishingConfirmation(thread, ticket);
    }
  } catch { /* Preserve the current card if the local service is temporarily unavailable. */ }
}

async function decidePublishingConfirmation(thread, ticket, confirm, declaration, review) {
  if (thread !== publishingConfirmationThread) return;
  if (confirm && ticket.preview?.operation === 'browser_preview' && !declaration) return;
  if (confirm && ticket.preview?.operation === 'browser_submit' &&
      !(review?.rightsConfirmed && review.factsConfirmed && review.platformRulesConfirmed)) return;
  const revision = ++publishingConfirmationVersion;
  renderPublishingConfirmation(thread, {...ticket,status:'saving'});
  try {
    const response = await fetch(publishingConfirmationPath(thread), {
      method:'POST', credentials:'same-origin', headers:{'Content-Type':'application/json'},
      body:JSON.stringify({approvalId:ticket.approvalId,confirm,declaration,review}),
    });
    const next = await response.json();
    if (!response.ok) throw new Error(next.error ?? '排期确认未完成。');
    if (thread === publishingConfirmationThread) {
      if (revision === publishingConfirmationVersion) renderPublishingConfirmation(thread, next);
      else void refreshPublishingConfirmation(thread);
    }
  } catch (error) {
    if (thread === publishingConfirmationThread) {
      if (revision === publishingConfirmationVersion) {
        renderPublishingConfirmation(thread, ticket, error.message ?? '排期确认未完成。');
      } else {
        void refreshPublishingConfirmation(thread);
      }
    }
  }
}
const recoveryNotice = document.getElementById('recovery-notice');
const composer = document.getElementById('composer');
const draft = document.getElementById('composer-draft');
const send = document.getElementById('composer-send');
const stopTurn = document.getElementById('stop-turn');
const queueTurn = document.getElementById('queue-turn');
const compactThread = document.getElementById('compact-thread');
const turnQueue = document.getElementById('turn-queue');
const queueText = document.getElementById('turn-queue-text');
const cancelQueuedTurn = document.getElementById('cancel-queued-turn');
const composerError = document.getElementById('composer-error');
const legacySendPolicy = document.getElementById('legacy-send-policy');
const attachmentList = document.getElementById('composer-attachments');
const attachmentTools = document.getElementById('attachment-tools');
const executionFields = document.getElementById('execution-fields');
const composerModel = document.getElementById('composer-model');
const composerEffort = document.getElementById('composer-effort');
const rongjingPage = document.getElementById('rongjing-page');
const rongjingForm = document.getElementById('rongjing-form');
const rongjingNav = document.getElementById('rongjing-nav');
const conversationNav = document.getElementById('conversation-nav');
const videoPage = document.getElementById('video-page');
const videoNav = document.getElementById('video-nav');
const videoList = document.getElementById('video-list');
const visualPage = document.getElementById('visual-page');
const visualNav = document.getElementById('visual-nav');
const visualForm = document.getElementById('visual-form');
const visualPreview = document.getElementById('visual-preview-dialog');
const publishingPage = document.getElementById('publishing-page');
const publishingNav = document.getElementById('publishing-nav');
const productsNav = document.getElementById('products-nav');
const productsPage = document.getElementById('products-page');
const mobileNav = document.getElementById('mobile-nav');
const mobilePage = document.getElementById('mobile-page');
let refreshMobile = null;
const productPreview = document.getElementById('product-preview');
const productTrash = document.getElementById('product-trash');
const knowledgePage = document.getElementById('knowledge-page');
const knowledgeNav = document.getElementById('knowledge-nav');
const settingsPage = document.getElementById('settings-page');
const settingsNav = document.getElementById('settings-nav');
const githubSettings = document.getElementById('github-settings');
const wechatImportSettings = document.getElementById('wechat-import-settings');
const sidebarSettings = document.getElementById('sidebar-settings');
const workspaceEnvironmentButton = document.getElementById('workspace-environment-open');
const workspaceEnvironmentDialog = document.getElementById('workspace-environment-dialog');
const knowledgeLibraries = document.getElementById('knowledge-libraries');
const knowledgeRoots = document.getElementById('knowledge-roots');
const knowledgeOrder = document.getElementById('knowledge-order');
const knowledgeDirectory = document.getElementById('knowledge-directory');
const knowledgeDocument = document.getElementById('knowledge-document');
const knowledgeContents = document.getElementById('knowledge-contents');
const knowledgeConnections = document.getElementById('knowledge-connections');
const knowledgeEditorDialog = document.getElementById('knowledge-editor-dialog');
const knowledgeAnnotationDialog = document.getElementById('knowledge-annotation-dialog');
let selectedKnowledgeText = '';
let selectedKnowledgeRange;
let knowledgeAnnotationChange;
let knowledgeReadingTimer;
let pendingReadingOffset;
let displayedReadingOffset = 0;
let knowledgeAfterReading;
let knowledgeDraftTimer;
let knowledgeAfterDraft;
let knowledgeDraftComposing = false;
const historyPage = document.getElementById('history-page');
const historyNav = document.getElementById('history-nav');
const researchNav = document.getElementById('research-nav');
const researchPage = document.getElementById('research-page');
const researchList = document.getElementById('research-list');
const researchDetail = document.getElementById('research-detail');
const researchTopicBoard = document.getElementById('research-topic-board');
const researchTopicComments = document.getElementById('research-topic-comments');
const researchFeedbackContent = document.getElementById('research-feedback-content');
const feedbackImportTarget = document.getElementById('feedback-import-target');
const feedbackRemoteTarget = document.getElementById('feedback-remote-target');
const feedbackTrendAccount = document.getElementById('feedback-trend-account');
const feedbackTrendOutput = document.getElementById('feedback-trend-output');
let feedbackImportFile = null;
const researchTopicTime = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short', timeZone: 'Asia/Shanghai' });
const historyList = document.getElementById('history-list');
const historyDetail = document.getElementById('history-detail');
const historyRange = document.getElementById('history-range');
const historyTools = document.getElementById('history-tools');
const historyDateFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' });
const skillsPage = document.getElementById('skills-page');
const skillsNav = document.getElementById('skills-nav');
const skillPicker = document.getElementById('skill-picker');
const mediaMarkup = new Map();
let composerSelection = 0;
let composerThread = null;
let displayedExecution = '';
let attachmentPickerOpen = false;
let accountActionOpen = false;
let rongjingExportOpen = false;
const elements = new Map([
  [1, accountNotice], [2, document.getElementById('workspace-title')], [3, threadList],
  [4, document.getElementById('transcript')], [5, document.getElementById('thread-title')],
  [6, document.getElementById('directory-list')], [7, document.getElementById('directory-notice')],
  [8, archiveList], [9, document.getElementById('thread-notice')],
  [10, document.getElementById('live-transcript')],
  [11, approvalPanel],
  [12, recoveryNotice], [14, document.getElementById('rongjing-actions')],
  [15, document.getElementById('rongjing-templates')], [16, document.getElementById('rongjing-sources')],
  [17, document.getElementById('rongjing-output')], [18, document.getElementById('rongjing-history')],
  [19, videoList], [20, document.getElementById('video-detail')],
  [21, document.getElementById('video-title')], [22, document.getElementById('video-notice')],
  [23, accountActions], [24, document.getElementById('skills-list')],
  [25, document.getElementById('skill-options')],
  [26, historyList], [27, historyDetail], [28, document.getElementById('conversation-save-notice')], [29, historyTools],
  [30, visualForm], [31, document.getElementById('visual-notice')],
  [32, document.getElementById('visual-preview-content')],
  [33, knowledgeLibraries], [34, knowledgeRoots], [35, knowledgeDirectory],
  [36, knowledgeDocument], [37, knowledgeContents], [38, document.getElementById('knowledge-status')],
  [40, knowledgeOrder], [41, knowledgeConnections],
  [46, document.getElementById('knowledge-editor-body')],
  [49, document.getElementById('publishing-content')],
  [50, document.getElementById('products-content')],
  [51, document.getElementById('product-preview-content')],
  [52, document.getElementById('rongjing-collage-preview')],
  [53, document.getElementById('rongjing-collage-sources')],
  [54, document.getElementById('rongjing-clean-source')],
  [55, document.getElementById('rongjing-page-video-preview')],
  [56, document.getElementById('rongjing-embed-video-sources')],
  [57, researchList], [58, researchDetail], [59, document.getElementById('research-copy-content')],
  [61, document.getElementById('research-notice')],
  [64, researchTopicBoard], [66, researchTopicComments],
  [67, researchFeedbackContent],
  [68, feedbackImportTarget], [69, document.getElementById('feedback-import-mapping')],
  [70, document.getElementById('feedback-import-preview')], [71, document.getElementById('feedback-import-notice')],
  [73, feedbackRemoteTarget], [74, document.getElementById('feedback-remote-mapping')],
  [75, document.getElementById('feedback-remote-preview')],
  [76, feedbackTrendAccount], [77, feedbackTrendOutput],
  [78, document.getElementById('plugins-list')], [79, document.getElementById('plugin-dialog-body')],
  [80, document.getElementById('knowledge-draft-status')],
  [90, githubSettings],
  [91, wechatImportSettings],
  [93, sidebarSettings],
  [95, document.getElementById('workspace-environment-content')],
  [96, document.getElementById('conversation-message-content')],
]);
let wasm;
let eventSource;
let workspaceSelection = Promise.resolve();
let githubBackupPoll;
let pendingReplyCopy;
let snapshotSelection;
let localFilePreview;

function read(ptr, len) {
  return decoder.decode(new Uint8Array(wasm.memory.buffer, ptr, len));
}

function clearLocalFilePreview() {
  localFilePreview?.controller.abort();
  if (localFilePreview?.objectUrl) URL.revokeObjectURL(localFilePreview.objectUrl);
  localFilePreview = undefined;
  filePreviewImage.removeAttribute('src');
  filePreviewGallery.replaceChildren();
  filePreviewGallery.hidden = true;
  filePreviewImage.hidden = filePreviewText.hidden = true;
  filePreviewText.textContent = '';
  filePreviewTitle.hidden = true;
  filePreviewStatus.textContent = '选择会话中的文件查看。';
}

function closeConversationInspector() {
  filePreviewDialog.hidden = true;
  inspectorToggle.setAttribute('aria-expanded', 'false');
  clearLocalFilePreview();
}

function showConversationInspector(tab) {
  filePreviewDialog.hidden = false;
  inspectorToggle.setAttribute('aria-expanded', 'true');
  inspectorPreview.hidden = tab !== 'preview';
  inspectorList.hidden = tab === 'preview';
  for (const button of filePreviewDialog.querySelectorAll('[data-inspector-tab]')) {
    button.setAttribute('aria-pressed', String(button.dataset.inspectorTab === tab));
  }
  inspectorList.replaceChildren();
  if (tab === 'preview') return;
  if (tab === 'usage') {
    const usage = document.getElementById('composer-context-usage')?.textContent?.trim() || '暂未取得用量。';
    const limits = document.getElementById('composer-rate-limits')?.textContent?.trim() || '';
    inspectorList.textContent = '上下文用量：' + usage + (limits ? '；账号额度：' + limits : '');
    return;
  }
  const entries = new Map();
  const selector = tab === 'files' ? '[data-conversation-file]' : '[data-turn-process]';
  for (const entry of transcriptScroll.querySelectorAll(selector)) {
    const key = tab === 'files' ? entry.dataset.conversationFile : entry.dataset.turnProcess;
    entries.set(key, (tab === 'files' ? key.split(/[\\/]/).at(-1) : entry.textContent.trim()) || '执行明细');
  }
  for (const [key, label] of [...entries].reverse()) {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = label;
    if (tab === 'files') button.title = key;
    button.addEventListener('click', event => {
      if (!event.isTrusted) return;
      if (tab === 'files') void openLocalFilePreview(key);
      else if (transfer(key, wasm.open_conversation_process)) {
        if (!processDialog.open) processDialog.showModal();
        processContent.scrollTop = 0;
      }
    });
    inspectorList.append(button);
  }
  if (!entries.size) inspectorList.textContent = tab === 'files' ? '当前会话还没有可预览的文件。' : '当前会话还没有执行明细。';
}

function filterConversationList() {
  const query = sessionSearch.value.trim().toLocaleLowerCase();
  for (const row of threadList.querySelectorAll('.session-row')) {
    const button = row.querySelector('[data-thread]');
    row.hidden = !!query && !button?.textContent.toLocaleLowerCase().includes(query);
    if (button) button.setAttribute('aria-current', String(button.dataset.thread === composerThread));
  }
}

function renderComposerContext() {
  const last = contextUsage?.last?.totalTokens;
  const capacity = contextUsage?.modelContextWindow;
  const percent = Number.isFinite(last) && Number.isFinite(capacity) && capacity > 0
    ? Math.max(0, Math.min(100, Math.round(100 * last / capacity))) : null;
  composerContextMeter.hidden = percent === null;
  if (percent !== null) composerContextMeter.value = percent;
  composerContextUsage.textContent = percent !== null ? `约 ${percent}% · ${last.toLocaleString()} / ${capacity.toLocaleString()} tokens`
    : Number.isFinite(last) ? `${last.toLocaleString()} tokens · 暂未取得模型容量` : '发送本轮对话后显示当前上下文用量';
}

let cachedRateLimitBuckets = null;

function formatRateLimitResetTime(resetsAt) {
  if (!resetsAt) return '';
  const ms = typeof resetsAt === 'number' ? (resetsAt < 1e12 ? resetsAt * 1000 : resetsAt) : Date.parse(resetsAt);
  if (!Number.isFinite(ms) || ms <= 0) return '';
  const d = new Date(ms);
  return `${d.toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })} 重置`;
}

function buildRateLimitNodes(buckets) {
  if (!Array.isArray(buckets) || !buckets.length) return [];
  const primaryBucket = buckets.find(entry => entry?.limitId === 'codex') ?? buckets[0];
  const ordered = [primaryBucket, ...buckets.filter(entry => entry !== primaryBucket)].filter(Boolean);
  const nodes = [];
  for (const bucket of ordered) {
    const windows = [bucket.primary, bucket.secondary]
      .map((win, idx) => ({ win, idx }))
      .filter(({ win }) => win && Number.isFinite(Number(win.usedPercent)));
    if (!windows.length) continue;
    const art = document.createElement('article');
    art.className = 'sc-quota';
    if (ordered.length > 1) {
      const title = document.createElement('strong');
      title.className = 'sc-quota__title';
      title.textContent = bucket.limitName || bucket.limitId || '账号额度';
      art.append(title);
    }
    for (const { win, idx } of windows) {
      const used = Number(win.usedPercent);
      const rem = Math.max(0, Math.min(100, Math.round(100 - used)));
      const mins = Number(win.windowDurationMins);
      const period = mins === 300 ? '5 小时额度'
        : mins === 10080 ? '每周额度'
        : Number.isFinite(mins) && mins >= 1440 ? `${Math.round(mins / 1440)} 天额度`
        : Number.isFinite(mins) && mins > 0 ? `${Math.round(mins / 60)} 小时额度`
        : (idx === 0 ? '5 小时额度' : '每周额度');
      const reset = formatRateLimitResetTime(win.resetsAt);
      const row = document.createElement('div');
      row.className = 'sc-quota__item';
      const head = document.createElement('div');
      head.className = 'sc-quota__head';
      const left = document.createElement('span');
      left.textContent = `${period} · 剩余 ${rem}%`;
      const right = document.createElement('span');
      right.className = 'sc-quota__reset';
      right.textContent = reset;
      head.append(left, right);
      const bar = document.createElement('span');
      bar.className = 'sc-quota__bar';
      const fill = document.createElement('i');
      fill.style.width = `${rem}%`;
      bar.append(fill);
      row.append(head, bar);
      art.append(row);
    }
    nodes.push(art);
  }
  return nodes;
}

function renderQuotaInto(container, buckets, emptyText) {
  if (!container) return;
  const nodes = buildRateLimitNodes(buckets);
  if (nodes.length) {
    container.replaceChildren(...nodes);
  } else {
    container.textContent = emptyText;
  }
}

async function refreshComposerQuota() {
  renderComposerContext();
  if (cachedRateLimitBuckets?.length) {
    renderQuotaInto(composerRateLimits, cachedRateLimitBuckets, '当前账户未返回额度');
  } else {
    composerRateLimits.textContent = '正在读取额度…';
  }
  try {
    const response = await fetch('/api/codex/account/rate-limits', { credentials: 'same-origin', cache: 'no-store', redirect: 'error' });
    if (!response.ok) throw new Error();
    const buckets = await response.json();
    cachedRateLimitBuckets = Array.isArray(buckets) ? buckets : [];
    renderQuotaInto(composerRateLimits, cachedRateLimitBuckets, '当前账户未返回额度');
  } catch {
    if (!cachedRateLimitBuckets?.length) {
      composerRateLimits.textContent = '暂时无法读取账户额度';
    }
  }
}

async function openLocalFilePreview(path) {
  if (!composerThread || !path) return;
  clearLocalFilePreview();
  const request = { thread: composerThread, controller: new AbortController() };
  localFilePreview = request;
  const current = () => localFilePreview === request && composerThread === request.thread;
  filePreviewTitle.textContent = path.split(/[\\/]/).at(-1) || path;
  filePreviewTitle.hidden = false;
  filePreviewStatus.textContent = '正在读取文件…';
  showConversationInspector('preview');
  try {
    const query = new URLSearchParams({ path });
    const response = await fetch(`/api/conversations/${encodeURIComponent(request.thread)}/file-preview?${query}`, {
      credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal: request.controller.signal,
    });
    if (!current()) return;
    if (!response.ok) {
      const problem = await response.json().catch(() => null);
      throw new Error(problem?.error || '此文件无法预览。');
    }
    const type = response.headers.get('Content-Type')?.split(';')[0];
    if (['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(type)) {
      const image = await response.blob();
      if (!current()) return;
      request.objectUrl = URL.createObjectURL(image);
      filePreviewImage.src = request.objectUrl;
      filePreviewImage.hidden = false;
    } else {
      const body = await response.json();
      if (!current()) return;
      if (body.path !== path) throw new Error('此文件无法预览。');
      if (Array.isArray(body.images)) {
        for (const item of body.images) {
          if (typeof item?.name !== 'string' || typeof item?.path !== 'string') continue;
          const figure = document.createElement('figure');
          const image = document.createElement('img');
          image.alt = item.name;
          image.loading = 'lazy';
          image.decoding = 'async';
          image.src = `/api/conversations/${encodeURIComponent(request.thread)}/file-preview?${new URLSearchParams({ path: item.path })}`;
          const caption = document.createElement('figcaption');
          caption.textContent = item.name;
          image.addEventListener('error', () => {
            image.hidden = true;
            caption.textContent = `${item.name} · 图片无法读取`;
          }, { once: true });
          figure.append(image, caption);
          filePreviewGallery.append(figure);
        }
        const count = filePreviewGallery.childElementCount;
        filePreviewGallery.hidden = !count;
        filePreviewStatus.textContent = !count ? '这个文件夹里没有可预览的图片。'
          : count < body.total ? `共 ${body.total} 张图片，显示前 ${count} 张。` : `${count} 张图片`;
        return;
      }
      if (typeof body.content !== 'string') throw new Error('此文件无法预览。');
      filePreviewText.textContent = body.content;
      filePreviewText.hidden = false;
    }
    filePreviewStatus.textContent = '';
  } catch (error) {
    if (current()) filePreviewStatus.textContent = error instanceof Error ? error.message : String(error);
  }
}

async function copyResearchText(selection, readText) {
  const bridge = window.__TAURI_INTERNALS__;
  if (bridge) return bridge.invoke('workbench_copy_research_text', { selection });
  const text = readText();
  if (!text) throw new Error('当前记录暂无可复制内容');
  return navigator.clipboard.writeText(text);
}

async function finishReplyCopy(request, text) {
  const { button, thread } = request;
  try {
    if (!text) throw new Error('未读到回复正文');
    const bridge = window.__TAURI_INTERNALS__;
    if (bridge) await workspaceSelection;
    if (request !== pendingReplyCopy || thread !== composerThread) return;
    if (bridge) await bridge.invoke('workbench_copy_reply', { threadId: thread, text });
    else await navigator.clipboard.writeText(text);
    if (request === pendingReplyCopy) {
      button.textContent = '已复制';
      button.removeAttribute('title');
    }
  } catch (error) {
    if (request === pendingReplyCopy) {
      button.textContent = '复制失败，重试';
      button.title = error instanceof Error ? error.message : String(error);
    }
  } finally {
    if (request === pendingReplyCopy) {
      pendingReplyCopy = undefined;
      button.disabled = false;
    }
  }
}

function deliver(request, status, buffer) {
  const ptr = wasm.allocate(buffer.byteLength);
  new Uint8Array(wasm.memory.buffer, ptr, buffer.byteLength).set(new Uint8Array(buffer));
  wasm.receive(request, status, ptr, buffer.byteLength);
  if (wasm.take_knowledge_reading_ack() && !wasm.knowledge_reading_busy() && knowledgeAfterReading) {
    const next = knowledgeAfterReading;
    knowledgeAfterReading = undefined;
    next();
  }
  const draftAck = wasm.take_knowledge_draft_ack();
  if (draftAck === 1 && knowledgeEditorDialog.open) {
    if (knowledgeAfterDraft) finishKnowledgeEdit(knowledgeAfterDraft);
    else scheduleKnowledgeDraft();
  } else if (draftAck === 2) {
    knowledgeAfterDraft = undefined;
  }
  if (wasm.take_knowledge_save_ack() && knowledgeEditorDialog.open) knowledgeEditorDialog.close();
  if (wasm.take_knowledge_annotation_ack()) {
    if (knowledgeAnnotationDialog.open) knowledgeAnnotationDialog.close();
    window.getSelection()?.removeAllRanges();
  }
  if ((!historyPage.hidden && wasm.open_history_conversation()) || (!visualPage.hidden && wasm.open_visual_conversation())
    || (!knowledgePage.hidden && wasm.open_knowledge_conversation())
    || (productsPage && !productsPage.hidden && wasm.open_product_conversation())) {
    activateModule('conversation');
  }
}

function request(path, options, id) {
  const url = new URL(path, location.origin);
  if (url.origin !== location.origin || !url.pathname.startsWith('/api/')) return;
  void fetch(url, { ...options, credentials: 'same-origin', redirect: 'error' })
    .then(async result => {
      const body = await result.arrayBuffer();
      if (url.pathname === '/api/github/backup/receipts') {
        clearTimeout(githubBackupPoll);
        if (result.ok && !settingsPage.hidden) {
          const receipts = JSON.parse(decoder.decode(body));
          if (Array.isArray(receipts) && receipts.some(row => ['uploading', 'restoring'].includes(row.state))) {
            githubBackupPoll = setTimeout(() => {
              if (!settingsPage.hidden) transfer('{"kind":"backup-refresh"}', (ptr, len) => wasm.github_settings_action(ptr, len));
            }, 2000);
          }
        }
      }
      deliver(id, result.status, body);
    })
    .catch(() => deliver(id, 0, new ArrayBuffer(0)));
}

function transfer(value, callback) {
  const data = encoder.encode(value);
  const ptr = wasm.allocate(data.byteLength);
  new Uint8Array(wasm.memory.buffer, ptr, data.byteLength).set(data);
  return callback(ptr, data.byteLength);
}

function renderApprovalPanel(markup) {
  const formFields = () => [...approvalPanel.querySelectorAll('form[data-approval-form] [name]')];
  const fieldKey = field => [field.form.dataset.generation, field.form.dataset.approvalForm, field.name].join(':');
  const previous = new Map(formFields().map(field => [fieldKey(field), field.value]));
  const focused = formFields().find(field => field === document.activeElement);
  const focusKey = focused && fieldKey(focused);
  approvalPanel.innerHTML = markup;
  for (const field of formFields()) {
    const key = fieldKey(field);
    if (previous.has(key)) field.value = previous.get(key);
    if (key === focusKey && !field.matches(':disabled')) field.focus({ preventScroll: true });
  }
}

function renderExecution(execution) {
  executionFields.hidden = !execution;
  if (!execution) return;
  executionFields.disabled = execution.disabled;
  const { models, selected } = execution;
  const key = JSON.stringify([models, selected]);
  if (key === displayedExecution) return;
  displayedExecution = key;
  const option = (value, label) => {
    const row = document.createElement('option');
    row.value = value;
    row.textContent = label;
    return row;
  };
  composerModel.replaceChildren(...models.map(model => option(model.model, model.displayName || model.model)));
  composerModel.value = selected.model;
  const current = models.find(model => model.model === selected.model);
  const levels = current?.supportedReasoningEfforts?.length ? current.supportedReasoningEfforts : [selected.effort];
  const names = { none: '关闭', minimal: '最低', low: '低', medium: '中', high: '高', xhigh: '很高', max: '最高' };
  composerEffort.replaceChildren(...levels.map(level => option(level, names[level] ?? level)));
  composerEffort.value = selected.effort;
}

let menuRow;
let menuAnchor;
function currentThreadMenuButton() {
  return [...threadList.querySelectorAll('.session-row > button[data-thread]')]
    .find(button => button.dataset.thread === composerThread);
}

function closeThreadMenu(restoreFocus = false) {
  if (threadMenu.hidden) return;
  threadMenu.hidden = true;
  threadMenuTrigger.setAttribute('aria-expanded', 'false');
  if (restoreFocus && menuAnchor?.isConnected) menuAnchor.focus({ preventScroll: true });
  menuRow = undefined;
  menuAnchor = undefined;
}

const dom = {
  set_composer(ptr, len) {
    const state = JSON.parse(read(ptr, len));
    if (state.thread !== composerThread) {
      contextUsage = undefined;
      composerQuota.open = false;
      renderComposerContext();
    }
    if (state.thread !== composerThread) closeThreadMenu();
    if (state.thread !== composerThread && processDialog.open) processDialog.close();
    if (state.thread !== composerThread && messageDialog.open) messageDialog.close();
    if (state.thread !== composerThread && !filePreviewDialog.hidden) closeConversationInspector();
    if (state.thread !== composerThread && snapshotDialog.open) snapshotDialog.close();
    if (state.thread !== composerThread && sketchDialog.open) sketchDialog.close();
    if (state.thread !== composerThread && pendingReplyCopy) {
      pendingReplyCopy.button.disabled = false;
      pendingReplyCopy.button.textContent = pendingReplyCopy.label;
      pendingReplyCopy = undefined;
    }
    composer.hidden = false;
    const approvalMenu = document.getElementById('composer-approval-menu');
    const legacyScope = state.legacyPermissions === ':workspace' ? '当前项目权限' :
      state.legacyPermissions === ':read-only' ? '只读权限' :
      state.enabled ? '当前项目权限' : '';
    if (approvalMenu) approvalMenu.hidden = !legacyScope;
    composerApprovalMode.hidden = !legacyScope;
    composerApprovalMode.textContent = state.legacyPermissions === ':read-only'
      ? '只读权限'
      : state.legacyApprovalMode === 'auto' ? '帮我批准' : '请求批准';
    composerApprovalMode.title = state.legacyPermissions === ':read-only'
      ? '只读权限'
      : `${legacyScope} · ${state.legacyApprovalMode === 'auto' ? '帮我批准' : '请求批准'}`;
    legacySendPolicy.textContent = state.legacyNotice || '';
    legacySendPolicy.hidden = !legacySendPolicy.textContent;
    const legacyPolicyBar = document.getElementById('legacy-policy-bar');
    if (legacyPolicyBar) legacyPolicyBar.hidden = !legacySendPolicy.textContent;
    composerSelection = state.selection;
    composerThread = state.thread;
    filterConversationList();
    threadMenuTrigger.hidden = !currentThreadMenuButton();
    renderExecution(state.execution);
    draft.disabled = !state.enabled || state.disabled;
    send.disabled = draft.disabled || !state.storedDraftReady;
    composer.querySelector('.composer-add').hidden = !state.enabled;
    const sendLabel = state.retrying ? '重试提交' : state.steering ? '追加要求' : '发送';
    send.title = sendLabel;
    send.setAttribute('aria-label', sendLabel);
    stopTurn.hidden = !state.canStop && !state.stopping;
    stopTurn.disabled = state.stopping;
    stopTurn.textContent = state.stopping ? '正在停止…' : '停止';
    queueTurn.hidden = !state.canQueue;
    queueTurn.disabled = !state.storedDraftReady;
    compactThread.hidden = !state.canCompact && !state.compacting;
    compactThread.disabled = state.compacting;
    compactThread.textContent = state.compacting ? '正在压缩…' : '压缩会话';
    const quotaDetails = document.getElementById('composer-quota');
    if (quotaDetails) quotaDetails.dataset.compacting = state.compacting ? '1' : '';
    turnQueue.hidden = !state.queue && !state.cancelledQueue;
    cancelQueuedTurn.disabled = state.cancelling || (state.cancelledQueue && !state.canRestoreQueue);
    cancelQueuedTurn.textContent = state.cancelledQueue ? '取回原稿' : '取消并编辑';
    const preview = (state.cancelledQueue ?? state.queue)?.input?.text?.slice(0,120) ?? '';
    queueText.textContent = state.cancelledQueue ? `已取消：${preview}` : state.queueError || `待发送：${preview}`;
    if (draft.value !== state.text) draft.value = state.text;
    composerError.textContent = state.error;
    attachmentTools.hidden = state.textOnly;
    attachmentTools.disabled = state.textOnly || state.disabled || !state.storedDraftReady;
    document.getElementById('quote-project-text').hidden = !state.projectLinked;
    renderAttachments(state.attachments, attachmentTools.disabled);
  },
  set_text(element, ptr, len) {
    if (element === 101) {
      const name = read(ptr, len);
      threadProject.textContent = name;
      threadProject.hidden = !name;
      const pill = document.getElementById('composer-project-pill');
      const pillName = document.getElementById('composer-project-name');
      if (pill && pillName) {
        pillName.textContent = name;
        pill.hidden = !name;
      }
      return;
    }
    if (element === 100) {
      const request = pendingReplyCopy;
      if (request) {
        const text = read(ptr, len);
        void finishReplyCopy(request, text);
      }
      return;
    }
    if (element === 99) {
      document.body.classList.toggle('auto-review-available', read(ptr, len) === 'true');
      return;
    }
    if (element === 94) {
      workspaceEnvironmentButton.hidden = read(ptr, len) !== 'ready';
      if (workspaceEnvironmentButton.hidden && workspaceEnvironmentDialog.open) {
        workspaceEnvironmentDialog.close();
      }
      return;
    }
    if (element === 92) {
      const hidden = new Set(JSON.parse(read(ptr, len)));
      for (const button of document.querySelectorAll('button[data-sidebar-module]')) {
        button.toggleAttribute('data-sidebar-hidden', hidden.has(button.dataset.sidebarModule));
      }
      return;
    }
    if (element === 81) {
      paintKnowledgeAnnotations(JSON.parse(read(ptr, len)));
      return;
    }
    if (element === 83) {
      const message = read(ptr, len);
      for (const container of [knowledgeDocument, knowledgeAnnotationDialog]) {
        const status = container.querySelector('[data-knowledge-annotation-status]');
        if (status) {
          status.textContent = message;
          status.hidden = !message;
        }
      }
      return;
    }
    if (element === 85) {
      const button = knowledgeDocument.querySelector('[data-archive-knowledge]');
      if (button) {
        const archived = read(ptr, len) === 'true';
        button.setAttribute('aria-pressed', String(archived));
        button.textContent = archived ? '取消归档' : '归档';
      }
      return;
    }
    if (element === 86) {
      const target = knowledgeDocument.querySelector('[data-knowledge-reading-status]');
      if (target) {
        target.textContent = read(ptr, len);
        target.hidden = !target.textContent;
      }
      return;
    }
    if (element === 60 && researchNav) {
      researchNav.hidden = read(ptr, len) === 'hidden';
      return;
    }
    if (element === 65 && researchPage) {
      const button = document.getElementById('research-topic-update');
      const busy = read(ptr, len) === 'busy';
      button.disabled = busy;
      button.textContent = busy ? '正在更新…' : '立即更新';
      return;
    }
    if (element === 72 && researchPage) {
      const operation = read(ptr,len);
      if (operation === 'account') document.getElementById('feedback-account-form').reset();
      else if (operation === 'imported') {
        feedbackImportFile = null;
        document.getElementById('feedback-import-form').reset();
        document.getElementById('feedback-import-period').hidden = true;
      }
      return;
    }
    if ((element === 62 || element === 63) && researchPage) {
      const state = read(ptr, len);
      const kind = element === 62 ? 'account' : 'link';
      const form = document.getElementById(`research-${kind}-form`);
      document.getElementById(`research-${kind}-fields`).disabled = state === 'pending';
      form.setAttribute('aria-busy', String(state === 'pending'));
      if (state === 'saved') {
        const source = form.elements.namedItem('source');
        const selection = source?.value;
        form.reset();
        if (source && selection) source.value = selection;
      }
      return;
    }
    const target = element === 13 ? document.getElementById('recovery-error') : elements.get(element);
    if (target) {
      target.textContent = read(ptr, len);
      if (element === 5) target.title = target.textContent;
    }
  },
  set_markup(element, ptr, len) {
    if (element === 97) {
      const top = processContent.scrollTop;
      processContent.innerHTML = read(ptr, len);
      processContent.scrollTop = top;
      return;
    }
    if (element === 82) {
      const panel = knowledgeDocument.querySelector('[data-knowledge-annotation-list]');
      if (!panel) return;
      const expanded = panel.querySelector('details')?.open;
      panel.innerHTML = read(ptr, len);
      if (expanded && panel.querySelector('details')) panel.querySelector('details').open = true;
      scheduleKnowledgeAnnotations();
      return;
    }
    const target = elements.get(element);
    if (!target) return;
    if (target === approvalPanel) { renderApprovalPanel(read(ptr, len)); return; }
    const recoveryExpanded = target === recoveryNotice && target.querySelector('details')?.open;
    const focusedVideo = target === videoList && document.activeElement && target.contains(document.activeElement)
      ? document.activeElement.dataset.videoId : null;
    const focusedHistory = target === historyList && target.contains(document.activeElement)
      ? document.activeElement.dataset.historyIndex : null;
    const selectedTemplates = element === 15
      ? new Set([...target.querySelectorAll('input:checked')].map(input => input.value))
      : null;
    const transcript = element === 4 || element === 10;
    const follow = transcript && transcriptScroll.scrollHeight - transcriptScroll.scrollTop - transcriptScroll.clientHeight < 48;
    const anchor = element === 4 && !follow && [...target.querySelectorAll('[data-conversation-turn]')]
      .find(turn => turn.getBoundingClientRect().bottom > transcriptScroll.getBoundingClientRect().top);
    const anchorTop = anchor && anchor.getBoundingClientRect().top;
    const markup = read(ptr, len);
    if (element >= 14 && mediaMarkup.get(element) === markup) return;
    if (element >= 14) mediaMarkup.set(element, markup);
    const feedbackSelector = target === feedbackImportTarget || target === feedbackRemoteTarget || target === feedbackTrendAccount;
    const retainedTarget = feedbackSelector ? target.value : '';
    const focusedSetting = target === githubSettings && target.contains(document.activeElement) ? document.activeElement.name : '';
    target.innerHTML = markup;
    if (target === threadList) {
      closeThreadMenu();
      filterConversationList();
      threadMenuTrigger.hidden = !currentThreadMenuButton();
      for (const button of target.querySelectorAll('.session-row > button[data-thread]')) {
        button.setAttribute('aria-haspopup', 'menu');
      }
    }
    if (focusedSetting) {
      target.querySelector(`select[name="${CSS.escape(focusedSetting)}"]:not(:disabled)`)?.focus({ preventScroll: true });
    }
    if (target === knowledgeDocument) {
      clearTimeout(knowledgeReadingTimer);
      pendingReadingOffset = undefined;
      const reading = target.querySelector('[data-knowledge-reading-offset]');
      target.scrollTop = Number(reading?.dataset.knowledgeReadingOffset ?? 0);
      displayedReadingOffset = Math.round(target.scrollTop);
      selectedKnowledgeText = '';
      selectedKnowledgeRange = undefined;
      scheduleKnowledgeAnnotations();
      const section = target.querySelector('[data-knowledge-section-target]')?.dataset.knowledgeSectionTarget;
      if (section) focusKnowledgeHeading(section);
    }
    if (target === researchTopicBoard) {
      for (const item of target.querySelectorAll('time[data-hot-time]')) {
        const date = new Date(item.dateTime);
        if (Number.isFinite(date.valueOf())) item.textContent = researchTopicTime.format(date) + '（北京时间）';
      }
    }
    if (target === wechatImportSettings) {
      for (const item of target.querySelectorAll('time[data-wechat-received]')) {
        const date = new Date(item.dateTime);
        if (Number.isFinite(date.valueOf())) item.textContent = historyDateFormat.format(date);
      }
    }
    if (feedbackSelector && retainedTarget) target.value = retainedTarget;
    if (target === feedbackTrendAccount) filterTrendAccounts();
    if (target === researchFeedbackContent || target === feedbackTrendOutput) {
      for (const item of target.querySelectorAll('time[data-feedback-time]')) {
        const date = new Date(item.dateTime);
        if (Number.isFinite(date.valueOf())) item.textContent = researchTopicTime.format(date);
      }
    }
    if (target === historyDetail) {
      if (navigator.platform.startsWith('Mac') && window.__TAURI_INTERNALS__) {
        for (const button of target.querySelectorAll('[data-reveal-history-file]')) button.hidden = false;
      }
      const time = target.querySelector('time[data-history-date]');
      if (time) {
        const date = new Date(Number(time.dataset.historyDate));
        if (Number.isFinite(date.valueOf())) {
          time.dateTime = date.toISOString();
          time.textContent = historyDateFormat.format(date);
        }
      }
      target.scrollTop = 0;
    }
    if (focusedHistory != null) {
      [...target.querySelectorAll('[data-history-index]')]
        .find(button => button.dataset.historyIndex === focusedHistory)?.focus({ preventScroll: true });
    }
    if (selectedTemplates) {
      for (const input of target.querySelectorAll('input[name="templateKeys"]')) {
        input.checked = selectedTemplates.has(input.value);
      }
    }
    if (focusedVideo) {
      [...target.querySelectorAll('[data-video-id]')]
        .find(button => button.dataset.videoId === focusedVideo)?.focus({ preventScroll: true });
    }
    if (recoveryExpanded && target.querySelector('details')) target.querySelector('details').open = true;
    if (follow) transcriptScroll.scrollTop = transcriptScroll.scrollHeight;
    else if (anchor) {
      const replacement = target.querySelector(`[data-conversation-turn="${CSS.escape(anchor.dataset.conversationTurn)}"]`);
      if (replacement) transcriptScroll.scrollTop += replacement.getBoundingClientRect().top - anchorTop;
    }
    if (transcript) lastTranscriptTop = transcriptScroll.scrollTop;
  },
  get(ptr, len, id) {
    request(read(ptr, len), { method: 'GET' }, id);
  },
  subscribe_events(ptr, len, generation) {
    const url = new URL(read(ptr, len), location.origin);
    if (url.origin !== location.origin || !url.pathname.startsWith('/api/conversations/')) return;
    eventSource?.close();
    const subscription = new EventSource(url);
    eventSource = subscription;
    const thread = url.pathname.split('/')[3];
    if (window.__TAURI_INTERNALS__) {
      workspaceSelection = workspaceSelection.catch(() => {}).then(() =>
        window.__TAURI_INTERNALS__.invoke('workbench_select_conversation', { threadId: thread }));
      void workspaceSelection.catch(() => {});
    }
    publishingConfirmationThread = thread;
    renderPublishingConfirmation(thread, null);
    void refreshPublishingConfirmation(thread);
    void fetch(`/api/conversations/${encodeURIComponent(thread)}/context-usage`, {
      credentials: 'same-origin',
      cache: 'no-store',
    }).then(r => r.ok ? r.json() : null).then(data => {
      if (data?.tokenUsage && composerThread === thread) {
        contextUsage = data.tokenUsage;
        renderComposerContext();
      }
    }).catch(() => {});
    const receive = event => {
      if (eventSource !== subscription) return;
      transfer(event.data, (ptr, len) => wasm.receive_event(generation, ptr, len));
      try {
        const update = JSON.parse(event.data);
        if (update.method === 'turn/completed') void refreshPublishingConfirmation(thread);
        if (update.method === 'thread/tokenUsage/updated' && update.params?.threadId === thread && composerThread === thread) {
          contextUsage = update.params.tokenUsage;
          renderComposerContext();
        }
      } catch { /* Native event parsing is owned by the renderer. */ }
    };
    subscription.addEventListener('message', receive);
    subscription.addEventListener('gap', receive);
  },
  post(ptr, len, body, size, id) {
    request(read(ptr, len), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: read(body, size) }, id);
  },
  confirm_github_backup(body, size, id) {
    const args = JSON.parse(read(body, size));
    void Promise.resolve().then(() => window.__TAURI_INTERNALS__.invoke('workbench_confirm_github_backup', args))
      .then(receipt => deliver(id, receipt ? 202 : 204, new TextEncoder().encode(JSON.stringify(receipt))))
      .catch(error => deliver(id, 409, new TextEncoder().encode(JSON.stringify({ error: String(error) }))));
  },
  restore_github_backup(body, size, id) {
    const args = JSON.parse(read(body, size));
    void Promise.resolve().then(() => window.__TAURI_INTERNALS__.invoke('workbench_restore_github_backup', args))
      .then(receipt => deliver(id, receipt ? 202 : 204, encoder.encode(JSON.stringify(receipt))))
      .catch(error => deliver(id, 409, encoder.encode(JSON.stringify({ error: String(error) }))));
  },
  workspace_git_action(body, size, id) {
    const input = JSON.parse(read(body, size));
    const ready = input.action === 'removeWorktree' ? workspaceSelection : Promise.resolve();
    void ready.then(() => window.__TAURI_INTERNALS__.invoke('workbench_workspace_git_action', { input }))
      .then(result => deliver(id, result ? 200 : 204, encoder.encode(JSON.stringify(result))))
      .catch(error => deliver(id, 409, encoder.encode(JSON.stringify({ error: String(error) }))));
  },
  put(ptr, len, body, size, id) {
    request(read(ptr, len), { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: read(body, size) }, id);
  },
  patch(ptr, len, body, size, id) {
    request(read(ptr, len), { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: read(body, size) }, id);
  },
  delete_request(ptr, len, id) {
    request(read(ptr, len), { method: 'DELETE' }, id);
  },
  pick_directory() {
    // The host owns the platform dialog and admits only this window's origin.
    void Promise.resolve().then(() => window.__TAURI_INTERNALS__.invoke('workbench_pick_directory'))
      .then(path => transfer(path ?? '', (ptr, len) => wasm.directory_picked(ptr, len, 1)))
      .catch(() => transfer('', (ptr, len) => wasm.directory_picked(ptr, len, 0)));
  },
};

function changeAttachments(selection, update) {
  transfer(JSON.stringify(update), (ptr, len) => wasm.change_attachments(selection, ptr, len));
}

function bindSketch() {
  const open = document.getElementById('open-sketch');
  open.hidden = !(navigator.platform.startsWith('Mac') && window.__TAURI_INTERNALS__);
  if (open.hidden) return;
  const canvas = document.getElementById('sketch-canvas');
  const color = document.getElementById('sketch-color');
  const undo = document.getElementById('sketch-undo');
  const clear = document.getElementById('sketch-clear');
  const save = document.getElementById('save-sketch');
  const notice = document.getElementById('conversation-sketch-status');
  const context = canvas.getContext('2d', { alpha: false });
  const strokes = [];
  let selection;
  let pointer;
  let saving = false;

  const update = () => {
    color.disabled = saving;
    undo.disabled = clear.disabled = save.disabled = saving || !strokes.length;
  };
  function draw(from, to, ink) {
    context.beginPath();
    if (!from) {
      context.fillStyle = ink;
      context.arc(to.x, to.y, 2, 0, 2 * Math.PI);
      context.fill();
      return;
    }
    context.strokeStyle = ink;
    context.lineWidth = 4;
    context.lineCap = 'round';
    context.moveTo(from.x, from.y);
    context.lineTo(to.x, to.y);
    context.stroke();
  }
  function redraw() {
    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    for (const { points, ink } of strokes) {
      for (let i = 0; i < points.length; i++) draw(points[i - 1], points[i], ink);
    }
    update();
  }
  function point(event) {
    const bounds = canvas.getBoundingClientRect();
    return { x: (event.clientX - bounds.left) * canvas.width / bounds.width,
      y: (event.clientY - bounds.top) * canvas.height / bounds.height };
  }
  open.addEventListener('click', event => {
    if (!event.isTrusted || !composerThread || attachmentTools.disabled || attachmentPickerOpen || saving) return;
    if (!context || attachmentList.children.length >= 16) {
      changeAttachments(composerSelection, { error: context ? '一条消息最多可附加 16 项。' : '当前窗口无法绘制草图。' });
      return;
    }
    selection = { thread: composerThread, generation: composerSelection };
    strokes.length = 0;
    color.value = '#2f2f35';
    notice.textContent = '';
    redraw();
    sketchDialog.showModal();
  });
  sketchDialog.addEventListener('close', () => {
    selection = undefined;
    pointer = undefined;
    strokes.length = 0;
  });
  canvas.addEventListener('pointerdown', event => {
    if (!event.isTrusted || !selection || saving || pointer !== undefined || event.button !== 0) return;
    canvas.setPointerCapture(event.pointerId);
    pointer = event.pointerId;
    const start = point(event);
    strokes.push({ ink: color.value, points: [start] });
    draw(undefined, start, color.value);
    update();
  });
  canvas.addEventListener('pointermove', event => {
    if (pointer !== event.pointerId || !selection || saving) return;
    const stroke = strokes.at(-1);
    const next = point(event);
    draw(stroke.points.at(-1), next, stroke.ink);
    stroke.points.push(next);
  });
  for (const event of ['pointerup', 'pointercancel', 'lostpointercapture']) {
    canvas.addEventListener(event, ({ pointerId }) => { if (pointer === pointerId) pointer = undefined; });
  }
  undo.addEventListener('click', () => { pointer = undefined; strokes.pop(); redraw(); });
  clear.addEventListener('click', () => { pointer = undefined; strokes.length = 0; redraw(); });
  save.addEventListener('click', async event => {
    const chosen = selection;
    const stillCurrent = () => chosen && chosen === selection && chosen.generation === composerSelection
      && chosen.thread === composerThread;
    if (!event.isTrusted || !stillCurrent() || !strokes.length || saving) return;
    saving = true;
    notice.textContent = '';
    update();
    try {
      await workspaceSelection;
      if (!stillCurrent()) return;
      const png = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
      if (!png) throw new Error('草图无法存为 PNG。');
      const bytes = await png.arrayBuffer();
      if (!stillCurrent()) return;
      const attachment = await window.__TAURI_INTERNALS__.invoke('workbench_save_sketch', bytes, {
        headers: { 'X-Workbench-Thread': chosen.thread },
      });
      if (attachment && stillCurrent()) {
        changeAttachments(chosen.generation, { files: [attachment] });
        sketchDialog.close();
      }
    } catch (error) {
      if (stillCurrent()) notice.textContent = error instanceof Error ? error.message : String(error);
    } finally {
      saving = false;
      update();
    }
  });
}

async function chooseSnapshot(event) {
  if (!event.isTrusted || attachmentTools.disabled || attachmentPickerOpen || !composerThread) return;
  const selection = composerSelection;
  const thread = composerThread;
  if (attachmentList.children.length >= 16) {
    changeAttachments(selection, { error: '一条消息最多可附加 16 项。' });
    return;
  }
  attachmentPickerOpen = true;
  snapshotOpen.disabled = true;
  try {
    await workspaceSelection;
    if (selection !== composerSelection) return;
    const preview = await window.__TAURI_INTERNALS__.invoke('workbench_capture_snapshot', { thread });
    if (!preview) return;
    if (selection !== composerSelection || thread !== composerThread) {
      discardSnapshot({ thread, id: preview.id });
      return;
    }
    snapshotSelection = { selection, thread, id: preview.id };
    snapshotImage.src = `data:image/png;base64,${preview.png}`;
    snapshotStatus.textContent = '';
    snapshotDialog.showModal();
  } catch (error) {
    if (selection === composerSelection) changeAttachments(selection, { error: String(error) });
  } finally {
    snapshotOpen.disabled = false;
    attachmentPickerOpen = false;
  }
}

async function saveSnapshot(event) {
  const snapshot = snapshotSelection;
  if (!event.isTrusted || !snapshot || snapshot.selection !== composerSelection || snapshotSave.disabled) return;
  snapshotSave.disabled = true;
  snapshotStatus.textContent = '';
  try {
    const attachment = await window.__TAURI_INTERNALS__.invoke('workbench_save_snapshot', {
      thread: snapshot.thread, id: snapshot.id, discard: false,
    });
    if (attachment && snapshot === snapshotSelection && snapshot.selection === composerSelection) {
      changeAttachments(snapshot.selection, { files: [attachment] });
      snapshotSelection = undefined;
      snapshotDialog.close();
    }
  } catch (error) {
    if (snapshot === snapshotSelection) snapshotStatus.textContent = String(error);
  } finally {
    snapshotSave.disabled = false;
  }
}

function discardSnapshot(snapshot) {
  if (!snapshot) return;
  void window.__TAURI_INTERNALS__.invoke('workbench_save_snapshot', {
    thread: snapshot.thread, id: snapshot.id, discard: true,
  }).catch(() => {});
}

async function importConversationAttachments(event) {
  const data = event.clipboardData ?? event.dataTransfer;
  if (!event.isTrusted || !data) return;
  let files = Array.from(data.files || []);
  if (!files.length) {
    files = Array.from(data.items || []).filter(item => item.kind === 'file')
      .map(item => item.getAsFile()).filter(Boolean);
  }
  if (!files.length) return;
  event.preventDefault();
  if (attachmentTools.disabled || !composerThread) return;
  const selection = composerSelection;
  const thread = composerThread;
  const bridge = window.__TAURI_INTERNALS__;
  if (!bridge) {
    changeAttachments(selection, { error: '浏览器入口请使用「文件和图片」选择附件。' });
    return;
  }
  if (attachmentPickerOpen || attachmentList.children.length + files.length > 16) {
    changeAttachments(selection, { error: attachmentPickerOpen ? '请等本批附件处理完成。' : '一条消息最多可附加 16 项。' });
    return;
  }

  attachmentPickerOpen = true;
  const imported = [];
  const stillCurrent = () => selection === composerSelection && thread === composerThread;
  try {
    await workspaceSelection;
    for (const file of files) {
      if (!stillCurrent()) return;
      if (!file.size || file.size > 25 * 1024 * 1024) {
        throw new Error('文件为空或超过 25 MiB，请用文件选择入口。');
      }
      const bytes = await file.arrayBuffer();
      if (!stillCurrent()) return;
      imported.push(await bridge.invoke('workbench_import_clipboard_attachment', bytes, { headers: {
        'X-Workbench-Thread': thread,
        'X-Workbench-Attachment-Name': encodeURIComponent(file.name || '导入文件'),
        'X-Workbench-Attachment-Type': file.type,
      } }));
    }
    if (stillCurrent()) changeAttachments(selection, { files: imported });
  } catch (error) {
    if (stillCurrent()) {
      if (imported.length) changeAttachments(selection, { files: imported });
      changeAttachments(selection, { error: error instanceof Error ? error.message : String(error) });
    }
  } finally {
    attachmentPickerOpen = false;
  }
}

function filterTrendAccounts() {
  if (!feedbackTrendAccount) return;
  const platform = document.getElementById('feedback-trend-platform').value;
  for (const option of feedbackTrendAccount.options) {
    option.hidden = !!option.dataset.trendPlatform && option.dataset.trendPlatform !== platform;
    option.disabled = option.hidden;
  }
  if (feedbackTrendAccount.selectedOptions[0]?.disabled) feedbackTrendAccount.value = '';
}

function filterHistory() {
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  if (historyRange.value === 'week') start.setDate(start.getDate() - (start.getDay() + 6) % 7);
  const since = historyRange.value === 'all' ? 0 : start.getTime();
  transfer(JSON.stringify({ tool: historyTools.value, since }), (ptr, len) => wasm.filter_history(ptr, len));
}

function visualSettings(form) {
  const data = new FormData(form);
  const settings = Object.fromEntries(data);
  settings.dimensions = Object.fromEntries([...form.querySelectorAll('[data-visual-dimension]')]
    .map(field => [field.dataset.visualDimension, field.value]));
  return settings;
}

function knowledgeAction(kind, value = '', fragment = '') {
  const send = () => transfer(JSON.stringify({ kind, value, fragment }), (ptr, len) => wasm.knowledge_action(ptr, len));
  if (['file', 'wiki', 'book', 'root', 'revoke'].includes(kind)) afterKnowledgeReading(send);
  else send();
}

function flushKnowledgeReading() {
  clearTimeout(knowledgeReadingTimer);
  if (pendingReadingOffset === undefined) return;
  const offset = pendingReadingOffset;
  pendingReadingOffset = undefined;
  knowledgeAction('reading-position', String(offset));
}

function afterKnowledgeReading(next) {
  flushKnowledgeReading();
  if (wasm.knowledge_reading_busy()) knowledgeAfterReading = next;
  else next();
}

function annotateKnowledge(change) {
  if (!wasm.knowledge_annotation_busy()) {
    transfer(JSON.stringify({ kind: 'annotate', change }), (ptr, len) => wasm.knowledge_action(ptr, len));
  }
}

function scheduleKnowledgeAnnotations() {
  const article = knowledgeDocument.querySelector('.knowledge-text');
  if (!article) return;
  for (const mark of article.querySelectorAll('[data-knowledge-annotation]')) {
    mark.replaceWith(...mark.childNodes);
  }
  if (knowledgeDocument.querySelector('.knowledge-annotations')) {
    queueMicrotask(() => {
      if (knowledgeDocument.contains(article)) knowledgeAction('annotations', article.textContent ?? '');
    });
  }
}

function openKnowledgeAnnotation(change, note = '', color = 'yellow') {
  if (wasm.knowledge_annotation_busy() || knowledgeAnnotationDialog.open) return;
  knowledgeAnnotationChange = change;
  const form = knowledgeAnnotationDialog.querySelector('form');
  form.elements.namedItem('note').value = note;
  form.elements.namedItem('color').value = color;
  const status = form.querySelector('[data-knowledge-annotation-status]');
  status.textContent = '';
  status.hidden = true;
  knowledgeAnnotationDialog.showModal();
}

function paintKnowledgeAnnotations({ marks, missing }) {
  const article = knowledgeDocument.querySelector('.knowledge-text');
  if (!article) return;
  const unresolved = new Set(missing);
  for (const entry of knowledgeDocument.querySelectorAll('[data-annotation-entry]')) {
    const missing = unresolved.has(entry.dataset.annotationEntry);
    entry.querySelector('[data-annotation-missing]').hidden = !missing;
    entry.querySelector('[data-find-annotation]').disabled = missing;
  }
  for (const mark of marks) {
    const walker = document.createTreeWalker(article, NodeFilter.SHOW_TEXT);
    const spans = [];
    let offset = 0;
    while (walker.nextNode() && offset < mark.end) {
      const node = walker.currentNode;
      const start = Math.max(mark.start - offset, 0);
      const end = Math.min(mark.end - offset, node.length);
      if (end > start) spans.push({ node, start, end });
      offset += node.length;
    }
    for (const { node, start, end } of spans.reverse()) {
      const selection = document.createRange();
      selection.setStart(node, start);
      selection.setEnd(node, end);
      const highlight = document.createElement('mark');
      highlight.className = 'knowledge-mark';
      highlight.dataset.color = mark.color;
      highlight.dataset.knowledgeAnnotation = mark.id;
      highlight.title = mark.note || '荧光笔标注';
      selection.surroundContents(highlight);
    }
  }
}

function scheduleKnowledgeDraft() {
  clearTimeout(knowledgeDraftTimer);
  if (!knowledgeEditorDialog.open || knowledgeDraftComposing || !wasm.knowledge_draft_ready() || !wasm.knowledge_draft_dirty()
    || wasm.knowledge_edit_busy()) return;
  knowledgeDraftTimer = setTimeout(() => knowledgeAction('edit-draft-save'), 600);
}

function finishKnowledgeEdit(action) {
  clearTimeout(knowledgeDraftTimer);
  if (knowledgeDraftComposing) return;
  if (wasm.knowledge_draft_busy()) {
    knowledgeAfterDraft = action;
    return;
  }
  if (wasm.knowledge_edit_busy()) return;
  if (wasm.knowledge_draft_dirty() && wasm.knowledge_draft_ready()) {
    knowledgeAfterDraft = action;
    knowledgeAction('edit-draft-save');
    return;
  }
  knowledgeAfterDraft = undefined;
  if (action === 'close') {
    if (!wasm.knowledge_draft_dirty()) knowledgeEditorDialog.close();
  } else {
    const contents = knowledgeEditorDialog.querySelector('textarea[name="content"]');
    if (contents) knowledgeAction('edit-preview', contents.value);
  }
}

function focusKnowledgeHeading(section) {
  const normalize = value => value.toLowerCase().trim().replace(/[^\p{L}\p{N}\p{M}_\s-]/gu, '').replace(/\s+/g, '-');
  const headings = [...knowledgeDocument.querySelectorAll('[id^="knowledge-heading-"]')];
  const exact = headings.filter(heading => heading.textContent === section);
  const slug = normalize(section);
  const matches = exact.length || !slug ? exact : headings.filter(heading => normalize(heading.textContent) === slug);
  const heading = headings.find(heading => heading.id === section) ?? (matches.length === 1 ? matches[0] : null);
  const status = knowledgeDocument.querySelector('[data-knowledge-section-status]');
  if (status) {
    status.textContent = heading ? '' : '链接中的标题未能唯一定位，请从本页目录选择。';
    status.hidden = !!heading;
  }
  heading?.scrollIntoView({ block: 'start' });
}

function changePreviewPage(direction) {
  wasm.step_visual_preview(direction);
  const next = visualPreview.querySelector(`[data-preview-step="${direction}"]:not(:disabled)`)
    ?? visualPreview.querySelector('[data-preview-step]:not(:disabled)');
  next?.focus({ preventScroll: true });
}

function activateModule(module) {
  const settingsOpen = !settingsPage.hidden;
  if (!knowledgePage.hidden && module !== 'knowledge') flushKnowledgeReading();
  rongjingPage.hidden = module !== 'rongjing';
  videoPage.hidden = module !== 'video';
  visualPage.hidden = module !== 'visual';
  knowledgePage.hidden = module !== 'knowledge';
  publishingPage.hidden = module !== 'publishing';
  if (productsPage) productsPage.hidden = module !== 'products';
  if (mobilePage) mobilePage.hidden = module !== 'mobile';
  historyPage.hidden = module !== 'history';
  if (researchPage) researchPage.hidden = module !== 'research';
  skillsPage.hidden = module !== 'skills';
  settingsPage.hidden = module !== 'settings';
  const visualSubnav = document.getElementById('visual-subnav');
  if (visualSubnav && module !== 'visual') visualSubnav.hidden = true;
  const appShell = document.querySelector('.app-shell-v2');
  if (appShell) {
    appShell.dataset.visualChat = '';
    appShell.dataset.mobileChat = '';
    appShell.dataset.productsChat = '';
  }
  document.querySelector('.conversation-layout').hidden = module !== 'conversation';
  if (module !== 'conversation') {
    const inspector = document.getElementById('conversation-file-dialog');
    if (inspector && !inspector.hidden) {
      inspector.hidden = true;
      const toggle = document.getElementById('conversation-inspector-toggle');
      if (toggle) toggle.setAttribute('aria-expanded', 'false');
    }
  }
  for (const [button, name] of [[rongjingNav, 'rongjing'], [conversationNav, 'conversation'], [videoNav, 'video'], [visualNav, 'visual'], [publishingNav, 'publishing'], [productsNav, 'products'], [mobileNav,'mobile'], [researchNav, 'research'], [knowledgeNav, 'knowledge'], [historyNav, 'history'], [skillsNav, 'skills'], [settingsNav, 'settings']]) {
    if (!button) continue;
    const selected = module === name;
    button.classList.toggle('nav-current', selected);
    if (selected) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  }
  if (module === 'rongjing') wasm.open_rongjing();
  if (settingsOpen && module !== 'settings') {
    clearTimeout(githubBackupPoll);
    wasm.close_github_settings();
    wasm.close_wechat_import_status();
  }
  if (!settingsOpen && module === 'settings') {
    wasm.open_github_settings();
    wasm.load_wechat_import_status();
  }
  if (module === 'skills') {
    window.__workbenchOpenSkills?.();
  }
  if (module === 'visual') wasm.open_visual();
  if (module === 'knowledge') afterKnowledgeReading(() => wasm.open_knowledge());
  if (module === 'history') wasm.open_history();
  if (module === 'research') {
    if (researchPage?.dataset.researchSection === 'topics') wasm.open_research_topics(0);
    else if (researchPage?.dataset.researchSection === 'feedback') wasm.open_research_feedback();
    else wasm.open_research();
  }
  if (module === 'publishing') wasm.open_publishing();
  if (module === 'products') wasm.open_products();
  if (module === 'mobile') void refreshMobile?.();
  if (module === 'video') {
    if (!videoPage.querySelector('[data-shot-dirty]')) wasm.open_video();
  } else {
    videoPage.querySelectorAll('video, audio').forEach(media => media.pause());
  }
}

function bindMobileNotes() {
  if (!mobileNav || !mobilePage || !/Mac/i.test(navigator.platform || navigator.userAgent)) return;
  mobileNav.hidden = false;
  const get = id => document.getElementById('mobile-' + id);
  const notice = get('notice'), music = get('default-music'), notes = get('notes');
  const form = get('music-form');
  const task = get('task'), taskNote = get('task-note'), taskForm = get('task-form');
  const resume = get('task-resume'), inspect = get('task-review');
  const reviewPanel = get('review-panel'), reviewImage = get('review-image');
  const reviewChecked = get('review-checked'), approve = get('review-approve');
  let project = null;
  let busy = false;
  let roster = [];
  let watch = null;
  let proof = null;
  let imageLoaded = false;
  const handoffs = new Map();
  const picked = () => roster.find(note=>note.id === taskNote.value);
  function clearReview() {
    proof = null;
    imageLoaded = false;
    reviewChecked.checked = false;
    reviewPanel.hidden = true;
    reviewImage.removeAttribute('src');
    approve.disabled = true;
  }
  function syncTask() {
    const note = picked();
    task.hidden = !note;
    const emptyHero = document.getElementById('mobile-empty-hero');
    if (emptyHero) emptyHero.hidden = Boolean(note);
    const reviewable = ['content_verified','verified'].includes(note?.phase) && note.status !== 'running' && !note.cleanup;
    taskForm.hidden = !note || Boolean(note.runId);
    inspect.hidden = !reviewable;
    resume.hidden = !note?.runId || reviewable || ['running','verified','completed'].includes(note.status)
      || note.phase === 'verified' || Boolean(note.cleanup);
    if (!reviewable || (proof && proof.noteId !== note?.id)) clearReview();
    approve.disabled = busy || !proof || !imageLoaded || !reviewChecked.checked;
  }
  function loading(value) {
    busy = value;
    for (const control of mobilePage.querySelectorAll('button,input,select')) control.disabled = value;
    if (!value) syncTask();
  }
  async function api(path, options = {}) {
    const response = await fetch(path,{credentials:'same-origin',redirect:'error',cache:'no-store',...options});
    const data = await response.json();
    if (!response.ok) throw new Error(data.error ?? '抖音草稿请求未完成。');
    return data;
  }
  function setMusic(data) {
    music.replaceChildren();
    const list = Array.isArray(data?.music) ? data.music : [];
    const cardsHost = document.getElementById('mobile-music-cards');
    if (cardsHost) cardsHost.replaceChildren();
    for (const song of list) {
      const option = document.createElement('option');
      option.value = song.id;
      const meta = [song.artist, song.version, song.seconds && song.seconds + '秒'].filter(Boolean).join(' · ') || '未指定作者与版本';
      option.textContent = `${song.name} · ${meta}`;
      music.append(option);
      if (cardsHost) {
        const isDef = data.selectedMusicId === song.id;
        const card = document.createElement('div');
        card.className = `mobile-song-card${isDef ? ' is-default' : ''}`;
        const text = document.createElement('div');
        text.className = 'mobile-song-card__text';
        const strong = document.createElement('strong');
        strong.textContent = song.name || '未命名音乐';
        const small = document.createElement('small');
        small.textContent = meta;
        text.append(strong, small);
        const star = document.createElement('button');
        star.type = 'button';
        star.className = `mobile-song-card__star${isDef ? ' is-default' : ''}`;
        star.title = isDef ? '默认音乐' : '设为默认音乐';
        star.textContent = isDef ? '★' : '☆';
        star.addEventListener('click', () => {
          music.value = song.id;
          music.dispatchEvent(new Event('change', { bubbles: true }));
        });
        card.append(text, star);
        cardsHost.append(card);
      }
    }
    if (data?.selectedMusicId) music.value = data.selectedMusicId;
  }
  function render(data) {
    setMusic(data);
    notes.replaceChildren();
    const statuses = {queued:'待处理',running:'处理中',interrupted:'结果待查',failed:'需处理',
      content_verified:'待核对截图',verified:'草稿已验收',saved_unverified:'已保存，待验收',
      save_requested:'保存结果待查',completed:'已完成，原图已移入废纸篓'};
    const selected = taskNote.value;
    roster = data.notes;
    taskNote.replaceChildren();
    for (const note of roster) {
      const choice = document.createElement('option');
      choice.value = note.id;
      choice.textContent = note.name;
      taskNote.append(choice);
      const item = document.createElement('article');
      if (note.status !== 'completed' && note.previewUrl.startsWith('/api/mobile-douyin/notes/')) {
        const preview = document.createElement('img');
        preview.src = note.previewUrl;
        preview.alt = '封面';
        preview.width = 64;
        preview.loading = 'lazy';
        item.append(preview);
      }
      const label = document.createElement('p');
      const cleanupPending = ['requested','unknown'].includes(note.cleanup?.state) && note.status !== 'running';
      label.textContent = [note.name,note.images.length + ' 张',cleanupPending ? '草稿已验收，原图移动结果待核对' : (statuses[note.status] ?? '待核对'),
        note.actualMusic?.name,note.error].filter(Boolean).join(' · ');
      item.append(label);
      notes.append(item);
    }
    taskNote.value = roster.some(note=>note.id === selected) ? selected : roster[0]?.id ?? '';
    syncTask();
    clearTimeout(watch);
    if (roster.some(note=>note.status === 'running')) {
      watch = setTimeout(()=>{if (!mobilePage.hidden) void refreshMobile();},2200);
    }
  }
  async function readWorkspace() {
    const boot = await api('/api/bootstrap');
    project = boot.businessWorkspaces?.mobile?.id ?? null;
    if (!project) throw new Error('手机工作区尚未登记。');
    render(await api('/api/mobile-douyin/workspace?projectId=' + encodeURIComponent(project)));
  }
  async function perform(action) {
    if (busy) return;
    loading(true);
    notice.textContent = '';
    try { await action(); }
    catch (error) { notice.textContent = typeof error === 'string' ? error : error.message; }
    finally { loading(false); }
  }
  refreshMobile = () => perform(readWorkspace);
  mobileNav.addEventListener('click',()=>activateModule('mobile'));
  get('refresh').addEventListener('click',refreshMobile);
  async function selectNote(directory) {
    if (!project) return;
    await perform(async ()=>{
      const result=await window.__TAURI_INTERNALS__.invoke('workbench_pick_mobile_note',{project,directory});
      if (!result) return;
      await readWorkspace();
      notice.textContent='已登记「' + result.name + '」。';
    });
  }
  get('pick-images').addEventListener('click',()=>void selectNote(false));
  get('pick-folder').addEventListener('click',()=>void selectNote(true));
  async function saveMusic(body) {
    const result=await api('/api/mobile-douyin/music',{method:'PATCH',headers:{'Content-Type':'application/json'},
      body:JSON.stringify(body)});
    setMusic(result);
  }
  music.addEventListener('change',()=>void perform(async ()=>{
    try { await saveMusic({selectedMusicId:music.value}); }
    catch (error) { await readWorkspace(); throw error; }
  }));
  form.addEventListener('submit',event=>{
    event.preventDefault();
    const value=name=>form.querySelector('[name="'+name+'"]').value.trim();
    const add={name:value('name'),artist:value('artist'),version:value('version')};
    void perform(async ()=>{await saveMusic({add});form.reset();});
  });
  taskNote.addEventListener('change',()=>{clearReview();syncTask();});
  get('open-conversation').addEventListener('click',()=>{
    const note = picked();
    if (!project || !note) return;
    const runId = note.runId ?? null;
    const key = project + ':' + note.id + ':' + (runId ?? '');
    let handoff = handoffs.get(key);
    if (!handoff) {
      handoff = {requestId:crypto.randomUUID()};
      handoffs.set(key,handoff);
    }
    void perform(async()=>{
      if (handoff.threadId) {
        transfer(handoff.threadId,(ptr,len)=>wasm.open_thread(ptr,len));
      } else {
        const reply = await api('/api/mobile-douyin/conversations',{
          method:'POST',headers:{'Content-Type':'application/json'},
          body:JSON.stringify({projectId:project,noteId:note.id,runId,requestId:handoff.requestId})
        });
        if (reply.link?.projectId !== project || reply.link.historySource?.mobileDouyin?.noteId !== note.id
            || reply.link.historySource.mobileDouyin.runId !== runId
            || !transfer(JSON.stringify(reply),(ptr,len)=>wasm.open_mobile_conversation(ptr,len))) {
          throw new Error('抖音会话与本次笔记不符。');
        }
        handoff.threadId = reply.thread.id;
      }
      activateModule('conversation');
    });
  });
  async function sendTask(action, noteId, details = {}) {
    await api('/api/mobile-douyin/tasks/' + action,{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({projectId:project,noteId,...details})});
    await readWorkspace();
  }
  taskForm.addEventListener('submit',event=>{
    event.preventDefault();
    const note = picked();
    if (!project || !note || note.runId) return;
    const field = name => taskForm.querySelector('[name="' + name + '"]').value.trim();
    const tags = field('tags').split(/\s+/).filter(Boolean);
    void perform(()=>sendTask('start',note.id,{title:field('title'),coverText:field('coverText'),tags}));
  });
  resume.addEventListener('click',()=>{
    const note = picked();
    if (project && note?.runId && !resume.hidden) void perform(()=>sendTask('resume',note.id));
  });
  inspect.addEventListener('click',()=>{
    const note = picked();
    if (!project || !note || inspect.hidden) return;
    void perform(async()=>{
      const review=await api('/api/mobile-douyin/notes/'+encodeURIComponent(note.id)+'/review?projectId='+encodeURIComponent(project));
      if (review.noteId !== note.id || review.runId !== note.runId
          || !review.screenshotUrl.startsWith('/api/mobile-douyin/notes/'+note.id+'/review-image?')) {
        throw new Error('截图回执与本次笔记不符。');
      }
      clearReview();
      proof=review;
      get('review-summary').textContent=[review.imageCount + ' 张',review.music?.name,review.music?.artist].filter(Boolean).join(' · ');
      reviewImage.src=review.screenshotUrl;
      reviewPanel.hidden=false;
    });
  });
  reviewImage.addEventListener('load',()=>{imageLoaded=Boolean(proof);syncTask();});
  reviewImage.addEventListener('error',()=>{clearReview();notice.textContent='本次验收截图读取失败。';});
  reviewChecked.addEventListener('change',syncTask);
  approve.addEventListener('click',()=>{
    const note = picked();
    if (!proof || !note || !imageLoaded || !reviewChecked.checked || proof.noteId !== note.id || proof.runId !== note.runId) return;
    const screenshotSha256=proof.screenshotSha256;
    void perform(async()=>{
      await sendTask('approve',note.id,{visualConfirmed:true,trashOriginals:true,screenshotSha256});
      clearReview();
    });
  });
}

function addVideoShot(form) {
  const list = form.querySelector('[data-shot-list]');
  if (list.childElementCount >= 500) return;
  const source = form.querySelector('[data-shot-template]').content;
  const shot = source.cloneNode(true).firstElementChild;
  shot.dataset.shotId = crypto.randomUUID();
  shot.querySelector('[data-shot-number]').textContent = `第 ${list.childElementCount + 1} 段`;
  list.append(shot);
  form.dataset.shotDirty = '';
  shot.querySelector('[name="narration"]').focus();
}

function saveVideoShots(form) {
  const shots = Array.from(form.querySelector('[data-shot-list]').children, row => {
    const fields = Object.fromEntries(['title', 'narration', 'imagePrompt', 'seconds', 'imageAssetId']
      .map(name => [name, row.querySelector(`[name="${name}"]`).value ?? '']));
    return { ...fields, id: row.dataset.shotId };
  });
  const body = JSON.stringify({ revision: Number(form.dataset.revision), shots });
  transfer(body, (ptr, len) => wasm.save_video_shots(ptr, len));
}

async function importVideo(form) {
  const file = form.querySelector('input[type="file"]').files?.[0];
  const captions = form.dataset.videoImport === 'captions';
  const { id, projectId, revision } = form.dataset;
  const role = form.querySelector('select[name="role"]')?.value;
  const image = role === 'image' || role === 'reference';
  const limit = (captions ? 1 : image ? 20 : 100) * 1024 * 1024;
  if (!file?.size || file.size > limit || (captions && !/\.srt$/i.test(file.name))) {
    document.getElementById('video-notice').textContent = captions
      ? '请选择有效的 SRT 字幕文件' : '请选择大小合适的图片或音频';
    return;
  }
  const ticket = transfer(JSON.stringify({ id, projectId }), (ptr, len) => wasm.begin_video_import(ptr, len, Number(captions)));
  if (!ticket) return;
  const path = `/api/videos/${id}/${captions ? 'captions' : 'assets'}`;
  if (captions) {
    try {
      const body = JSON.stringify({ projectId, revision: Number(revision), srt: await file.text() });
      request(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body }, ticket);
    } catch {
      deliver(ticket, 0, new ArrayBuffer(0));
    }
    return;
  }
  const body = new FormData();
  body.set('projectId', projectId);
  body.set('revision', revision);
  body.set('kind', image ? 'image' : 'audio');
  if (role === 'reference') body.set('reference', 'true');
  if (role === 'music') body.set('music', 'true');
  body.set('file', file);
  request(path, { method: 'POST', body }, ticket);
}

async function importRongjing(input) {
  const project = new FormData(rongjingForm).get('project');
  const files = [...input.files];
  input.value = '';
  if (!files.length || !project || !wasm.begin_rongjing_import()) return;
  const imported = [];
  let failures = 0;
  const eligible = files.filter(file => !(file.webkitRelativePath ?? '').split('/').some(part => part.startsWith('.') || part.startsWith('~$'))
    && !file.name.startsWith('.') && /\.(png|jpe?g|bmp|webp|tiff?)$/i.test(file.name));
  if (input.hasAttribute('webkitdirectory')) {
    const collator = new Intl.Collator('zh-CN', { numeric: true });
    eligible.sort((a, b) => collator.compare(a.webkitRelativePath, b.webkitRelativePath));
  }
  for (const file of eligible) {
    try {
      const path = `/api/projects/${encodeURIComponent(project)}/rongjing/sources`;
      const result = await fetch(path, { method: 'POST', credentials: 'same-origin', redirect: 'error',
        headers: { 'Content-Type': 'application/octet-stream' }, body: file });
      if (!result.ok) throw new Error('upload');
      const { sourceId } = await result.json();
      imported.push({ sourceId, name: file.name });
    } catch { failures++; }
  }
  const error = eligible.length === 0 ? '没有找到可导入的图片。' : failures ? `${failures} 张图片未能导入，请检查格式和大小。` : '';
  const group = input.hasAttribute('webkitdirectory') ? eligible[0]?.webkitRelativePath?.split('/')[0] : imported[0]?.name;
  if (imported.length) collageVariationKey = undefined;
  transfer(JSON.stringify({project, group, files: imported, error}), (ptr, len) => wasm.finish_rongjing_import(ptr, len));
  refreshCollagePreview();
  refreshCleanPreview();
}

async function importRongjingVideos(input) {
  const project = new FormData(rongjingForm).get('project');
  const files = [...input.files].filter(file => /\.(mp4|mov|m4v|avi|mkv|webm)$/i.test(file.name)
    && !(file.webkitRelativePath || file.name).split('/').some(part => part.startsWith('.') || part.startsWith('~$')));
  input.value = '';
  if (!project || !wasm.begin_rongjing_import()) return;
  if (input.hasAttribute('webkitdirectory')) {
    const order = new Intl.Collator('zh-CN', {numeric:true});
    files.sort((a,b) => order.compare(a.webkitRelativePath,b.webkitRelativePath));
  }
  const output = document.getElementById('rongjing-embed-video-sources');
  const imported = [], errors = [];
  for (const file of files) {
    if (new FormData(rongjingForm).get('project') !== project) break;
    output.textContent = '正在导入 ' + file.name;
    try {
      const query = new URLSearchParams({kind:'video',name:file.name});
      const reply = await fetch('/api/projects/' + encodeURIComponent(project) + '/rongjing/assets?' + query, {
        method:'POST', credentials:'same-origin', redirect:'error',
        headers:{'Content-Type':'application/octet-stream'}, body:file,
      });
      const asset = await reply.json();
      if (!reply.ok || asset.kind !== 'video' || !asset.assetId) throw new Error(asset.error || '视频导入失败');
      imported.push(asset);
    } catch (error) {
      errors.push(file.name + '：' + (error instanceof Error ? error.message : '视频导入失败'));
    }
  }
  const error = files.length ? errors.join('。') : '没有找到可导入的视频文件。';
  transfer(JSON.stringify({project,files:imported,error}), (ptr,len) => wasm.finish_rongjing_video_import(ptr,len));
}

let refreshCleanPreview = () => {};

function bindRongjingMusic() {
  const settings = document.getElementById('rongjing-page-video-settings');
  const mode = rongjingForm.elements.namedItem('pageMusicMode');
  const folder = document.getElementById('rongjing-music-choices');
  const tracks = document.getElementById('rongjing-music-tracks');
  const upload = document.getElementById('rongjing-music-upload');
  const player = document.getElementById('rongjing-music-player');
  const notice = document.getElementById('rongjing-music-notice');
  let loaded = false;
  let busy = false;
  function show() {
    folder.hidden = tracks.disabled = mode.value === 'none';
    const selected = tracks.value;
    player.hidden = folder.hidden || !/^[a-f0-9]{64}$/.test(selected);
    const source = player.hidden ? '' : '/api/rongjing/music/' + selected + '/content';
    if (source !== (player.getAttribute('src') || '')) {
      player.pause();
      if (source) player.src = source;
      else player.removeAttribute('src');
      player.load();
    }
  }
  function useLibrary(data) {
    if (!Array.isArray(data.tracks)) throw new Error('音乐库未返回曲目');
    const selected = new Set([...tracks.selectedOptions].map(option => option.value));
    tracks.replaceChildren(...data.tracks.filter(track => /^[a-f0-9]{64}$/.test(track.id))
      .map(track => new Option(track.name,track.id,false,selected.has(track.id))));
    loaded = true;
    show();
  }
  settings.addEventListener('toggle', async () => {
    if (!settings.open || loaded || busy) return;
    busy = upload.disabled = true;
    try {
      const reply = await fetch('/api/rongjing/music', {credentials:'same-origin',redirect:'error'});
      const data = await reply.json();
      if (!reply.ok) throw new Error(data.error || '音乐库无法读取');
      useLibrary(data);
    } catch (error) {
      notice.textContent = error instanceof Error ? error.message : '音乐库无法读取';
    } finally { busy = upload.disabled = false; }
  });
  mode.addEventListener('change', () => {
    tracks.multiple = mode.value === 'random';
    tracks.size = tracks.multiple ? 4 : 1;
    show();
  });
  tracks.addEventListener('change', show);
  upload.addEventListener('change', async () => {
    const files = [...upload.files];
    upload.value = '';
    const project = new FormData(rongjingForm).get('project');
    if (busy || !project || !files.length) return;
    busy = upload.disabled = true;
    let done = 0;
    const errors = [];
    try {
      for (const file of files) {
        if (new FormData(rongjingForm).get('project') !== project) break;
        notice.textContent = '正在导入 ' + file.name;
        try {
          const reply = await fetch('/api/projects/' + encodeURIComponent(project) + '/rongjing/music', {
            method:'POST', credentials:'same-origin', redirect:'error',
            headers:{'Content-Type':'application/octet-stream','X-Rongjing-Filename':encodeURIComponent(file.name)},body:file,
          });
          const data = await reply.json();
          if (!reply.ok) throw new Error(data.error || '导入失败');
          useLibrary(data);
          done++;
        } catch (error) {
          errors.push(file.name + '：' + (error instanceof Error ? error.message : '导入失败'));
        }
      }
      notice.textContent = [`已处理 ${done}/${files.length} 个文件`,...errors].join('。');
    } finally { busy = upload.disabled = false; }
  });
}

function bindCleanPreview() {
  const settings = document.getElementById('rongjing-clean-settings');
  const panel = document.getElementById('rongjing-clean-preview');
  const notice = document.getElementById('rongjing-clean-notice');
  const picker = document.getElementById('rongjing-clean-switch');
  const image = document.getElementById('rongjing-clean-image');
  let busy = false, pending, revision = 0, previewId, variant = 'processed';
  function show() {
    picker.hidden = image.hidden = !previewId;
    if (!previewId) {
      image.removeAttribute('src');
      return;
    }
    image.src = '/api/rongjing/previews/' + previewId + '?variant=' + variant;
    image.alt = variant === 'original' ? '去水印前的原图' : '去水印处理后';
    picker.querySelectorAll('[data-clean-variant]').forEach(button => {
      button.setAttribute('aria-pressed', String(button.dataset.cleanVariant === variant));
    });
  }
  async function request() {
    if (busy || !pending) return;
    const {project, sourceId, strength, token} = pending;
    pending = undefined;
    busy = true;
    try {
      const reply = await fetch('/api/projects/' + encodeURIComponent(project) + '/rongjing/preview-jobs', {
        method:'POST', credentials:'same-origin', redirect:'error', headers:{'Content-Type':'application/json'},
        body:JSON.stringify({kind:'dewatermark', source:{sourceId}, strength}),
      });
      const data = await reply.json();
      if (!reply.ok || data.status !== 'completed' || data.projectId !== project || !/^[a-f0-9-]{36}$/.test(data.previewId)) {
        throw new Error(data.error || '去水印预览未生成');
      }
      if (token !== revision) return;
      previewId = data.previewId;
      notice.textContent = '';
      show();
    } catch (error) {
      if (token === revision) notice.textContent = error instanceof Error ? error.message : '去水印预览未生成';
    } finally {
      busy = false;
      void request();
    }
  }
  refreshCleanPreview = () => {
    const token = ++revision;
    const fields = new FormData(rongjingForm);
    const project = fields.get('project'), sourceId = fields.get('cleanSource');
    previewId = pending = undefined;
    panel.hidden = !settings.open;
    show();
    if (!settings.open) return;
    if (!project || !sourceId) { notice.textContent = '请先选择图片。'; return; }
    notice.textContent = '正在生成预览…';
    pending = {project,sourceId,strength:fields.get('cleanStrength'),token};
    void request();
  };
  settings.addEventListener('toggle', refreshCleanPreview);
  settings.addEventListener('change', event => {
    if (event.target.name !== 'cleanFormat') refreshCleanPreview();
  });
  picker.addEventListener('click', event => {
    const button = event.target.closest('[data-clean-variant]');
    if (!button || !previewId) return;
    variant = button.dataset.cleanVariant;
    show();
  });
}

function bindRongjingBackgroundSettings() {
  const settings = document.getElementById('rongjing-ai-settings');
  const field = name => rongjingForm.elements.namedItem(name);
  const scenes = {
    教室场景:[['希沃白板','教室大屏','多媒体大屏'],['小学教室','中学教室','多媒体教室','教师办公室'],['自然光','柔光','冷白光']],
    台式机电脑:[['台式显示器','一体机屏幕','双屏桌面'],['教师办公桌','家里书桌','校园办公室','教研室'],['暖色灯光','自然光','冷白光']],
    笔记本室内:[['笔记本电脑','笔记本外接屏'],['家里书桌','教师办公桌','居家备课','宿舍'],['暖色灯光','自然光','偏暗氛围']],
    文档纸张:[['A4 竖版纸','A4 横版纸'],['木质桌面','暖光书桌','冷白办公桌','浅色桌面'],['自然光','柔光','冷白光']],
    自定义场景:[['屏幕区域','纸张区域'],['教师办公桌','家里书桌','校园办公室','木质桌面'],['暖色灯光','自然光','冷白光','柔光','偏暗氛围']],
  };
  const renderChipGroup = (containerId, fieldName, list, selected) => {
    const box = document.getElementById(containerId);
    if (!box) return;
    box.replaceChildren(...list.map((value, idx) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.dataset.aiVal = value;
      btn.textContent = value;
      if (list.length % 2 === 1 && idx === list.length - 1) btn.className = 'rj-chip-full';
      btn.setAttribute('aria-pressed', String(value === selected));
      return btn;
    }));
  };
  function fill(reset) {
    const target = field('aiTarget').value;
    const options = scenes[target] || scenes.自定义场景;
    const decor = target === '教室场景' ? ['学生背影','粉笔槽板擦','标语横幅','国旗','极简'] : ['有植物','有咖啡杯','有书本','有小摆件','极简'];
    ['devices','scenes','lights','decoration'].forEach((id,index) => {
      document.getElementById('rongjing-ai-' + id).replaceChildren(...[...options, decor][index].map(value => new Option(value,value)));
    });
    if (reset) {
      field('aiDevice').value = options[0]?.[0] || '';
      field('aiScene').value = options[1]?.[0] || '';
      field('aiLight').value = options[2]?.[0] || '';
      field('aiDecor').value = '';
      if (target === '笔记本室内') field('aiRatio').value = '3:4';
    } else {
      if (!field('aiDevice').value && options[0]?.[0]) field('aiDevice').value = options[0][0];
      if (!field('aiScene').value && options[1]?.[0]) field('aiScene').value = options[1][0];
      if (!field('aiLight').value && options[2]?.[0]) field('aiLight').value = options[2][0];
    }
    renderChipGroup('rj-ai-chips-device', 'aiDevice', options[0] || [], field('aiDevice').value);
    renderChipGroup('rj-ai-chips-scene', 'aiScene', options[1] || [], field('aiScene').value);
    renderChipGroup('rj-ai-chips-light', 'aiLight', options[2] || [], field('aiLight').value);
  }
  const chipsContainer = document.getElementById('rj-ai-chips-container');
  chipsContainer?.addEventListener('click', event => {
    const btn = event.target.closest('button[data-ai-val]');
    const group = btn?.closest('[data-ai-field]');
    if (!btn || !group) return;
    const fname = group.dataset.aiField;
    const val = btn.dataset.aiVal;
    const input = field(fname);
    if (input) input.value = val;
    for (const item of group.querySelectorAll('button[data-ai-val]')) {
      item.setAttribute('aria-pressed', String(item === btn));
    }
    if (fname === 'aiTarget') fill(true);
  });
  settings.addEventListener('change', event => {
    if (event.target.name === 'aiTarget') fill(true);
  });
  fill(false);
}

const collageTemplateFields = {
  name:'collageName', layout:'collageLayout', rows:'collageRows', cols:'collageCols', gap:'collageGap',
  padding:'collagePadding', backgroundColor:'collageColor', cellAspectRatio:'collageRatio',
  outputWidth:'collageWidth', outputHeight:'collageHeight', outputCount:'collageCount',
};

function collageFormTemplate(fields) {
  return Object.fromEntries(Object.entries(collageTemplateFields).map(([key, field]) => {
    const value = String(fields.get(field) ?? '').trim();
    return [key, ['name','layout','backgroundColor'].includes(key) ? value : value ? Number(value) : null];
  }));
}

const teacherCollage = '教师课件双页封面';
let lastCollageTextLayer;
let collageVariationKey;

function collageTextLayer(fields, template) {
  const text = String(fields.get('collageText') ?? '').trim();
  if (!text) return null;
  const width = template.outputWidth;
  const size = Number(fields.get('collageTextSize'));
  const color = String(fields.get('collageTextColor') ?? '#ffffff');
  const teacher = template.name === teacherCollage;
  if (!Number.isInteger(width) || width < 100 || width > 8000) throw new Error('请填写有效的拼图宽度');
  if (!teacher && (!Number.isInteger(size) || size < 12 || size > 160)) throw new Error('拼图字号须在 12 到 160 之间');
  const key = JSON.stringify([text,width,size,color,teacher]);
  if (lastCollageTextLayer?.key === key) return lastCollageTextLayer.png;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('当前工作台无法绘制拼图文字');
  const height = value => {
    if (value > 8192 || value * width > 12000000) throw new Error('拼图文字过大，请减小字号或减少行数');
    canvas.height = value;
    context.textAlign = 'center';
    context.textBaseline = 'middle';
  };
  if (teacher) {
    const lines = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    if (lines.length > 2) throw new Error('教师双页封面最多两行文字');
    height(Math.ceil(width * 0.14 + 320));
    context.translate(width / 2, canvas.height / 2);
    context.rotate(-8 * Math.PI / 180);
    lines.forEach((line, index) => {
      let fontSize = index === 0 ? 108 : 92;
      const setFont = () => { context.font = `900 ${fontSize}px "Songti SC", "Source Han Serif SC", "Noto Serif CJK SC", SimSun, serif`; };
      setFont();
      const allowedWidth = width * 0.88;
      if (context.measureText(line).width + 65 > allowedWidth) {
        fontSize *= allowedWidth / (context.measureText(line).width + 65);
        setFont();
      }
      const strip = context.measureText(line).width + 65;
      const y = index === 0 ? -92 : 64;
      context.fillStyle = '#ffff00';
      context.fillRect(-strip / 2, y - fontSize * 0.58, strip, fontSize * 1.16);
      context.fillStyle = '#080808';
      context.fillText(line, 0, y);
    });
  } else {
    const font = `600 ${size}px "PingFang SC", "Microsoft YaHei", sans-serif`;
    context.font = font;
    const lines = [];
    for (const paragraph of text.split(/\r?\n/)) {
      let line = '';
      for (const character of paragraph) {
        if (line && context.measureText(line + character).width > width * 0.88) {
          lines.push(line);
          line = '';
        }
        line += character;
      }
      lines.push(line);
    }
    const lineHeight = size * 1.4;
    height(Math.ceil(lines.length * lineHeight));
    context.font = font;
    context.lineJoin = 'round';
    context.lineWidth = Math.max(2, size * 0.08);
    context.strokeStyle = 'rgba(0,0,0,.65)';
    context.fillStyle = color;
    lines.forEach((line,index) => {
      const y = (index + 0.5) * lineHeight;
      context.strokeText(line, width / 2, y);
      context.fillText(line, width / 2, y);
    });
  }
  const png = canvas.toDataURL('image/png').split(',')[1];
  if (!png || png.length > 1500000) throw new Error('拼图文字图层过大，请减小字号或精简文字');
  lastCollageTextLayer = {key,png};
  return png;
}

function collageFormInput(fields) {
  const template = collageFormTemplate(fields);
  const input = {...Object.fromEntries(fields), collageTemplate:template, variationKey:collageVariationKey ??= crypto.randomUUID()};
  try { input.collageTextLayer = collageTextLayer(fields, template); }
  catch (error) { input.collageTextError = error instanceof Error ? error.message : '拼图文字绘制失败'; }
  return input;
}

function refreshCollagePreview(keepPage = false) {
  const open = document.getElementById('rongjing-collage-settings').open;
  const fields = new FormData(rongjingForm);
  const background = fields.get('collageBackground');
  document.getElementById('rongjing-collage-background-choice').hidden = background !== 'image';
  document.getElementById('rongjing-collage-blur').hidden = background === 'color';
  document.getElementById('rongjing-collage-background-notice').hidden = background !== 'image';
  document.getElementById('rongjing-collage-panel').hidden = !open;
  const data = open ? {...collageFormInput(fields), keepPage:keepPage === true} : null;
  transfer(JSON.stringify(data), (ptr, len) => wasm.preview_rongjing_collage(ptr, len));
}

function bindDocumentStop(button) {
  const label = button.textContent;
  let active;
  button.addEventListener('click', async () => {
    const runId = active;
    if (!runId || button.disabled) return;
    button.disabled = true;
    button.textContent = '正在停止…';
    try {
      if (await window.__TAURI_INTERNALS__.invoke('workbench_stop_document_run', { runId })) return;
    } catch {
      if (runId !== active) return;
    }
    if (runId === active) {
      button.textContent = '重试停止';
      button.disabled = false;
    }
  });
  return {
    begin() {
      active = crypto.randomUUID();
      button.textContent = label;
      button.hidden = button.disabled = false;
      return active;
    },
    finish() {
      active = undefined;
      button.hidden = button.disabled = true;
    },
  };
}

function bindCollageSources() {
  const panel = document.getElementById('rongjing-collage-panel');
  const list = document.getElementById('rongjing-collage-sources');
  const importPpt = document.getElementById('rongjing-collage-import-ppt');
  const pptStop = bindDocumentStop(document.getElementById('rongjing-collage-stop-ppt'));
  importPpt.addEventListener('click', async () => {
    const project = new FormData(rongjingForm).get('project');
    if (!project || !wasm.begin_rongjing_import()) return;
    importPpt.disabled = true;
    const runId = pptStop.begin();
    let selected = { project, files: [] };
    try {
      const result = await window.__TAURI_INTERNALS__.invoke('workbench_import_rongjing_presentation', { project, runId });
      if (result?.project === project && result.files.length) {
        selected = result;
        collageVariationKey = undefined;
      } else if (result?.cancelled) {
        selected.error = 'PPT 导入已停止。';
      }
    } catch (error) {
      selected.error = typeof error === 'string' ? error : 'PPT 导入失败';
    } finally {
      pptStop.finish();
      importPpt.disabled = false;
      transfer(JSON.stringify(selected), (ptr, len) => wasm.finish_rongjing_import(ptr, len));
      refreshCollagePreview();
      refreshCleanPreview();
    }
  });
  let dragged;
  function edit(action, control) {
    const scroll = list.scrollLeft;
    transfer(JSON.stringify(action), (ptr, len) => wasm.edit_rongjing_collage_sources(ptr, len));
    list.scrollLeft = scroll;
    if (control && list.contains(control) === false) {
      const next = list.querySelector(`[data-collage-action="${action.action}"][data-collage-index="${action.index}"]${action.step ? `[data-step="${action.step}"]` : ''}`);
      if (next && !next.disabled) next.focus({preventScroll:true});
    }
    refreshCollagePreview(true);
  }
  panel.addEventListener('click', event => {
    const control = event.target.closest('button[data-collage-action]');
    if (!control || control.disabled) return;
    const {collageAction, collageIndex, step} = control.dataset;
    edit({action:collageAction, index:Number(collageIndex), step:step ? Number(step) : null}, control);
  });
  list.addEventListener('change', event => {
    const control = event.target.closest('input[data-collage-action="include"]');
    if (control) edit({action:'include', index:Number(control.dataset.collageIndex), included:control.checked}, control);
  });
  list.addEventListener('dragstart', event => {
    const tile = event.target.closest('[data-collage-tile]');
    if (!tile) return;
    dragged = Number(tile.dataset.collageTile);
    event.dataTransfer.setData('text/plain', String(dragged));
    event.dataTransfer.effectAllowed = 'move';
  });
  list.addEventListener('dragend', () => { dragged = undefined; });
  list.addEventListener('dragover', event => {
    if (dragged !== undefined && event.target.closest('[data-collage-tile]')) {
      event.preventDefault();
      event.dataTransfer.dropEffect = 'move';
    }
  });
  list.addEventListener('drop', event => {
    const tile = event.target.closest('[data-collage-tile]');
    if (dragged === undefined || !tile) return;
    event.preventDefault();
    const index = dragged, target = Number(tile.dataset.collageTile);
    dragged = undefined;
    if (index !== target) edit({action:'move',index,target});
  });
  list.addEventListener('wheel', event => {
    const max = list.scrollWidth - list.clientWidth;
    if (max <= 0 || Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
    const distance = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? list.clientWidth : 1);
    const next = Math.max(0, Math.min(max, list.scrollLeft + distance));
    if (next === list.scrollLeft) return;
    event.preventDefault();
    list.scrollLeft = next;
  }, {passive:false});
}

function bindCollageTexts(details) {
  const select = document.getElementById('rongjing-collage-saved-text');
  const save = document.getElementById('rongjing-collage-save-text');
  const field = rongjingForm.elements.namedItem('collageText');
  const notice = document.getElementById('rongjing-collage-text-notice');
  let saved = [], loaded = false, busy = false, previewTimer;
  async function requestTexts(texts) {
    if (busy) return;
    busy = true;
    save.disabled = true;
    try {
      const result = await fetch('/api/rongjing/common-texts', {method:texts ? 'PUT' : 'GET', credentials:'same-origin',
        redirect:'error', headers:{'Content-Type':'application/json'}, body:texts ? JSON.stringify({texts}) : undefined});
      const data = await result.json();
      if (!result.ok || !Array.isArray(data.texts)) throw new Error(data.error || '常用文字读取失败');
      saved = data.texts;
      select.replaceChildren(new Option('选择文字',''), ...saved.map(text => new Option(text,text)));
      loaded = true;
      notice.textContent = texts ? '已保存为常用文字' : '';
    } catch (error) {
      notice.textContent = error instanceof Error ? error.message : '常用文字操作失败';
    } finally {
      busy = false;
      save.disabled = false;
    }
  }
  details.addEventListener('toggle', () => { if (details.open && !loaded) void requestTexts(); });
  select.addEventListener('change', () => {
    if (select.value) field.value = select.value;
  });
  save.addEventListener('click', async () => {
    const text = field.value.trim();
    if (busy || !text) return;
    if (!loaded) await requestTexts();
    if (!loaded || busy) return;
    const next = [text, ...saved.filter(value => value !== text)];
    if (next.length > 20) { notice.textContent = '常用文字已保存二十条'; return; }
    await requestTexts(next);
  });
  field.addEventListener('input', () => {
    clearTimeout(previewTimer);
    previewTimer = setTimeout(refreshCollagePreview, 180);
  });
  field.addEventListener('change', () => clearTimeout(previewTimer));
}

function bindCollageTemplates(details) {
  const select = document.getElementById('rongjing-collage-template');
  const save = document.getElementById('rongjing-collage-template-save');
  const trash = document.getElementById('rongjing-collage-template-trash');
  const dialog = document.getElementById('rongjing-collage-template-dialog');
  const notice = document.getElementById('rongjing-collage-template-notice');
  const builtin = {name:teacherCollage, layout:'grid', rows:2, cols:1, gap:4, padding:0,
    backgroundColor:'#ffffff', cellAspectRatio:0, outputWidth:1920, outputHeight:2560, outputCount:1};
  let templates = new Map(), loading = false, loaded = false;
  const buttons = () => {
    select.disabled = save.disabled = loading;
    trash.disabled = loading || !templates.has(select.value);
  };
  async function api(suffix = '', method = 'GET', input) {
    const result = await fetch('/api/rongjing/collage-templates' + suffix,
      {method, credentials:'same-origin', redirect:'error', headers:{'Content-Type':'application/json'},
        body:input === undefined ? undefined : JSON.stringify(input)});
    const data = await result.json();
    if (!result.ok) throw new Error(data.error || '拼图模板操作失败');
    return data;
  }
  async function reload(keep = select.value) {
    const {templates: records} = await api();
    if (!Array.isArray(records)) throw new Error('未读到拼图模板');
    templates = new Map(records.map(template => [template.key ?? template.name, template]));
    select.replaceChildren(new Option('当前设置',''), new Option(builtin.name,builtin.name));
    for (const [key,template] of templates) {
      if (key !== builtin.name) select.add(new Option(template.name,key));
    }
    select.value = (templates.has(keep) || keep === builtin.name) ? keep : '';
    loaded = true;
  }
  async function perform(action) {
    if (loading) return;
    loading = true;
    buttons();
    try { await action(); }
    catch (error) { notice.textContent = error instanceof Error ? error.message : '拼图模板操作失败'; }
    finally { loading = false; buttons(); }
  }
  details.addEventListener('toggle', () => {
    if (details.open && !loaded) void perform(async () => { await reload(); notice.textContent = ''; });
  });
  document.addEventListener('rongjing-restored',()=>{
    loaded=false;
    if(details.open)void perform(async()=>{await reload();notice.textContent='';});
  });
  select.addEventListener('change', () => {
    const template = templates.get(select.value) ?? (select.value === builtin.name ? builtin : null);
    if (template) for (const [key, field] of Object.entries(collageTemplateFields)) {
      rongjingForm.elements.namedItem(field).value = template[key] ?? 0;
    }
    const letters = rongjingForm.elements.namedItem('collageText');
    if (template?.name === teacherCollage && !letters.value.trim()) {
      letters.value = '语文《课文名》\n课件PPT＋教学设计＋逐字稿';
    }
    buttons();
  });
  save.addEventListener('click', () => void perform(async () => {
    const template = collageFormTemplate(new FormData(rongjingForm));
    if (!template.name) throw new Error('请填写模板名称');
    const original=templates.get(select.value);
    const key=original?.name===template.name ? select.value : template.name;
    await api('/' + encodeURIComponent(key), 'PUT', {template});
    await reload(key);
    notice.textContent = '模板已保存';
  }));
  trash.addEventListener('click', () => {
    if (!templates.has(select.value) || dialog.open) return;
    dialog.dataset.template = select.value;
    dialog.returnValue = '';
    document.getElementById('rongjing-collage-template-dialog-message').textContent = '将「' + templates.get(select.value).name + '」移入回收区。';
    dialog.showModal();
  });
  dialog.addEventListener('close', () => {
    const name = dialog.dataset.template;
    delete dialog.dataset.template;
    if (!name || dialog.returnValue !== 'confirm') return;
    void perform(async () => {
      await api('/' + encodeURIComponent(name) + '/trash', 'POST', {confirm:true, expectedKey:name});
      await reload('');
      notice.textContent = '模板已移入回收区';
    });
  });
}

function bindYixiaoerSettings() {
  const dialog = document.getElementById('yixiaoer-settings-dialog');
  const fields = document.getElementById('yixiaoer-settings-fields');
  const entry = document.getElementById('yixiaoer-settings-entry');
  const check = document.getElementById('yixiaoer-check-connection');
  const close = document.getElementById('yixiaoer-settings-close');
  const retry = document.getElementById('yixiaoer-settings-retry');
  const restore = document.getElementById('yixiaoer-settings-restore');
  const feedback = document.getElementById('yixiaoer-settings-notice');
  const keyStatus = document.getElementById('yixiaoer-key-status');
  const key = entry.querySelector('[name="input"]');
  const team = fields.querySelector('[name="teamId"]');
  const client = fields.querySelector('[name="clientId"]');
  let project, busy = false, loaded = false;
  const controls = () => {
    close.disabled = busy;
    retry.disabled = busy;
    check.disabled = fields.querySelector('fieldset').disabled =
      entry.querySelector('fieldset').disabled = busy || !loaded;
    retry.hidden = busy || loaded;
  };
  async function run(action, success) {
    if (busy || (!loaded && action.type !== 'read')) return false;
    busy = true;
    controls();
    try {
      const native = window.__TAURI_INTERNALS__;
      if (!native?.invoke) throw '请从桌面工作台配置蚁小二连接。';
      feedback.textContent = action.type === 'check' ? '正在检查团队连接…' : '';
      const data = await native.invoke('workbench_yixiaoer_settings', {project, action});
      if (action.type === 'read' || action.type === 'saveFields') {
        team.value = data.teamId ?? '';
        client.value = data.clientId ?? '';
      }
      if (action.type !== 'check') {
        keyStatus.textContent = ({ saved: '已保存', session: '仅本次使用', absent: '尚未配置', unreadable: '无法读取' })[data.entry] ?? '尚未取得状态';
        restore.hidden = data.entry !== 'session';
      }
      if (action.type === 'read') loaded = true;
      else if (action.type !== 'check') wasm.invalidate_yixiaoer_accounts();
      feedback.textContent = success;
      return true;
    } catch (error) {
      feedback.textContent = typeof error === 'string' ? error : '蚁小二连接操作未完成';
      return false;
    } finally {
      busy = false;
      controls();
    }
  }
  document.addEventListener('click', event => {
    const button = event.target.closest('[data-yixiaoer-settings]');
    if (!button || dialog.open || !button.dataset.yixiaoerSettings) return;
    project = button.dataset.yixiaoerSettings;
    loaded = false; fields.reset(); entry.reset(); restore.hidden = true; keyStatus.textContent = '';
    dialog.showModal();
    void run({ type: 'read' }, '');
  });
  fields.addEventListener('submit', event => {
    event.preventDefault();
    void run({ type: 'saveFields', teamId: team.value, clientId: client.value }, '编号已保存。');
  });
  entry.addEventListener('submit', async event => {
    event.preventDefault();
    const input = key.value;
    const remember = entry.querySelector('[name="remember"]').checked;
    if (!input.trim()) { feedback.textContent = '请填写蚁小二 API Key。'; return; }
    if (await run({ type: 'setKey', input, remember }, remember ? '连接已保存。' : '连接已应用于本次运行。')) key.value = '';
  });
  restore.addEventListener('click', async () => { if (await run({ type: 'restoreSaved' }, '已恢复保存的连接状态。')) key.value = ''; });
  check.addEventListener('click', () => void run({ type: 'check' }, '团队连接已通过检查。'));
  retry.addEventListener('click', () => void run({ type: 'read' }, ''));
  close.addEventListener('click', () => { if (!busy) dialog.close(); });
  dialog.addEventListener('cancel', event => { if (busy) event.preventDefault(); });
  dialog.addEventListener('close', () => { key.value = ''; });
}

function bindBitBrowserSettings() {
  const dialog = document.getElementById('bitbrowser-settings-dialog');
  const form = document.getElementById('bitbrowser-settings-form');
  const notice = document.getElementById('bitbrowser-settings-notice');
  const keyStatus = document.getElementById('bitbrowser-key-status');
  const binding = document.getElementById('bitbrowser-selected-binding');
  const check = document.getElementById('bitbrowser-check-window');
  const verify = document.getElementById('bitbrowser-verify-account');
  const list = document.getElementById('bitbrowser-list-windows');
  const details = document.getElementById('bitbrowser-window-list');
  const reload = document.getElementById('bitbrowser-settings-reload');
  const clear = document.getElementById('bitbrowser-settings-clear');
  const close = document.getElementById('bitbrowser-settings-close');
  const address = form.querySelector('[name="address"]');
  const key = form.querySelector('[name="apiKey"]');
  let project, revision, configured = false, busy = false;
  const controls = () => {
    const locked = busy || revision === undefined;
    form.querySelector('fieldset').disabled = binding.disabled = list.disabled = locked;
    check.disabled = verify.disabled = locked || !binding.value;
    clear.disabled = locked || !configured;
    close.disabled = reload.disabled = busy;
  };
  async function run(action) {
    if (busy) return;
    busy = true;
    controls();
    notice.textContent = '';
    try {
      const native = window.__TAURI_INTERNALS__;
      if (!native?.invoke) throw '请从桌面工作台配置比特浏览器。';
      const result = await native.invoke('workbench_bitbrowser_settings', {project, action});
      if (action.type === 'read' || action.type === 'save') {
        revision = result.revision;
        address.value = result.address;
        configured = result.apiKeyConfigured === true;
        key.value = '';
        keyStatus.textContent = configured ? '本次运行已配置' : '未配置密钥';
        details.hidden = true;
        binding.replaceChildren();
        for (const item of (result.bindings ?? []).filter(item => item.enabled)) {
          const option = document.createElement('option');
          option.value = item.id;
          option.textContent = item.name + ' · ' + item.profileId;
          binding.append(option);
        }
        notice.textContent = result.bindingsError ?? (action.type === 'save' ? '连接已应用于本次运行。' : '');
      } else if (action.type === 'listWindows') {
        const rows = details.querySelector('ul');
        rows.replaceChildren();
        for (const item of result.windows.slice(0,100)) {
          const row = document.createElement('li');
          row.textContent = '#' + item.seq + ' · ' + item.name + ' · ' + item.id;
          rows.append(row);
        }
        document.getElementById('bitbrowser-window-count').textContent = '已读取 ' + result.windows.length + ' 个窗口'
          + (result.windows.length > 100 ? '，下方显示前 100 个' : '');
        details.hidden = false;
        details.open = true;
      } else if (action.type === 'checkWindow') {
        notice.textContent = result.state === 'ready' ? '原窗口可连接，登录账号身份待核对。' : '本地接口未显示该窗口已打开。';
      } else if (action.type === 'verifyAccount' && result.state === 'account_verified') {
        const lifecycle = ({released:'本次启动的窗口已关闭。', retained:'窗口归属未确认，已保留。'})[result.windowLifecycle] ?? '';
        notice.textContent = '小红书登录账号与原发布绑定一致。' + lifecycle;
      }
    } catch (error) {
      notice.textContent = typeof error === 'string' ? error : '比特浏览器操作未完成。';
    } finally {
      busy = false;
      controls();
    }
  }
  document.addEventListener('click', event => {
    const button = event.target.closest('[data-bitbrowser-settings]');
    if (!button || dialog.open || !button.dataset.bitbrowserSettings) return;
    project = button.dataset.bitbrowserSettings;
    revision = undefined;
    configured = false;
    form.reset();
    keyStatus.textContent = '';
    binding.replaceChildren();
    details.hidden = true;
    dialog.showModal();
    void run({type:'read'});
  });
  form.addEventListener('submit', event => {
    event.preventDefault();
    if (revision === undefined) return;
    void run({type:'save', address:address.value, apiKey:key.value.trim() || null, clearKey:false, revision});
  });
  clear.addEventListener('click', () => void run({type:'save', address:address.value, apiKey:null, clearKey:true, revision}));
  reload.addEventListener('click', () => void run({type:'read'}));
  list.addEventListener('click', () => void run({type:'listWindows'}));
  binding.addEventListener('change', controls);
  check.addEventListener('click', () => void run({type:'checkWindow', bindingId:binding.value}));
  verify.addEventListener('click', () => void run({type:'verifyAccount', bindingId:binding.value}));
  close.addEventListener('click', () => { if (!busy) dialog.close(); });
  dialog.addEventListener('cancel', event => { if (busy) event.preventDefault(); });
  dialog.addEventListener('close', () => { key.value = ''; });
}

function bindPublishingScheduleSettings() {
  const dialog = document.getElementById('publishing-schedule-dialog');
  const form = document.getElementById('publishing-schedule-form');
  const periods = document.getElementById('publishing-schedule-periods');
  const template = document.getElementById('publishing-schedule-period');
  const notice = document.getElementById('publishing-schedule-notice');
  const add = document.getElementById('publishing-schedule-add');
  const reload = document.getElementById('publishing-schedule-reload');
  const close = document.getElementById('publishing-schedule-close');
  const master = form.querySelector('[name="isMasterPublisher"]');
  let project, revision, busy = false;
  const controls = () => {
    form.querySelector('fieldset').disabled = busy || !revision;
    add.disabled = busy || !revision || periods.children.length >= 24;
    reload.disabled = close.disabled = busy;
  };
  function appendPeriod(period) {
    const row = template.content.firstElementChild.cloneNode(true);
    for (const field of ['startTime', 'endTime', 'intervalMinutes']) {
      row.querySelector('[name="' + field + '"]').value = period[field];
    }
    periods.append(row);
  }
  async function run(action) {
    if (busy) return;
    busy = true;
    controls();
    notice.textContent = '';
    try {
      const native = window.__TAURI_INTERNALS__;
      if (!native?.invoke) throw '请从桌面工作台打开发布设置。';
      const data = await native.invoke('workbench_yixiaoer_settings', {project, action});
      if (typeof data.revision !== 'string' || !Array.isArray(data.schedule?.periods)) {
        throw '发布设置的回执无法读取。';
      }
      revision = data.revision;
      master.checked = data.schedule.isMasterPublisher === true;
      periods.replaceChildren();
      data.schedule.periods.forEach(appendPeriod);
      if (action.type === 'saveSchedule') notice.textContent = '发布设置已保存。';
    } catch (error) {
      notice.textContent = typeof error === 'string' ? error : '发布设置未能读取或保存。';
    } finally {
      busy = false;
      controls();
    }
  }
  document.addEventListener('click', event => {
    const button = event.target.closest('[data-publishing-schedule-settings]');
    if (!button || dialog.open || !button.dataset.publishingScheduleSettings) return;
    project = button.dataset.publishingScheduleSettings;
    revision = undefined;
    form.reset();
    periods.replaceChildren();
    controls();
    dialog.showModal();
    void run({type: 'readSchedule'});
  });
  add.addEventListener('click', () => {
    if (add.disabled) return;
    appendPeriod({startTime: '09:00', endTime: '18:00', intervalMinutes: 30});
    controls();
  });
  periods.addEventListener('click', event => {
    const button = event.target.closest('[data-remove-publishing-period]');
    if (!button || busy) return;
    button.closest('.publishing-schedule-period').remove();
    controls();
  });
  form.addEventListener('submit', event => {
    event.preventDefault();
    if (busy || !revision) return;
    const schedule = {
      isMasterPublisher: master.checked,
      periods: [...periods.children].map(row => ({
        startTime: row.querySelector('[name="startTime"]').value,
        endTime: row.querySelector('[name="endTime"]').value,
        intervalMinutes: Number(row.querySelector('[name="intervalMinutes"]').value),
      })),
    };
    void run({type: 'saveSchedule', expectedRevision: revision, schedule});
  });
  reload.addEventListener('click', () => void run({type: 'readSchedule'}));
  close.addEventListener('click', () => { if (!busy) dialog.close(); });
  dialog.addEventListener('cancel', event => { if (busy) event.preventDefault(); });
}

function bindFeishuSettings() {
  const dialog = document.getElementById('feishu-settings-dialog');
  const metadata = document.getElementById('feishu-settings-metadata');
  const entries = document.getElementById('feishu-settings-entries');
  const platform = document.getElementById('feishu-check-platform');
  const check = document.getElementById('feishu-check-connection');
  const retry = document.getElementById('feishu-settings-retry');
  const close = document.getElementById('feishu-settings-close');
  const notice = document.getElementById('feishu-settings-notice');
  let project;
  let busy = false;
  let loaded = false;
  const slots = [
    ['feishuAppSecret', '应用 App Secret', 8192],
    ['feishuAppToken', '默认 App Token', 160],
    ['xiaohongshuAppToken', '小红书 App Token', 160],
    ['douyinAppToken', '抖音 App Token', 160],
  ];
  const fieldNames = ['appId', 'tableId', 'wikiUrl', 'xiaohongshuTableId', 'douyinTableId'];
  const controls = new Map();

  const button = (label, action) => {
    const control = document.createElement('button');
    control.type = 'button';
    control.textContent = label;
    control.addEventListener('click', action);
    return control;
  };
  const show = (value, includeMetadata) => {
    if (includeMetadata) {
      for (const name of fieldNames) metadata.querySelector(`[name="${name}"]`).value = value[name] ?? '';
    }
    const labels = { saved: '已保存', session: '仅本次使用', absent: '尚未配置', unreadable: '无法读取' };
    for (const [slot, { state, restore }] of controls) {
      const status = value.entries?.[slot];
      state.textContent = labels[status] ?? '尚未取得状态';
      restore.hidden = status !== 'session';
    }
  };
  const run = async (action, success, includeMetadata = false) => {
    if (busy || (!loaded && action.type !== 'read')) return false;
    const native = window.__TAURI_INTERNALS__;
    if (!native?.invoke) {
      notice.textContent = '请在桌面工作台中配置飞书连接。';
      return false;
    }
    busy = true;
    close.disabled = check.disabled = platform.disabled = entries.disabled = true;
    metadata.querySelector('fieldset').disabled = true;
    notice.textContent = action.type === 'check' ? '正在检查飞书连接…' : '';
    try {
      const result = await native.invoke('workbench_feishu_settings', { project, action });
      if (action.type !== 'check') show(result, includeMetadata);
      if (action.type === 'read') loaded = true;
      notice.textContent = success;
      return true;
    } catch (error) {
      notice.textContent = typeof error === 'string' ? error : '飞书连接操作未完成';
      return false;
    } finally {
      busy = false;
      close.disabled = false;
      check.disabled = platform.disabled = entries.disabled = !loaded;
      metadata.querySelector('fieldset').disabled = !loaded;
      retry.hidden = loaded;
    }
  };
  for (const [slot, caption, limit] of slots) {
    const row = document.createElement('div');
    row.className = 'feishu-setting-entry';
    const label = document.createElement('label');
    const input = document.createElement('input');
    input.type = 'password';
    input.autocomplete = 'off';
    input.maxLength = limit;
    label.append(caption, input);
    const rememberLabel = document.createElement('label');
    const remember = document.createElement('input');
    remember.type = 'checkbox';
    remember.checked = true;
    rememberLabel.append(remember, '记住');
    const state = document.createElement('small');
    const restore = button('恢复已保存', async () => {
      if (await run({ type: 'restoreSaved', slot }, '已恢复保存的连接状态。')) {
        input.value = '';
        wasm.invalidate_feishu_publishing();
      }
    });
    restore.hidden = true;
    const save = button('保存', async () => {
      const inputText = input.value;
      if (!inputText.trim()) {
        notice.textContent = `请填写 ${caption}。`;
        return;
      }
      if (await run({ type: 'setEntry', slot, input: inputText, remember: remember.checked },
        remember.checked ? '连接已保存。' : '连接已应用于本次运行。')) {
        input.value = '';
        wasm.invalidate_feishu_publishing();
      }
    });
    row.append(label, rememberLabel, save, state, restore);
    entries.append(row);
    controls.set(slot, { input, state, restore });
  }
  document.addEventListener('click', event => {
    const button = event.target.closest('[data-feishu-settings]');
    if (!button || dialog.open || !button.dataset.feishuSettings) return;
    project = button.dataset.feishuSettings;
    loaded = false;
    metadata.reset();
    check.disabled = platform.disabled = entries.disabled = metadata.querySelector('fieldset').disabled = true;
    retry.hidden = true;
    show({ entries: {} }, false);
    platform.value = publishingPage.querySelector('[data-feishu-platform]')?.value === '1' ? 'douyin' : 'xiaohongshu';
    dialog.showModal();
    void run({ type: 'read' }, '', true);
  });
  metadata.addEventListener('submit', async event => {
    event.preventDefault();
    const fields = Object.fromEntries(new FormData(metadata));
    if (await run({ type: 'saveFields', fields }, '编号和链接已保存。', true)) wasm.invalidate_feishu_publishing();
  });
  check.addEventListener('click', () => void run({ type: 'check', platform: platform.value }, '飞书表格连接已通过检查。'));
  retry.addEventListener('click', () => void run({ type: 'read' }, '', true));
  close.addEventListener('click', () => { if (!busy) dialog.close(); });
  dialog.addEventListener('cancel', event => { if (busy) event.preventDefault(); });
  dialog.addEventListener('close', () => {
    for (const { input } of controls.values()) input.value = '';
  });
}

function bindProductUpload() {
  const form = document.getElementById('product-upload-form');
  const content = document.getElementById('products-content');
  if (!form || !content || !productsPage) return;
  const fields = document.getElementById('product-upload-fields');
  const accountLabel = document.getElementById('product-upload-account');
  const notice = document.getElementById('product-upload-notice');
  const retry = document.getElementById('product-upload-retry');
  const confirmation = document.getElementById('product-upload-confirmed');
  const select = document.getElementById('product-upload-draft');
  const submit = form.querySelector('[type="submit"]');
  const source = fields.querySelector('[name="sourcePath"]');
  const directory = fields.querySelector('[name="remoteDirectory"]');
  const base = '/api/xiaohongshu-products/drive/upload';
  let project = null;
  let account = null;
  let drafts = [];
  let busy = false;
  let epoch = 0;

  const displayedProject = () => content.querySelector('[data-product-file-upload]')?.dataset.productFileUpload;
  const current = version => version === epoch && project === displayedProject();
  const selected = () => drafts.find(draft => draft.draftId === select.value);
  const mismatch = () => {
    const expected = selected()?.expectedAccountId;
    return expected && expected !== account;
  };

  function updateControls() {
    fields.disabled = busy || !account;
    retry.disabled = busy;
    select.disabled = busy || !drafts.length;
    submit.disabled = Boolean(busy || !account || mismatch());
  }

  function drawDrafts() {
    const blank = document.createElement('option');
    blank.value = '';
    blank.textContent = '手动选择文件';
    select.replaceChildren(blank);
    for (const draft of drafts) {
      const row = document.createElement('option');
      row.value = draft.draftId;
      row.textContent = draft.filename + ' · ' + draft.remoteDirectory;
      select.append(row);
    }
    source.readOnly = directory.readOnly = false;
  }

  function reset(next = null) {
    epoch += 1;
    project = next;
    account = null;
    drafts = [];
    busy = false;
    form.reset();
    drawDrafts();
    accountLabel.textContent = notice.textContent = '';
    updateControls();
    form.hidden = !next;
  }

  async function get(suffix) {
    const response = await fetch(base + suffix + '?projectId=' + encodeURIComponent(project), {
      credentials:'same-origin',redirect:'error'
    });
    const result = await response.json();
    if (!response.ok || result.projectId !== project) {
      throw new Error(result.error ?? '未取得当前商品项目的上传信息。');
    }
    return result;
  }

  async function load() {
    if (!project || !current(epoch) || busy) return;
    const version = epoch;
    account = null;
    confirmation.checked = false;
    busy = true;
    updateControls();
    accountLabel.textContent = '';
    notice.textContent = '正在核对上传账号和会话草稿…';
    try {
      const [profile, offers] = await Promise.allSettled([get('/account'),get('/drafts')]);
      if (!current(version)) return;
      if (offers.status === 'fulfilled' && Array.isArray(offers.value.drafts)) {
        drafts = offers.value.drafts.filter(draft =>
          /^[0-9a-f-]{36}$/.test(draft.draftId ?? '') && typeof draft.filename === 'string'
          && typeof draft.sourcePath === 'string' && typeof draft.remoteDirectory === 'string');
      } else {
        drafts = [];
      }
      source.value = directory.value = '';
      drawDrafts();
      if (profile.status === 'rejected') throw profile.reason;
      if (!/^[0-9]{1,25}$/.test(profile.value.accountId ?? '')) {
        throw new Error('未取得可核对的上传账号。');
      }
      account = profile.value.accountId;
      accountLabel.textContent = '上传账号 ' + account;
      notice.textContent = offers.status === 'rejected' ? '会话草稿暂不可读取，可手动填写。' : '';
    } catch (error) {
      if (current(version)) notice.textContent = error?.message ?? '上传账号暂不可核对。';
    } finally {
      if (current(version)) {
        busy = false;
        updateControls();
      }
    }
  }

  const observer = new MutationObserver(() => {
    if (project && displayedProject() !== project) reset();
  });
  observer.observe(content,{childList:true,subtree:true});
  productsPage.addEventListener('click', event => {
    const opener = event.target.closest('[data-product-file-upload]');
    const next = opener?.dataset.productFileUpload;
    if (!next || next !== displayedProject()) return;
    if (project !== next) {
      reset(next);
      void load();
    } else if (!account) {
      void load();
    }
    form.hidden = false;
  });
  retry.addEventListener('click', () => void load());
  select.addEventListener('change', () => {
    const draft = selected();
    source.value = draft?.sourcePath ?? '';
    directory.value = draft?.remoteDirectory ?? '';
    source.readOnly = directory.readOnly = Boolean(draft);
    confirmation.checked = false;
    notice.textContent = mismatch() ? '原会话草稿的账号与当前上传账号不同。' :
      draft ? '草稿已锁定原文件和目录。' : '';
    updateControls();
  });
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (!current(epoch) || busy || !account || !confirmation.checked || mismatch()) return;
    const version = epoch;
    const draft = selected();
    const input = {projectId:project,expectedAccountId:account,confirmed:true};
    if (draft) input.draftId = draft.draftId;
    else Object.assign(input,{sourcePath:source.value,remoteDirectory:directory.value});
    busy = true;
    updateControls();
    notice.textContent = '正在传输并核对网盘结果…';
    try {
      const response = await fetch(base + (draft ? '/approve' : ''), {
        method:'POST',credentials:'same-origin',redirect:'error',headers:{'Content-Type':'application/json'},
        body:JSON.stringify(input)
      });
      const data = await response.json();
      if (!current(version)) return;
      if (!response.ok) throw new Error(data.error ?? '商品文件上传未完成。');
      if (data.accountId !== account) throw new Error('上传回执与原确认账号不一致，请核对。');
      if (data.status === 'uploaded') {
        notice.textContent = '网盘已确认文件 ' + data.remotePath;
        if (draft) {
          drafts = drafts.filter(entry => entry.draftId !== draft.draftId);
          drawDrafts();
          source.value = directory.value = '';
        }
      }
      else if (data.status === 'unknown') notice.textContent = '原提交结果待核对。重新确认同一文件与目标可回查原结果。';
      else notice.textContent = '尚未取得确认的网盘回执，请核对原记录。';
    } catch (error) {
      if (current(version)) notice.textContent = error.message ?? '上传回执暂未确认。';
    } finally {
      if (current(version)) {
        busy = false;
        confirmation.checked = false;
        updateControls();
      }
    }
  });
}


function bindProductDirectoryUpload() {
  const panel = document.getElementById('product-directory-upload');
  const content = document.getElementById('products-content');
  if (!panel || !content || !productsPage) return;
  const planForm = document.getElementById('product-directory-plan');
  const planFields = planForm.querySelector('fieldset');
  const statusForm = document.getElementById('product-directory-status');
  const accountView = document.getElementById('product-directory-account');
  const receiptView = document.getElementById('product-directory-receipt');
  const notice = document.getElementById('product-directory-notice');
  const confirmation = document.getElementById('product-directory-confirm');
  const confirmGroup = document.getElementById('product-directory-actions');
  const runButton = document.getElementById('product-directory-run');
  const recoverButton = document.getElementById('product-directory-recover');
  const base = '/api/xiaohongshu-products/drive/upload';
  let project = null;
  let account = null;
  let batch = null;
  let busy = false;
  let revision = 0;
  let refreshVersion = 0;

  const displayed = () => content.querySelector('[data-product-directory-upload]')?.dataset.productDirectoryUpload;
  const active = version => version === revision && project === displayed();
  const matchingAccount = () => account && batch?.accountId === account;

  function update() {
    planFields.disabled = busy || !account;
    confirmGroup.hidden = !batch;
    confirmation.disabled = busy || batch?.active || batch?.status !== 'planned' || !matchingAccount();
    runButton.disabled = confirmation.disabled || !confirmation.checked;
    recoverButton.disabled = busy || Boolean(batch?.active) || !matchingAccount() || !['running','needs_reconcile'].includes(batch?.status);
  }
  function render(result) {
    batch = result;
    statusForm.elements.namedItem('batchId').value = result.batchId;
    const summaries = {planned:'待确认',running:'上传中',needs_reconcile:'待回查',complete:'已确认'};
    const verified = Object.values(result.results ?? {}).filter(row => row.status === 'verified').length;
    receiptView.textContent = [
      result.active && result.status !== 'running' ? '正在回查' : summaries[result.status],result.sourcePath,result.remoteDirectory,
      result.fileCount + ' 个文件，' + result.directoryCount + ' 个目录',
      Number(result.totalBytes).toLocaleString('zh-CN') + ' 字节，已核对 ' + verified + ' 项'
    ].join(' · ');
    confirmation.checked = false;
    notice.textContent = result.error?.message ?? '';
    update();
  }

  async function accountLookup() {
    if (!project || busy || !active(revision)) return;
    const version = revision;
    busy = true;
    update();
    notice.textContent = '正在核对网盘资料授权账号…';
    try {
      const response = await fetch(base + '/directory-account?projectId=' + encodeURIComponent(project),{
        credentials:'same-origin',redirect:'error'
      });
      const result = await response.json();
      if (!active(version)) return;
      if (!response.ok || result.projectId !== project || !/^[0-9]{1,25}$/.test(result.accountId ?? '')) {
        throw new Error(result.error ?? '未取得原网盘账号。');
      }
      account = result.accountId;
      accountView.textContent = '资料授权账号 ' + account;
      notice.textContent = '';
    } catch (error) {
      if (active(version)) notice.textContent = error.message;
    } finally {
      if (active(version)) { busy = false;update(); }
    }
  }
  async function request(phase, fields, blocking) {
    if (!project || !active(revision) || (blocking && busy)) return;
    const version = revision;
    const turn = ++refreshVersion;
    if (blocking) { busy = true;update(); }
    const statuses = {plan:'正在扫描并计算源目录清单…',run:'正在传输，原批次进度可刷新。',recover:'正在只读回查原目标…'};
    if (statuses[phase]) notice.textContent = statuses[phase];
    try {
      const response = await fetch(base,{
        method:'POST',credentials:'same-origin',redirect:'error',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({mode:'directory',phase,projectId:project,...fields}),
      });
      const result = await response.json();
      if (!active(version) || (!blocking && turn !== refreshVersion)) return;
      if (!response.ok || result.projectId !== project || !/^[0-9a-f]{32}$/.test(result.batchId ?? '')
        || (fields.batchId && result.batchId !== fields.batchId)) {
        throw new Error(result.error ?? '未取得原目录批次回执。');
      }
      if (blocking) refreshVersion += 1;
      render(result);
    } catch (error) {
      if (active(version) && (blocking || turn === refreshVersion)) notice.textContent = error.message;
    } finally {
      if (blocking && active(version)) { busy = false;update(); }
    }
  }

  function reset(value = null) {
    revision += 1;
    project = value;
    account = batch = null;
    busy = false;
    planForm.reset();
    statusForm.reset();
    accountView.textContent = receiptView.textContent = notice.textContent = '';
    confirmation.checked = false;
    panel.hidden = !value;
    update();
  }
  new MutationObserver(() => {
    if (project && project !== displayed()) reset();
  }).observe(content,{childList:true,subtree:true});
  productsPage.addEventListener('click',event => {
    const next = event.target.closest('[data-product-directory-upload]')?.dataset.productDirectoryUpload;
    if (!next || next !== displayed()) return;
    if (project !== next) reset(next);
    panel.hidden = false;
    if (!account) void accountLookup();
  });
  document.getElementById('product-directory-check').addEventListener('click',() => void accountLookup());
  planForm.addEventListener('submit',event => {
    event.preventDefault();
    if (!account || busy) return;
    const sourcePath = planForm.elements.namedItem('sourcePath').value;
    const remoteDirectory = planForm.elements.namedItem('remoteDirectory').value;
    const explicit = planForm.elements.namedItem('approveExternal').checked;
    const fields = {sourcePath,remoteDirectory,accountId:account};
    if (explicit) Object.assign(fields,{approvedSourceRoot:sourcePath,confirmed:true});
    void request('plan',fields,true);
  });
  statusForm.addEventListener('submit',event => {
    event.preventDefault();
    const batchId = statusForm.elements.namedItem('batchId').value.trim();
    if (/^[0-9a-f]{32}$/.test(batchId) && (!busy || batch?.batchId === batchId)) {
      void request('status',{batchId},false);
    }
  });
  confirmation.addEventListener('change',update);
  runButton.addEventListener('click',() => {
    if (!runButton.disabled && batch) void request('run',{batchId:batch.batchId,
      manifestSha256:batch.manifestSha256,confirmed:true},true);
  });
  recoverButton.addEventListener('click',() => {
    if (!recoverButton.disabled && batch) void request('recover',{batchId:batch.batchId,
      manifestSha256:batch.manifestSha256},true);
  });
}


function bindProductShare() {
  const panel = document.getElementById('product-share-panel');
  const content = document.getElementById('products-content');
  if (!panel || !content || !productsPage) return;
  const select = document.getElementById('product-share-select');
  const facts = document.getElementById('product-share-facts');
  const notice = document.getElementById('product-share-notice');
  const approve = document.getElementById('product-share-approve');
  const reconcile = document.getElementById('product-share-reconcile');
  const confirm = document.getElementById('product-share-confirm');
  const outcome = document.getElementById('product-share-outcome');
  const evidence = document.getElementById('product-share-found');
  const foundLink = document.getElementById('product-share-found-url');
  const foundCode = document.getElementById('product-share-found-code');
  const result = document.getElementById('product-share-result');
  const statusLabel = {planned:'待确认',submitting:'待回查',unknown:'待回查',responded:'已有回执',retry_allowed:'待重新确认'};
  let project = null;
  let epoch = 0;
  let busy = false;
  let share = null;
  const displayed = () => content.querySelector('[data-product-share]')?.dataset.productShare;
  const active = version => version === epoch && project === displayed();

  function display(data) {
    share = data;
    facts.replaceChildren();
    result.textContent = '';
    confirm.checked = false;
    approve.hidden = !['planned','retry_allowed'].includes(share?.status);
    reconcile.hidden = share?.status !== 'unknown';
    if (!share) return;
    const line = document.createElement('p');
    const period = share.period === 0 ? '永久分享' : share.period + ' 天';
    line.textContent = [statusLabel[share.status], '账号 ' + share.accountId, period, '提取码 ' + share.extractCode].join(' · ');
    facts.append(line);
    const list = document.createElement('ul');
    for (const object of share.objects ?? []) {
      const item = document.createElement('li');
      item.textContent = (object.isdir === 1 ? '目录 ' : '文件 ') + object.path;
      list.append(item);
    }
    facts.append(list);
    if (share.result) result.textContent = '分享链接 ' + share.result.url + ' · 提取码 ' + share.result.extractCode;
  }

  function options(items) {
    const empty = document.createElement('option');
    empty.value = '';
    empty.textContent = '选择会话准备的分享';
    select.replaceChildren(empty);
    for (const item of items) {
      const row = document.createElement('option');
      row.value = item.shareId;
      row.textContent = [statusLabel[item.status],item.path,item.count + ' 项'].filter(Boolean).join(' · ');
      select.append(row);
    }
  }

  function reset(next = null) {
    epoch += 1;
    project = next;
    busy = false;
    display(null);
    options([]);
    notice.textContent = '';
    panel.hidden = !project;
  }

  async function request(action,fields = {}) {
    if (!active(epoch) || !project || busy) return;
    const version = epoch;
    busy = true;
    select.disabled = true;
    notice.textContent = action === 'approve' ? '正在确认原网盘对象并提交…' : '正在读取分享记录…';
    try {
      const response = await fetch('/api/xiaohongshu-products/drive/share',{
        method:'POST',credentials:'same-origin',redirect:'error',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({action,projectId:project,...fields}),
      });
      const data = await response.json();
      if (!active(version)) return;
      if (!response.ok) throw new Error(data.error ?? '分享操作暂不可用。');
      if (action === 'list') {
        if (data.projectId !== project || !Array.isArray(data.shares)) throw new Error('分享列表归属不符。');
        options(data.shares.filter(item => /^[0-9a-f]{64}$/.test(item.shareId ?? '')));
        display(null);
        notice.textContent = data.shares.length ? '' : '尚无会话准备的分享。';
      } else {
        if (data.shareId !== fields.shareId || !Array.isArray(data.objects)) throw new Error('分享回执归属不符。');
        display(data);
        notice.textContent = data.status === 'unknown' ? '本次结果待核对，请先在网盘检查分享，再登记查回结果。' : '';
      }
    } catch (error) {
      if (active(version)) notice.textContent = error.message;
    } finally {
      if (active(version)) {
        busy = false;
        select.disabled = false;
      }
    }
  }

  new MutationObserver(() => {
    if (project && displayed() !== project) reset();
  }).observe(content,{childList:true,subtree:true});
  productsPage.addEventListener('click',event => {
    const id = event.target.closest('[data-product-share]')?.dataset.productShare;
    if (!id || id !== displayed()) return;
    if (project !== id) reset(id);
    panel.hidden = false;
    void request('list');
  });
  document.getElementById('product-share-refresh').addEventListener('click',() => void request('list'));
  select.addEventListener('change',() => {
    display(null);
    if (select.value) void request('read',{shareId:select.value});
  });
  approve.addEventListener('submit',event => {
    event.preventDefault();
    if (share && confirm.checked) void request('approve',{
      shareId:share.shareId,planRevision:share.planRevision,confirmed:true
    });
  });
  outcome.addEventListener('change',() => {
    evidence.hidden = outcome.value !== 'exists';
    foundLink.required = foundCode.required = !evidence.hidden;
  });
  reconcile.addEventListener('submit',event => {
    event.preventDefault();
    const checked = document.getElementById('product-share-reconcile-confirm').checked;
    if (share?.status !== 'unknown' || !checked) return;
    const fields = {shareId:share.shareId,planRevision:share.planRevision,confirmed:true,
      outcome:outcome.value,note:document.getElementById('product-share-note').value};
    if (outcome.value === 'exists') Object.assign(fields,{url:foundLink.value,extractCode:foundCode.value});
    void request('reconcile',fields);
    reconcile.reset();
    outcome.dispatchEvent(new Event('change'));
  });
}


function bindProductQianfan() {
  const panel = document.getElementById('product-qianfan');
  const content = document.getElementById('products-content');
  if (!panel || !content || !productsPage) return;
  const form = document.getElementById('product-qianfan-form');
  const notice = document.getElementById('product-qianfan-notice');
  const rows = document.getElementById('product-qianfan-result');
  const sourceForm = document.getElementById('product-feishu-source-form');
  const sourceSubmit = sourceForm.querySelector('[type="submit"]');
  const sourceNotice = document.getElementById('product-feishu-source-notice');
  const sourceResult = document.getElementById('product-feishu-source-result');
  const sourceDownload = document.getElementById('product-feishu-source-download');
  const sourceDelivery = document.getElementById('product-feishu-source-delivery');
  const sourceReceipt = document.getElementById('product-feishu-source-receipt');
  const draftPrepare = document.getElementById('product-qianfan-draft-prepare');
  const draftTarget = document.getElementById('product-qianfan-draft-target');
  const draftNote = document.getElementById('product-qianfan-draft-note');
  const draftPlan = document.getElementById('product-qianfan-draft-plan');
  const draftEditor = document.getElementById('product-qianfan-draft-editor');
  const draftImages = document.getElementById('product-qianfan-draft-images');
  const draftSave = document.getElementById('product-qianfan-draft-save');
  const draftReadback = document.getElementById('product-qianfan-draft-readback');
  const draftReadbackRevision = document.getElementById('product-qianfan-draft-readback-revision');
  const pricePanel = document.getElementById('product-qianfan-price');
  const priceForm = document.getElementById('product-qianfan-price-form');
  const priceSku = document.getElementById('product-qianfan-price-sku');
  const priceValue = document.getElementById('product-qianfan-price-value');
  const skuKind = document.getElementById('product-qianfan-sku-kind');
  const skuName = priceForm.querySelector('[name="skuName"]');
  const deliveryLink = priceForm.querySelector('[name="deliveryLink"]');
  const deliveryContent = priceForm.querySelector('[name="deliveryContent"]');
  const priceSummary = document.getElementById('product-qianfan-price-summary');
  const priceConfirmForm = document.getElementById('product-qianfan-price-confirm');
  const priceConfirm = document.getElementById('product-qianfan-confirm-price');
  const priceRecover = document.getElementById('product-qianfan-price-recover');
  const submit = form.querySelector('[type="submit"]');
  let project = null;
  let nonce = 0;
  let sourceNonce = 0;
  let verifiedSource = null;
  let deliveryVersion = null;
  let sourceImagesReady = false;
  let preparedDraft = null;
  let snapshot = null;
  let pricePlan = null;
  let priceBusy = false;
  const displayed = () => content.querySelector('[data-product-qianfan]')?.dataset.productQianfan;
  const promotion = bindProductPromotion(() => snapshot, () => displayed() === project ? project : null);
  const money = value => Number.isSafeInteger(value) && value >= 0
    ? Math.trunc(value / 100) + '.' + String(value % 100).padStart(2,'0') + ' 元' : '待核对';

  function reset(next = null) {
    nonce += 1;
    sourceNonce += 1;
    project = next;
    panel.hidden = !project;
    form.reset();
    notice.textContent = '';
    rows.replaceChildren();
    sourceForm.reset();
    draftReadbackRevision.value = '';
    sourceNotice.textContent = '';
    clearSource();
    sourceSubmit.disabled = false;
    resetPrice();
    submit.disabled = false;
  }

  function clearSource() {
    verifiedSource = null;
    deliveryVersion = null;
    sourceImagesReady = false;
    sourceResult.replaceChildren();
    sourceDownload.hidden = sourceDelivery.hidden = true;
    sourceDownload.disabled = sourceDelivery.disabled = draftPlan.disabled = draftEditor.disabled = draftImages.disabled = false;
    draftSave.disabled = draftReadback.disabled = false;
    sourceReceipt.hidden = true;
    sourceReceipt.textContent = '';
    showDraftTarget();
  }

  function showDraftTarget() {
    draftPrepare.hidden = !verifiedSource || !sourceImagesReady || !deliveryVersion
      || !snapshot || snapshot.draft || !snapshot.sellerId;
    draftTarget.textContent = draftPrepare.hidden ? '' :
      '模板商品 ' + (snapshot.title || snapshot.productId) + ' · ' + snapshot.shopName +
      ' · 卖家 ' + snapshot.sellerId;
    if (draftPrepare.hidden || preparedDraft?.draft.templateProductId !== snapshot.productId
      || preparedDraft?.draft.sellerId !== snapshot.sellerId
      || preparedDraft?.draft.deliveryRevision !== deliveryVersion.deliveryRevision) {
      preparedDraft = null;
    }
    draftEditor.hidden = !preparedDraft;
    draftImages.hidden = !preparedDraft?.fieldsReady;
    draftSave.hidden = !preparedDraft?.imagesReady || Boolean(preparedDraft.saveAttempted);
    draftImages.textContent = preparedDraft?.imagesReady ? '回查千帆图片' : '上传已核对图片到千帆';
  }

  function resetPrice() {
    snapshot = pricePlan = null;
    priceBusy = false;
    pricePanel.hidden = true;
    priceSummary.textContent = '';
    priceConfirm.checked = false;
    priceConfirmForm.hidden = priceRecover.hidden = true;
    promotion.reset(false);
    showDraftTarget();
  }

  function setPricePlan(data) {
    pricePlan = data;
    priceConfirm.checked = false;
    priceConfirmForm.hidden = data.status !== 'planned';
    priceRecover.hidden = data.status !== 'unknown';
    const state = {planned:'待确认',unknown:'保存结果待回查',verified:'已回读确认'};
    const kind = data.kind ?? 'price';
    const valueLabel = value => {
      if (kind === 'name') return value;
      if (kind === 'delivery') return '链接「' + (value.link || '空') + '」，说明「' + (value.content || '空') + '」';
      return money(value);
    };
    const label = {price:'价格',name:'规格名称',delivery:'发货信息'};
    priceSummary.textContent = [state[data.status],data.shopName,data.productId,data.skuName,label[kind],
      valueLabel(data.before ?? data.beforePriceFen) + ' → ' +
      valueLabel(data.after ?? data.afterPriceFen)].join(' · ');
  }

  function setSkuFields() {
    for (const field of priceForm.querySelectorAll('[data-sku-field]')) {
      field.hidden = field.dataset.skuField !== skuKind.value;
      field.querySelector('input,textarea').disabled = field.hidden;
    }
    const sku = snapshot?.skus.find(item => item.skuId === priceSku.value);
    priceValue.value = '';
    skuName.value = sku?.name ?? '';
    deliveryLink.value = sku?.deliveryLink ?? '';
    deliveryContent.value = sku?.deliveryContent ?? '';
    invalidatePricePlan();
  }

  function invalidatePricePlan() {
    if (pricePlan?.status === 'planned') {
      pricePlan = null;
      priceConfirm.checked = false;
      priceConfirmForm.hidden = true;
      priceSummary.textContent = '';
    }
  }

  function render(data) {
    snapshot = data;
    promotion.reset(!data.draft && data.skus.length > 0);
    showDraftTarget();
    priceSku.replaceChildren();
    for (const sku of data.skus) {
      const option = document.createElement('option');
      option.value = sku.skuId;
      option.textContent = sku.name + ' · ' + money(sku.priceFen);
      priceSku.append(option);
    }
    skuKind.value = 'price';
    setSkuFields();
    pricePanel.hidden = !priceSku.children.length;
    const p = document.createElement('p');
    p.textContent = [data.shopName,data.draft?'草稿':'正式商品',data.title || data.productId,
      '卖家 ' + data.sellerId].join(' · ');
    rows.append(p);
    const list = document.createElement('ul');
    for (const sku of data.skus) {
      const item = document.createElement('li');
      item.textContent = [sku.name, money(sku.priceFen),
        Number.isSafeInteger(sku.stock) ? '库存 ' + sku.stock : '库存待核对',
        sku.imagePath ? '有规格图' : '规格图为空'].join(' · ');
      if (sku.deliveryLink || sku.deliveryContent) {
        const details = document.createElement('details');
        const heading = document.createElement('summary');
        heading.textContent = '发货信息';
        const text = document.createElement('p');
        text.textContent = [sku.deliveryLink,sku.deliveryContent].filter(Boolean).join(' · ');
        details.append(heading,text);
        item.append(details);
      }
      list.append(item);
    }
    rows.append(list);
  }

  new MutationObserver(() => {
    if (project && displayed() !== project) reset();
  }).observe(content,{childList:true,subtree:true});
  productsPage.addEventListener('click',event=>{
    const id = event.target.closest('[data-product-qianfan]')?.dataset.productQianfan;
    if (!id || id !== displayed()) return;
    if (project !== id) reset(id);
    panel.hidden = false;
  });
  sourceForm.addEventListener('input',()=>{
    sourceNonce += 1;
    clearSource();
    sourceNotice.textContent = '';
    sourceSubmit.disabled = false;
  });
  sourceForm.addEventListener('submit',async event=>{
    event.preventDefault();
    if (!project || displayed() !== project || sourceSubmit.disabled) return;
    const version = ++sourceNonce;
    const current = () => version === sourceNonce && displayed() === project;
    const field = name => sourceForm.elements.namedItem(name).value.trim();
    const source = { sourceShop:field('sourceShop'), productRecordId:field('productRecordId'),
      skuRecordIds:field('skuRecordIds').split(/\s+/).filter(Boolean) };
    sourceSubmit.disabled = true;
    sourceNotice.textContent = '正在读取飞书商品和规格…';
    clearSource();
    try {
      const response = await fetch('/api/xiaohongshu-products/feishu/source',{
        method:'POST',credentials:'same-origin',redirect:'error',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({projectId:project,source}),
      });
      const data = await response.json();
      if (!current()) return;
      if (!response.ok) throw new Error(data.error ?? '飞书商品资料暂不可读取。');
      if (data.sourceShop !== source.sourceShop || data.productRecordId !== source.productRecordId
        || data.skus.length !== source.skuRecordIds.length
        || data.skus.some((sku,index)=>sku.recordId !== source.skuRecordIds[index])) {
        throw new Error('飞书回读与指定的商品或规格不符。');
      }
      const summary = document.createElement('p');
      summary.textContent = [data.sourceShop,data.title,'主图 ' + data.mainImages.length + ' 张',
        '详情图 ' + data.detailImages.length + ' 张'].join(' · ');
      const list = document.createElement('ul');
      for (const sku of data.skus) {
        const item = document.createElement('li');
        item.textContent = [sku.name,money(sku.priceFen),'库存 ' + sku.stock,
          sku.images.length ? '有规格图' : '缺规格图',
          sku.deliveryShareRecordId ? '已关联发货记录' : '缺发货记录'].join(' · ');
        list.append(item);
      }
      sourceResult.append(summary,list);
      sourceNotice.textContent = '已核对 ' + data.skus.length + ' 个规格。';
      const images = data.mainImages.length + data.detailImages.length +
        data.skus.reduce((count,sku)=>count + sku.images.length,0);
      if (/^[a-f0-9]{64}$/.test(data.sourceRevision)) {
        verifiedSource = {source,sourceRevision:data.sourceRevision,images,skus:data.skus};
        sourceDownload.hidden = !images;
        sourceDelivery.hidden = false;
      }
    } catch (error) {
      if (current()) sourceNotice.textContent = error.message;
    } finally {
      if (current()) sourceSubmit.disabled = false;
    }
  });
  async function runSourceAction(action, message, fields, formatReceipt) {
    const readback = action === 'draft-readback';
    if ((!readback && !verifiedSource) || !project || displayed() !== project || sourceSubmit.disabled) return;
    const version = sourceNonce;
    const current = () => version === sourceNonce && displayed() === project;
    const {source,sourceRevision} = verifiedSource ?? {};
    sourceDownload.disabled = sourceDelivery.disabled = sourceSubmit.disabled = draftPlan.disabled = draftEditor.disabled = draftImages.disabled = true;
    draftSave.disabled = draftReadback.disabled = true;
    sourceReceipt.hidden = false;
    sourceReceipt.textContent = message;
    try {
      const response = await fetch('/api/xiaohongshu-products/feishu/source/' + action,{
        method:'POST',credentials:'same-origin',redirect:'error',headers:{'Content-Type':'application/json'},
        body:JSON.stringify(readback ? {projectId:project,...fields} : {projectId:project,source,sourceRevision,...fields}),
      });
      const data = await response.json();
      if (!current()) return;
      if (!response.ok) throw new Error(data.error ?? '飞书商品资料操作未完成。');
      if (!readback && data.sourceRevision !== sourceRevision) {
        throw new Error('回执与核对过的商品资料不符。');
      }
      sourceReceipt.textContent = formatReceipt(data);
    } catch (error) {
      if (current()) sourceReceipt.textContent = error.message;
    } finally {
      if (current()) {
        sourceDownload.disabled = sourceDelivery.disabled = sourceSubmit.disabled = draftPlan.disabled = draftEditor.disabled = draftImages.disabled = false;
        draftSave.disabled = draftReadback.disabled = false;
      }
    }
  }
  sourceDownload.addEventListener('click',()=>{
    const images = verifiedSource?.images;
    if (!images) return;
    void runSourceAction('download','正在保存 ' + images + ' 张图片…',{}, data=>{
      if (data.fileCount !== images || typeof data.directory !== 'string') {
        throw new Error('下载回执与核对过的商品资料不符。');
      }
      sourceImagesReady = true;
      showDraftTarget();
      return (data.reused ? '已核对原下载' : '已保存') + ' ' + images + ' 张图片 · ' + data.directory;
    });
  });
  sourceDelivery.addEventListener('click',()=>{
    if (!verifiedSource || sourceSubmit.disabled) return;
    const shareTableId = sourceForm.elements.namedItem('shareTableId').value.trim();
    if (!shareTableId) {
      sourceReceipt.hidden = false;
      sourceReceipt.textContent = '请填写本商品的飞书发货分享表编号。';
      return;
    }
    const skus = verifiedSource.skus;
    void runSourceAction('delivery','正在核对飞书发货分享…',{shareTableId},data=>{
      if (!/^[a-f0-9]{64}$/.test(data.deliveryRevision) || !Array.isArray(data.skus) || data.skus.length !== skus.length
        || data.skus.some((row,index)=>row.recordId !== skus[index].recordId
          || row.shareRecordId !== skus[index].deliveryShareRecordId
          || (row.expiresAtMs !== null && !Number.isFinite(row.expiresAtMs)))) {
        throw new Error('发货回执与核对过的规格不符。');
      }
      const expiry = data.skus.map(row=>row.expiresAtMs).filter(Number.isFinite);
      const earliest = expiry.length ? ' · 最早到期 ' + new Date(Math.min(...expiry)).toLocaleString() : ' · 无到期时间';
      deliveryVersion = {shareTableId,deliveryRevision:data.deliveryRevision};
      showDraftTarget();
      return '飞书登记中有 ' + data.skus.length + ' 个规格的有效发货分享' + earliest;
    });
  });
  draftPlan.addEventListener('click',()=>{
    if (draftPrepare.hidden || draftPlan.disabled || !deliveryVersion || !snapshot) return;
    const template = snapshot;
    const draft = {...deliveryVersion,templateProductId:template.productId,
      sellerId:template.sellerId,noteTemplate:draftNote.value.trim()};
    preparedDraft = null;
    showDraftTarget();
    void runSourceAction('draft','正在重新核对商品资料、图片和千帆模板…',{draft},data=>{
      if (data.plan?.status !== 'prepared' || data.plan.template?.productId !== template.productId
        || data.plan.template?.sellerId !== template.sellerId || typeof data.path !== 'string'
        || !/^[a-f0-9]{64}$/.test(data.plan.planRevision)) {
        throw new Error('草稿准备回执与指定的千帆模板不符。');
      }
      if (draftNote.value.trim() === draft.noteTemplate) {
        preparedDraft = {draft,planRevision:data.plan.planRevision};
        draftReadbackRevision.value = data.plan.planRevision;
        showDraftTarget();
      }
      return '已保存草稿准备清单 · ' + data.plan.product.title + ' · ' + data.path;
    });
  });
  draftNote.addEventListener('input',()=>{
    preparedDraft = null;
    showDraftTarget();
  });
  draftEditor.addEventListener('click',()=>{
    if (!preparedDraft || draftEditor.hidden || draftEditor.disabled) return;
    const {draft,planRevision} = preparedDraft;
    if (draft.noteTemplate !== draftNote.value.trim()) return;
    void runSourceAction('draft-editor','正在核对清单并打开千帆编辑页…',{draft,planRevision},data=>{
      if (data.planRevision !== planRevision || data.stage !== 'fields_ready'
        || data.templateProductId !== draft.templateProductId || data.skuCount !== verifiedSource.skus.length) {
        throw new Error('千帆编辑页回执与准备清单不符。');
      }
      if (preparedDraft?.planRevision === planRevision) {
        preparedDraft.fieldsReady = true;
        showDraftTarget();
      }
      return '千帆编辑页已填入商品文字及 ' + data.skuCount + ' 个规格的价格、库存和发货信息。图片与保存待处理。';
    });
  });
  draftImages.addEventListener('click',()=>{
    if (!preparedDraft?.fieldsReady || draftImages.hidden || draftImages.disabled) return;
    const {draft,planRevision} = preparedDraft;
    const expectedCount = verifiedSource.images;
    if (draft.noteTemplate !== draftNote.value.trim()) return;
    void runSourceAction('draft-images','正在核对原编辑页和图片…',{draft,planRevision},data=>{
      if (data.planRevision !== planRevision || data.stage !== 'images_ready'
        || data.templateProductId !== draft.templateProductId || data.imageCount !== expectedCount) {
        throw new Error('千帆图片回执与准备清单不符。');
      }
      if (preparedDraft?.planRevision === planRevision) {
        preparedDraft.imagesReady = true;
        showDraftTarget();
      }
      return '已回读千帆编辑页的 ' + data.imageCount + ' 张图片。草稿保存待处理。';
    });
  });
  function saveOrReadDraft(save) {
    const button = save ? draftSave : draftReadback;
    if (button.hidden || button.disabled || (save && !preparedDraft)) return;
    const planRevision = save ? preparedDraft.planRevision : draftReadbackRevision.value.trim();
    if (!/^[a-f0-9]{64}$/.test(planRevision)) {
      sourceReceipt.hidden = false;
      sourceReceipt.textContent = '请填写原草稿准备清单所对应的 64 位版本。';
      return;
    }
    if (save && preparedDraft.draft.noteTemplate !== draftNote.value.trim()) return;
    const request = save ? {draft:preparedDraft.draft,planRevision,confirmed:true} : {planRevision};
    void runSourceAction(save ? 'draft-save' : 'draft-readback',
      save ? '正在核对并保存千帆草稿…' : '正在只读回查千帆草稿…',request,data=>{
      const labels = {
        verified:'已保存并回读千帆草稿',
        saved_needs_readback:'千帆已返回草稿编号，完整回读待确认',
        unknown:'千帆草稿保存结果待查，请保留原编辑页',
      };
      if (data.planRevision !== planRevision || !Object.hasOwn(labels,data.stage)
        || (data.stage !== 'unknown' && !/^[a-f0-9]{24}$/.test(data.draftId))) {
        throw new Error('千帆草稿回执与确认的清单不符。');
      }
      if (preparedDraft?.planRevision === planRevision) {
        preparedDraft.saveAttempted = true;
        showDraftTarget();
      }
      return labels[data.stage] + (data.draftId ? ' · ' + data.draftId : '') +
        (typeof data.reason === 'string' ? ' · ' + data.reason : '');
    });
  }
  draftSave.addEventListener('click',()=>saveOrReadDraft(true));
  draftReadback.addEventListener('click',()=>saveOrReadDraft(false));
  form.addEventListener('submit',async event=>{
    event.preventDefault();
    if (!project || displayed() !== project || submit.disabled || priceBusy) return;
    const version = ++nonce;
    const current = () => version === nonce && displayed() === project;
    const productId = form.querySelector('[name="productId"]').value.trim();
    const draft = form.querySelector('[name="draft"]').checked;
    const seller = form.querySelector('[name="expectedSellerId"]').value.trim();
    submit.disabled = true;
    notice.textContent = '正在从指定比特窗口读取千帆商品…';
    rows.replaceChildren();
    resetPrice();
    try {
      const response = await fetch('/api/xiaohongshu-products/qianfan/snapshot',{
        method:'POST',credentials:'same-origin',redirect:'error',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({projectId:project,productId,draft,expectedSellerId:seller || undefined}),
      });
      const data = await response.json();
      if (!current()) return;
      if (!response.ok) throw new Error(data.error ?? '千帆商品暂不可读取。');
      if (data.productId !== productId || data.draft !== draft || (seller && seller !== data.sellerId)
        || !Array.isArray(data.skus)) throw new Error('千帆回读与本次商品编号不符。');
      render(data);
      notice.textContent = '已从店铺读取 ' + data.skus.length + ' 个规格。';
    } catch (error) {
      if (current()) notice.textContent = error.message;
    } finally {
      if (current()) submit.disabled = false;
    }
  });
  async function requestPrice(action,fields) {
    if (!snapshot || priceBusy || !project || displayed() !== project || submit.disabled) return;
    const version = nonce;
    const current = () => version === nonce && displayed() === project;
    priceBusy = true;
    invalidatePricePlan();
    priceSummary.textContent = action === 'approve' ? '正在核对原表单并保存变更…' : '正在读取规格变更计划或回执…';
    try {
      const response = await fetch('/api/xiaohongshu-products/qianfan/price',{
        method:'POST',credentials:'same-origin',redirect:'error',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({action,projectId:project,...fields}),
      });
      const data = await response.json();
      if (!current()) return;
      if (!response.ok) throw new Error(data.error ?? '千帆规格操作暂不可用。');
      if (data.sellerId !== snapshot.sellerId || data.productId !== snapshot.productId || data.draft !== snapshot.draft) {
        throw new Error('规格变更计划或回执与原商品归属不符。');
      }
      setPricePlan(data);
    } catch (error) {
      if (current()) priceSummary.textContent = error.message;
    } finally {
      if (current()) priceBusy = false;
    }
  }
  skuKind.addEventListener('change',setSkuFields);
  priceSku.addEventListener('change',setSkuFields);
  priceForm.addEventListener('input',invalidatePricePlan);
  priceForm.addEventListener('submit',event=>{
    event.preventDefault();
    if (!snapshot || !priceSku.value) return;
    const scope = {productId:snapshot.productId,draft:snapshot.draft,
      expectedSellerId:snapshot.sellerId,skuId:priceSku.value};
    if (skuKind.value === 'name') {
      void requestPrice('planField',{...scope,value:skuName.value.trim()});
      return;
    }
    if (skuKind.value === 'delivery') {
      if (snapshot.skuFieldFingerprints?.[priceSku.value]?.deliveryKnown !== true) {
        priceSummary.textContent = '千帆没有返回完整的原发货链接和说明，暂不能编辑。';
        return;
      }
      void requestPrice('planField',{...scope,
        value:{link:deliveryLink.value.trim(),content:deliveryContent.value}});
      return;
    }
    const match = /^([0-9]+)(?:\.([0-9]{1,2}))?$/.exec(priceValue.value.trim());
    const cents = match ? Number(match[1])*100 + Number((match[2] || '').padEnd(2,'0')) : 0;
    if (!Number.isSafeInteger(cents) || cents <= 0) {
      priceSummary.textContent = '请输入有效价格，最多两位小数。';
      return;
    }
    void requestPrice('plan',{...scope,priceFen:cents});
  });
  document.getElementById('product-qianfan-price-read').addEventListener('click',()=>{
    if (snapshot) void requestPrice('readProduct',{productId:snapshot.productId,draft:snapshot.draft});
  });
  priceConfirmForm.addEventListener('submit',event=>{
    event.preventDefault();
    if (priceConfirm.checked && pricePlan?.status === 'planned') {
      void requestPrice('approve',{editId:pricePlan.editId,revision:pricePlan.revision,confirmed:true});
    }
  });
  priceRecover.addEventListener('click',()=>{
    if (pricePlan?.status === 'unknown') void requestPrice('reconcile',{editId:pricePlan.editId,revision:pricePlan.revision});
  });
}

function bindProductPromotion(product, project) {
  const get = id => document.getElementById('product-qianfan-promotion' + id);
  const section = get('');
  const activity = get('-activity');
  const read = get('-read');
  const note = get('-notice');
  const form = get('-form');
  const termsFields = get('-terms');
  const rows = get('-skus');
  const changes = get('-changes');
  const fill = get('-fill');
  const review = get('-review');
  const submitActivity = get('-submit');
  const reconcile = get('-reconcile');
  const feishu = get('-feishu');
  const feishuProduct = get('-feishu-product');
  const feishuPreview = get('-feishu-preview');
  const feishuApply = get('-feishu-apply');
  const feishuResults = get('-feishu-results');
  const revisionInput = get('-revision');
  const submit = form.querySelector('[type="submit"]');
  let version = 0;
  let checked = null;
  let preparedPlan = null;
  let filledPlan = null;
  let verifiedPromotion = null;
  let feishuPlan = null;
  function clearWriteback() {
    verifiedPromotion = feishuPlan = null;
    feishu.hidden = feishuApply.hidden = true;
    feishuPreview.disabled = feishuApply.disabled = false;
    feishuResults.replaceChildren();
  }
  function reset(show) {
    version++;
    checked = null;
    preparedPlan = null;
    filledPlan = null;
    fill.hidden = true;
    submitActivity.hidden = true;
    revisionInput.value = '';
    feishuProduct.value = '';
    clearWriteback();
    section.hidden = !show;
    form.hidden = true;
    read.disabled = submit.disabled = fill.disabled = review.disabled = submitActivity.disabled = reconcile.disabled = false;
    activity.value = '';
    note.textContent = '';
    rows.replaceChildren();
    changes.replaceChildren();
  }
  activity.addEventListener('input',()=>{
    version++;
    checked = null;
    preparedPlan = null;
    filledPlan = null;
    fill.hidden = true;
    submitActivity.hidden = true;
    clearWriteback();
    form.hidden = true;
    changes.replaceChildren();
    read.disabled = submit.disabled = fill.disabled = review.disabled = submitActivity.disabled = reconcile.disabled = false;
  });
  form.addEventListener('input',()=>{
    version++;
    preparedPlan = null;
    filledPlan = null;
    fill.hidden = true;
    submitActivity.hidden = true;
    clearWriteback();
    read.disabled = submit.disabled = fill.disabled = review.disabled = submitActivity.disabled = reconcile.disabled = false;
  });
  const money = value => Number.isSafeInteger(value) && value >= 0
    ? (value / 100).toFixed(2) + ' 元' : '未参加';
  function select(options) {
    const control = document.createElement('select');
    for (const [value,label] of options) {
      const option = document.createElement('option');
      option.value = value;
      option.textContent = label;
      control.append(option);
    }
    return control;
  }
  function input(label,type = 'text') {
    const control = document.createElement('input');
    control.type = type;
    control.setAttribute('aria-label',label);
    return control;
  }
  function render(data) {
    rows.replaceChildren();
    changes.replaceChildren();
    if (data.needsActivityChoice) {
      note.textContent = '请选择活动编号。 ' + data.activities.map(item=>
        (item.name || '活动') + ' ' + item.activityId).join(' · ');
      return;
    }
    form.hidden = false;
    termsFields.hidden = Boolean(data.activity);
    note.textContent = data.activity ? [data.activity.name,data.activity.startAt,data.activity.endAt,
      data.activity.autoRenew ? '自动续期' : '手动续期'].join(' · ') : '当前商品没有已参与的单品特价活动。';
    for (const sku of data.skus) {
      const group = document.createElement('fieldset');
      group.dataset.skuId = sku.skuId;
      const legend = document.createElement('legend');
      const joined = data.members.find(member=>member.skuId === sku.skuId);
      legend.textContent = sku.name + ' · 原价 ' + money(sku.priceFen) + ' · ' +
        (joined ? '活动价 ' + money(joined.promoPriceFen) : '未参加');
      const op = select([['','不处理'],['join','加入活动'],['reprice','改活动价']]);
      const kind = select([['','规格类型'],['single_ppt','单个 PPT'],['bundle','全部打包']]);
      op.name = 'operation';
      kind.name = 'kind';
      op.setAttribute('aria-label','操作');
      kind.setAttribute('aria-label','规格类型');
      const price = input('促销价（元）');
      price.name = 'price';
      price.inputMode = 'decimal';
      price.placeholder = '促销价（元，可用默认值）';
      const record = input('飞书规格记录编号');
      record.name = 'record';
      record.placeholder = '飞书规格记录编号（可选）';
      group.append(legend,op,kind,price,record);
      rows.append(group);
    }
  }
  async function request(action,fields) {
    const original = product();
    const projectId = project();
    if (!original || original.draft || !projectId || read.disabled) return;
    const requestVersion = ++version;
    const current = () => requestVersion === version && product() === original && project() === projectId;
    const scope = {projectId,productId:original.productId,sellerId:original.sellerId,
      activityId:activity.value.trim() || undefined};
    read.disabled = submit.disabled = fill.disabled = review.disabled = submitActivity.disabled = reconcile.disabled = true;
    feishuPreview.disabled = feishuApply.disabled = true;
    const pending = {fill:fields.readOnly ? '正在回读原活动表单…' : '正在核对并填写原活动表单…',
      submit:'正在核对原表单并提交本次特价…',reconcile:'正在只读回查原特价结果…',
      feishuPreview:'正在核对飞书回填目标…',feishuApply:'正在回填并读取飞书结果…'};
    note.textContent = pending[action] ?? '正在核对千帆活动与原规格…';
    if (action === 'snapshot' || action === 'plan') {
      preparedPlan = null;
      filledPlan = null;
      fill.hidden = true;
      submitActivity.hidden = true;
      clearWriteback();
      changes.replaceChildren();
    }
    if (action === 'snapshot') {
      checked = null;
      form.hidden = true;
    }
    try {
      const response = await fetch('/api/xiaohongshu-products/qianfan/promotion',{
        method:'POST',credentials:'same-origin',redirect:'error',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({action,scope,...fields}),
      });
      const data = await response.json();
      if (!current()) return;
      if (!response.ok) throw new Error(data.error ?? '千帆活动读取未完成。');
      const result = action === 'plan' ? data.plan : data;
      if (result.productId !== scope.productId || result.sellerId !== scope.sellerId) {
        throw new Error('活动回执与指定商品不符。');
      }
      if (action === 'snapshot') { checked = data; render(data); return; }
      if (action === 'fill') {
        if (data.planRevision !== fields.planRevision || data.state !== 'filled') {
          throw new Error('活动填写回执与确认的特价计划不符。');
        }
        note.textContent = '千帆编辑页已填写并回读。活动提交待处理。';
        fill.textContent = '回读千帆活动表单';
        filledPlan = data.planRevision;
        submitActivity.hidden = false;
        return;
      }
      if (action === 'submit' || action === 'reconcile') {
        const labels = {verified:'特价已提交并回读确认',unknown:'提交结果待核对，请保留原活动页',
          task_pending:'后台任务尚待确认',activity_pending_check:'后台已返回活动编号，活动回读待确认'};
        if (data.planRevision !== fields.planRevision || !Object.hasOwn(labels,data.state)) {
          throw new Error('活动提交回执与原特价计划不符。');
        }
        if (filledPlan === fields.planRevision) {
          filledPlan = null;
          submitActivity.hidden = true;
        }
        note.textContent = labels[data.state] + (data.activityId ? ' · 活动 ' + data.activityId : '')
          + (data.taskId ? ' · 任务 ' + data.taskId : '') + (data.reason ? ' · ' + data.reason : '');
        if (data.state === 'verified' && /^[a-f0-9]{24}$/.test(data.activityId)) {
          if (verifiedPromotion?.planRevision !== data.planRevision) clearWriteback();
          verifiedPromotion = {planRevision:data.planRevision,activityId:data.activityId};
          feishu.hidden = false;
        } else {
          clearWriteback();
        }
        return;
      }
      if (action === 'feishuPreview' || action === 'feishuApply') {
        if (!verifiedPromotion || data.planRevision !== verifiedPromotion.planRevision
          || data.activityId !== verifiedPromotion.activityId || !Array.isArray(data.targets)
          || (action === 'feishuPreview' ? data.state !== 'writeback_preview' :
            !['writeback_pending','writeback_verified'].includes(data.state) || data.writebackRevision !== fields.writebackRevision)) {
          throw new Error('飞书回填回执与本次活动不符。');
        }
        if (action === 'feishuPreview') {
          if (data.productRecordId !== fields.productRecordId || !/^[a-f0-9]{64}$/.test(data.writebackRevision)
            || typeof data.baseId !== 'string' || typeof data.productName !== 'string') {
            throw new Error('飞书回填目标与本次确认范围不符。');
          }
          feishuPlan = data.writebackRevision;
          feishuApply.textContent = '确认回填飞书规格表';
          feishuApply.hidden = false;
          note.textContent = '待回填到飞书 Base ' + data.baseId + ' · 规格表 ' + data.skuTableId +
            ' · 商品 ' + data.productName + ' (' + data.productRecordId + ')';
        } else {
          note.textContent = '已回读确认 ' + data.verifiedCount + ' / ' + data.targets.length + ' 条飞书规格。';
          feishuApply.hidden = data.state === 'writeback_verified';
          feishuApply.textContent = '继续核对并回填剩余规格';
        }
        feishuResults.replaceChildren();
        for (const target of data.targets) {
          const item = document.createElement('li');
          const outcome = action === 'feishuPreview' ? money(target.promoPriceFen)
            : target.verified ? '已回读确认' : (target.reason || '待回查');
          item.textContent = [target.recordId,target.skuId,outcome].join(' · ');
          feishuResults.append(item);
        }
        return;
      }
      note.textContent = '已生成特价计划 · ' + data.path;
      if (result.status === 'planned' && /^[0-9a-f]{64}$/.test(result.planRevision) && result.changes.length) {
        preparedPlan = result.planRevision;
        revisionInput.value = result.planRevision;
        fill.textContent = '在千帆填入活动表单';
        fill.hidden = false;
      }
      for (const row of result.changes) {
        const item = document.createElement('li');
        item.textContent = [row.name,row.operation === 'join' ? '加入' : '改价',
          money(row.beforePromoPriceFen) + ' → ' + money(row.promoPriceFen)].join(' · ');
        changes.append(item);
      }
      for (const row of result.preserved) {
        const item = document.createElement('li');
        item.textContent = row.name + ' · ' + (row.reason === 'samePrice' ? '活动价一致' : '已参加活动');
        changes.append(item);
      }
    } catch (error) {
      if (current()) note.textContent = error.message;
    } finally {
      if (current()) {
        read.disabled = submit.disabled = fill.disabled = review.disabled = submitActivity.disabled = reconcile.disabled = false;
        feishuPreview.disabled = feishuApply.disabled = false;
      }
    }
  }
  read.addEventListener('click',()=>void request('snapshot',{}));
  fill.addEventListener('click',()=>{
    if (preparedPlan && !fill.hidden && !fill.disabled) void request('fill',{planRevision:preparedPlan});
  });
  review.addEventListener('click',()=>{
    const planRevision = revisionInput.value.trim();
    if (!/^[0-9a-f]{64}$/.test(planRevision)) {
      note.textContent = '请填写原特价计划的 64 位版本。';
      return;
    }
    void request('fill',{planRevision,readOnly:true});
  });
  submitActivity.addEventListener('click',()=>{
    if (filledPlan && !submitActivity.hidden && !submitActivity.disabled) {
      void request('submit',{planRevision:filledPlan,confirmed:true});
    }
  });
  reconcile.addEventListener('click',()=>{
    const planRevision = revisionInput.value.trim();
    if (!/^[0-9a-f]{64}$/.test(planRevision)) {
      note.textContent = '请填写原特价计划的 64 位版本。';
      return;
    }
    void request('reconcile',{planRevision});
  });
  feishuProduct.addEventListener('input',()=>{
    version++;
    feishuPlan = null;
    feishuApply.hidden = true;
    feishuResults.replaceChildren();
    read.disabled = submit.disabled = fill.disabled = review.disabled = submitActivity.disabled = reconcile.disabled = false;
    feishuPreview.disabled = feishuApply.disabled = false;
  });
  feishuPreview.addEventListener('click',()=>{
    const productRecordId = feishuProduct.value.trim();
    if (!verifiedPromotion || feishu.hidden || feishuPreview.disabled) return;
    if (!/^rec[A-Za-z0-9_-]+$/.test(productRecordId)) {
      note.textContent = '请提供原飞书商品记录编号。';
      return;
    }
    feishuPlan = null;
    feishuApply.hidden = true;
    void request('feishuPreview',{planRevision:verifiedPromotion.planRevision,productRecordId});
  });
  feishuApply.addEventListener('click',()=>{
    if (verifiedPromotion && feishuPlan && !feishuApply.hidden && !feishuApply.disabled) {
      void request('feishuApply',{planRevision:verifiedPromotion.planRevision,
        writebackRevision:feishuPlan,confirmed:true});
    }
  });
  form.addEventListener('submit',event=>{
    event.preventDefault();
    if (!checked || form.hidden || submit.disabled) return;
    const targets = [];
    for (const group of rows.children) {
      const field = name => group.querySelector('[name="' + name + '"]').value.trim();
      const operation = field('operation');
      if (!operation) continue;
      const kind = field('kind');
      const price = field('price');
      const matched = /^([0-9]+)(?:\.([0-9]{1,2}))?$/.exec(price);
      const cents = matched ? Number(matched[1])*100 + Number((matched[2] || '').padEnd(2,'0')) : 0;
      if (!kind || (price && (!Number.isSafeInteger(cents) || cents <= 0))) {
        note.textContent = '请确认所选规格的类型和促销价。';
        return;
      }
      targets.push({skuId:group.dataset.skuId,kind,operation,promoPriceFen:price ? cents : undefined,
        recordId:field('record') || undefined});
    }
    if (!targets.length) {
      note.textContent = '请至少指定一个规格的活动操作。';
      return;
    }
    const field = name => form.elements.namedItem(name);
    const time = name => {
      const value = field(name).value;
      return value ? value + (value.length === 16 ? ':00' : '') + '+08:00' : undefined;
    };
    const terms = checked.activity ? undefined : {name:field('name').value.trim(),
      startAt:time('startAt'),endAt:time('endAt'),durationYears:Number(field('durationYears').value),
      autoRenew:field('autoRenew').checked};
    void request('plan',{revision:checked.revision,targets,terms});
  });
  return {reset};
}


function bindProductSettings() {
  const dialog = document.getElementById('product-settings-dialog');
  if (!dialog || !productsPage) return;
  const form = document.getElementById('product-settings-form');
  const fields = document.getElementById('product-settings-fields');
  const notice = document.getElementById('product-settings-notice');
  const retry = document.getElementById('product-settings-retry');
  const close = document.getElementById('product-settings-close');
  const save = document.getElementById('product-settings-save');
  const check = document.getElementById('product-settings-check-browser');
  const checkDrive = document.getElementById('product-settings-check-drive');
  const publicFields = Array.from(fields.querySelectorAll('[name]'));
  const slots = Array.from(fields.querySelectorAll('[data-product-slot]'));
  const labels = {saved:'已保存', absent:'尚未配置', unreadable:'无法读取'};
  let project = null;
  let revision = null;
  let credentialStorage = false;
  let busy = false;

  function render(result, replaceValues) {
    if (replaceValues) {
      revision = result.revision;
      for (const input of publicFields) {
        const [group, field] = input.name.split('.');
        input.value = result[group]?.[field] ?? '';
      }
    }
    credentialStorage = result.capabilities?.secretStorage === true;
    for (const row of slots) {
      const status = result.entries?.[row.dataset.productSlot];
      row.querySelector('[data-slot-state]').textContent = labels[status] ?? '';
      row.querySelector('[data-slot-clear]').hidden = !status || status === 'absent';
      for (const control of row.querySelectorAll('input, button')) control.disabled = !credentialStorage;
    }
  }

  async function run(action, message, replaceValues = false) {
    if (busy || !project || (!revision && action.type !== 'read')) return false;
    const native = window.__TAURI_INTERNALS__;
    if (!native?.invoke) {
      notice.textContent = '请在桌面工作台内打开商品设置。';
      retry.hidden = false;
      return false;
    }
    busy = true;
    fields.disabled = close.disabled = save.disabled = retry.disabled = true;
    const checking = ['checkBrowser','checkDrive'].includes(action.type);
    notice.textContent = checking ? '正在检查连接…' : '';
    try {
      const result = await native.invoke('workbench_product_settings', {project, action});
      if (checking) {
        notice.textContent = result.message;
      } else {
        if (typeof result.revision !== 'string' || !/^[0-9a-f]{64}$/.test(result.revision)) {
          throw new Error('商品设置没有返回有效回执。');
        }
        render(result, replaceValues);
        notice.textContent = message || (!credentialStorage ? '无法核对本机凭据存储。' : '');
      }
      retry.hidden = true;
      return true;
    } catch (error) {
      notice.textContent = String(error?.message ?? error ?? '商品设置操作未完成。');
      retry.hidden = false;
      return false;
    } finally {
      busy = false;
      retry.disabled = close.disabled = false;
      fields.disabled = save.disabled = !revision;
    }
  }

  document.addEventListener('click', event => {
    const target = event.target.closest('[data-product-settings]');
    if (!target || dialog.open || !target.dataset.productSettings) return;
    project = target.dataset.productSettings;
    revision = null;
    credentialStorage = false;
    fields.disabled = save.disabled = true;
    retry.hidden = true;
    form.reset();
    render({}, false);
    dialog.showModal();
    void run({type:'read'}, '', true);
  });
  form.addEventListener('submit', event => {
    event.preventDefault();
    const patch = {};
    for (const control of publicFields) {
      const [group, field] = control.name.split('.');
      (patch[group] ??= {})[field] = control.value;
    }
    void run({type:'save',patch,revision}, '设置已保存。', true);
  });
  for (const row of slots) {
    const input = row.querySelector('input');
    const slot = row.dataset.productSlot;
    row.querySelector('[data-slot-save]').addEventListener('click', async () => {
      if (credentialStorage && input.value && await run({type:'setSecret',slot,value:input.value}, '凭据已保存。')) {
        input.value = '';
      }
    });
    row.querySelector('[data-slot-clear]').addEventListener('click', async () => {
      if (credentialStorage && await run({type:'setSecret',slot,value:null}, '凭据已清除。')) {
        input.value = '';
      }
    });
  }
  check.addEventListener('click', () => void run({type:'checkBrowser',revision}, ''));
  checkDrive?.addEventListener('click', () => void run({type:'checkDrive',revision}, ''));
  retry.addEventListener('click', () => void run({type:'read'}, '', true));
  close.addEventListener('click', () => { if (!busy) dialog.close(); });
  dialog.addEventListener('cancel', event => { if (busy) event.preventDefault(); });
  dialog.addEventListener('close', () => { project = null; revision = null; form.reset(); });
}


function bindPublishingQueue() {
  const dialog = document.getElementById('publishing-queue-cancel-dialog');
  const summary = document.getElementById('publishing-queue-cancel-summary');
  const confirm = document.getElementById('publishing-queue-cancel-confirm');
  const back = dialog.querySelector('button[type="submit"]');
  const notice = document.getElementById('publishing-queue-notice');
  let cancelTarget;

  async function queueRequest(path, input, fallback) {
    const response = await fetch(path, {
      method: 'POST', credentials: 'same-origin', redirect: 'error',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || fallback);
    return result;
  }

  publishingPage.addEventListener('click', async event => {
    const lookup = event.target.closest('[data-lookup-queue-receipt]');
    if (lookup) {
      if (!event.isTrusted || lookup.disabled) return;
      const status = lookup.parentElement.querySelector('[data-queue-receipt-status]');
      const { project: projectId, plan: id, record: recordId, platform } = lookup.dataset;
      const request = { projectId, id, recordId, platform };
      status.hidden = false;
      status.textContent = '正在查询原回执…';
      lookup.disabled = true;
      try {
        const fallback = '原发布结果未能核对，请重试。';
        const receipt = await queueRequest('/api/publishing/preparations/receipt', request, fallback);
        if (Object.keys(request).some(key => receipt[key] !== request[key])) throw new Error(fallback);
        const labels = { published: '原作品已确认发布。', failed: '原发布尝试已确认失败。', pending: '平台仍在处理原任务。' };
        status.textContent = labels[receipt.status] || (receipt.attemptId ? '原发布结果仍待核对。' : '还没有找到原发布尝试。');
      } catch (error) {
        status.textContent = error instanceof Error ? error.message : '原发布结果未能核对，请重试。';
      } finally { lookup.disabled = false; }
      return;
    }
    const button = event.target.closest('[data-cancel-publishing-queue]');
    if (!event.isTrusted || !button || dialog.open) return;
    const { project, cancelPublishingQueue: id, title } = button.dataset;
    cancelTarget = { projectId: project, id };
    summary.textContent = `取消「${title}」的待发布排期？`;
    dialog.showModal();
  });
  dialog.addEventListener('cancel', event => { if (confirm.disabled) event.preventDefault(); });
  dialog.addEventListener('close', () => { if (!dialog.open) cancelTarget = undefined; });
  confirm.addEventListener('click', async event => {
    if (!event.isTrusted || confirm.disabled || !cancelTarget) return;
    const target = cancelTarget;
    confirm.disabled = back.disabled = true;
    notice.hidden = true;
    try {
      const receipt = await queueRequest('/api/publishing/schedule/cancel', target, '排期取消未确认，请核对任务状态。');
      if (receipt.projectId !== target.projectId || receipt.id !== target.id || receipt.phase !== 'cancelled') {
        throw new Error('排期取消未确认，请核对任务状态。');
      }
      notice.textContent = '已取消这条排期。';
    } catch (error) {
      notice.textContent = error instanceof Error ? error.message : '排期取消未确认，请核对任务状态。';
    } finally {
      dialog.close();
      confirm.disabled = back.disabled = false;
      notice.hidden = false;
      wasm.reload_publishing();
    }
  });
}

function bindLocalPublishing() {
  const dialog = document.getElementById('publishing-local-dialog');
  const draftForm = document.getElementById('publishing-local-draft');
  const planForm = document.getElementById('publishing-local-plan');
  const imagesList = document.getElementById('publishing-local-images');
  const entriesList = document.getElementById('publishing-local-entries');
  const validation = document.getElementById('publishing-local-validation');
  const title = document.getElementById('publishing-local-title');
  const notice = document.getElementById('publishing-local-notice');
  const close = document.getElementById('publishing-local-close');
  const draftSave = document.getElementById('publishing-draft-save');
  const planOpen = document.getElementById('publishing-plan-open');
  const planSave = document.getElementById('publishing-plan-save');
  const planPreview = document.getElementById('publishing-plan-preview');
  const planBack = document.getElementById('publishing-plan-back');
  const field = (form, name) => form.querySelector(`[name="${name}"]`);
  let project, historyId, artifact, images = [], drafts = [], allDrafts = [], plans = [];
  let draftId = '', planId = '', entries = [], preview = null, busy = false;
  let planRequestId = '';

  async function localRequest(path, body) {
    const request = { credentials: 'same-origin', redirect: 'error' };
    if (body !== undefined) Object.assign(request, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    const response = await fetch(`/api/projects/${encodeURIComponent(project)}${path}`, request);
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || '本地发布记录操作未完成');
    return data;
  }
  const options = (select, rows, selected) => {
    select.replaceChildren(...rows.map(([value, label]) => {
      const option = document.createElement('option');
      option.value = value;
      option.textContent = label;
      return option;
    }));
    select.value = selected;
  };
  const control = (caption, action, disabled = false) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = caption;
    button.disabled = disabled;
    button.addEventListener('click', action);
    return button;
  };
  const updateButtons = () => {
    close.disabled = busy;
    for (const form of [draftForm, planForm]) form.querySelector('fieldset').disabled = busy;
    draftSave.disabled = !images.length || Boolean(draftId);
    planOpen.disabled = !drafts.length;
    planPreview.disabled = !entries.length;
    planSave.disabled = !preview || Boolean(planId);
  };
  const markDraftDirty = () => {
    draftId = '';
    field(draftForm, 'savedDraft').value = '';
    updateButtons();
  };
  const run = async action => {
    if (busy) return;
    busy = true;
    notice.textContent = '';
    updateButtons();
    try { await action(); }
    catch (error) { notice.textContent = error.message || '本地发布记录操作未完成'; }
    finally { busy = false; updateButtons(); }
  };
  const show = planning => {
    title.textContent = planning ? '本地排期计划' : '整理本地草稿';
    draftForm.hidden = planning;
    planForm.hidden = !planning;
    updateButtons();
  };
  const showImages = cover => {
    imagesList.replaceChildren(...images.map((image, index) => {
      const row = document.createElement('li');
      const thumbnail = document.createElement('img');
      const params = new URLSearchParams({ projectId: project, id: historyId, name: image.name });
      thumbnail.src = `/api/history/file?${params}`;
      thumbnail.alt = image.name;
      thumbnail.loading = 'lazy';
      row.append(thumbnail, `图片 ${index + 1}`);
      const move = offset => {
        const coverImage = images[Number(field(draftForm, 'coverIndex').value)];
        const target = index + offset;
        [images[index], images[target]] = [images[target], images[index]];
        markDraftDirty();
        showImages(Math.max(0, images.indexOf(coverImage)));
      };
      row.append(control('前移', () => move(-1), index === 0), control('后移', () => move(1), index === images.length - 1));
      return row;
    }));
    options(field(draftForm, 'coverIndex'), images.map((_, index) => [String(index), `图片 ${index + 1}`]), String(cover));
    updateButtons();
  };
  function showDraft(data) {
    if (data.artifactId) {
      artifact = data.artifactId;
      historyId = /^(visual:|text-tool::)/.test(artifact) ? artifact : `visual:${artifact}`;
    }
    draftId = data.id || '';
    images = [...data.images];
    field(draftForm, 'title').value = data.title;
    field(draftForm, 'body').value = data.body;
    showDraftOptions();
    showImages(data.coverIndex);
  }
  function showDraftOptions() {
    options(field(draftForm, 'savedDraft'), [['', '选择草稿'], ...drafts.map(item => [item.id, item.title || '未命名草稿'])], draftId);
  }
  function showPlan() {
    field(planForm, 'savedPlan').value = planId;
    entriesList.replaceChildren(...entries.map((entry, index) => {
      const row = document.createElement('li');
      const draft = allDrafts.find(item => item.id === entry.draftId);
      row.append(`${entry.scheduledAt.slice(0, 16).replace('T', ' ')} · ${entry.account.label} · ${draft?.title || '未命名草稿'}`,
        control('移除', () => { entries.splice(index, 1); planChanged(); showPlan(); }));
      return row;
    }));
    const facts = preview?.validation;
    const messages = facts ? ['本地校验完成。', ...facts.approvals.map(item => item.message), ...facts.stats.warnings] : [];
    validation.replaceChildren(...messages.map(message => {
      const p = document.createElement('p');
      p.textContent = message;
      return p;
    }));
    updateButtons();
  }

  function planChanged() {
    planId = ''; planRequestId = ''; preview = null;
  }

  function resetLocalPublishing(projectId, fromHistory) {
    project = projectId;
    draftForm.reset(); planForm.reset();
    images = []; drafts = []; allDrafts = []; plans = []; entries = [];
    historyId = ''; artifact = '';
    draftId = ''; planChanged();
    planBack.hidden = !fromHistory;
  }

  async function loadPlanChoices(openedPlan) {
    if (openedPlan) {
      const saved = await localRequest(`/local-plans/${encodeURIComponent(openedPlan)}`);
      preview = saved;
      entries = [...saved.entries];
      planId = saved.id;
      options(field(planForm, 'savedPlan'), [['', '选择计划'], [planId, '当前计划']], planId);
      showPlan();
    }
    [allDrafts, plans] = await Promise.all([localRequest('/local-drafts'), localRequest('/local-plans')]);
    const selected = allDrafts.some(item => item.id === draftId) ? draftId : '';
    options(field(planForm, 'draftId'), [['', '选择已保存的草稿'],
      ...allDrafts.map(item => [item.id, item.title || '未命名草稿'])], selected);
    options(field(planForm, 'savedPlan'), [['', '选择计划'], ...plans.map(item => [item.id, `${item.entries.length} 条 · ${item.createdAt.slice(0, 10)}`])], planId);
    show(true); showPlan();
  }

  historyDetail.addEventListener('click', event => {
    const action = event.target.closest('[data-local-publishing-draft]');
    if (!action || dialog.open) return;
    resetLocalPublishing(action.dataset.project, true);
    historyId = action.dataset.artifact;
    artifact = historyId.startsWith('visual:') ? historyId.slice(7) : historyId;
    showDraft({ images: [], title: '', body: '', coverIndex: 0 });
    show(false);
    dialog.showModal();
    void run(async () => {
      const [data, saved] = await Promise.all([
        localRequest('/local-drafts/preview', { artifactId: artifact }),
        localRequest(`/local-drafts?artifactId=${encodeURIComponent(artifact)}`),
      ]);
      drafts = saved;
      showDraft(data);
    });
  });
  publishingPage.addEventListener('click', event => {
    const draft = event.target.closest('[data-publishing-local-draft]');
    const action = draft ?? event.target.closest('[data-publishing-local-plan]');
    if (!event.isTrusted || !action || dialog.open) return;
    resetLocalPublishing(action.dataset.project, Boolean(draft));
    if (draft) {
      showDraft({ images: [], title: '', body: '', coverIndex: 0 });
      show(false);
      dialog.showModal();
      void run(async () => {
        const saved = await localRequest(`/local-drafts/${encodeURIComponent(draft.dataset.publishingLocalDraft)}`);
        drafts = [saved];
        showDraft(saved);
        drafts = await localRequest(`/local-drafts?artifactId=${encodeURIComponent(artifact)}`);
        showDraftOptions();
      });
      return;
    }
    options(field(planForm, 'draftId'), [['', '选择已保存的草稿']], '');
    options(field(planForm, 'savedPlan'), [['', '选择计划']], '');
    show(true); showPlan();
    dialog.showModal();
    void run(() => loadPlanChoices(action.dataset.publishingLocalPlan));
  });
  dialog.addEventListener('cancel', event => { if (busy) event.preventDefault(); });
  close.addEventListener('click', () => { if (!busy) dialog.close(); });
  field(draftForm, 'savedDraft').addEventListener('change', event => {
    if (event.target.value) void run(async () => showDraft(await localRequest(`/local-drafts/${encodeURIComponent(event.target.value)}`)));
    else markDraftDirty();
  });
  draftForm.addEventListener('input', event => {
    if (event.target.name === 'savedDraft' || !draftId) return;
    markDraftDirty();
  });
  draftForm.addEventListener('submit', event => {
    event.preventDefault();
    if (draftSave.disabled) return;
    void run(async () => {
      const data = await localRequest('/local-drafts', {
        artifactId: artifact, imageIndexes: images.map(image => image.imageIndex),
        coverIndex: Number(field(draftForm, 'coverIndex').value),
        title: field(draftForm, 'title').value, body: field(draftForm, 'body').value,
      });
      drafts.unshift(data);
      showDraft(data);
      notice.textContent = '已保存本地草稿。';
    });
  });
  planOpen.addEventListener('click', () => void run(() => loadPlanChoices()));
  planBack.addEventListener('click', () => { if (!planBack.hidden) show(false); });
  field(planForm, 'savedPlan').addEventListener('change', event => {
    if (!event.target.value) return;
    void run(async () => {
      preview = await localRequest(`/local-plans/${encodeURIComponent(event.target.value)}`);
      planRequestId = '';
      entries = [...preview.entries]; planId = preview.id; showPlan();
    });
  });
  document.getElementById('publishing-plan-add').addEventListener('click', () => {
    const draftId = field(planForm, 'draftId').value;
    const label = field(planForm, 'account').value.trim();
    const storeGroup = field(planForm, 'storeGroup').value.trim();
    const when = field(planForm, 'schedule').value;
    if (!draftId || !label || !storeGroup || !when) {
      notice.textContent = '请选择草稿并填写目标账号、店铺分组和北京时间。';
      return;
    }
    entries.push({
      draftId, account: { label, storeGroup, platform: field(planForm, 'platform').value },
      scheduledAt: `${when.slice(0, 16)}+08:00`,
    });
    notice.textContent = ''; planChanged(); showPlan();
  });
  field(planForm, 'planFile').addEventListener('change', event => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    void run(async () => {
      if (file.size > 1024 * 1024) throw new Error('请选择 1 MB 以内的计划文件');
      const input = JSON.parse(await file.text());
      const imported = await localRequest('/local-plans/preview', input);
      planChanged();
      preview = imported;
      entries = [...preview.entries]; showPlan();
    });
  });
  planForm.addEventListener('submit', event => {
    event.preventDefault();
    if (!entries.length) return;
    void run(async () => { preview = await localRequest('/local-plans/preview', { entries }); showPlan(); });
  });
  planSave.addEventListener('click', () => {
    if (planSave.disabled) return;
    void run(async () => {
      planRequestId ||= crypto.randomUUID();
      preview = await localRequest('/local-plans', { entries: preview.entries, requestId: planRequestId });
      planId = preview.id;
      plans = [preview, ...plans.filter(item => item.id !== planId)];
      options(field(planForm, 'savedPlan'), [['', '选择计划'], ...plans.map(item => [item.id, `${item.entries.length} 条 · ${item.createdAt.slice(0, 10)}`])], planId);
      notice.textContent = '已保存本地排期计划。';
      showPlan();
      if (!publishingPage.hidden) wasm.reload_publishing();
    });
  });
}

function bindVisualIngest() {
  const dialog = document.getElementById('visual-ingest-dialog');
  const form = document.getElementById('visual-ingest-form');
  const fields = document.getElementById('visual-ingest-fields');
  const project = form.elements.namedItem('project');
  const sourceKind = form.elements.namedItem('sourceKind');
  const sourceUrl = form.elements.namedItem('url');
  const localChoice = document.getElementById('visual-ingest-local');
  const linkChoice = document.getElementById('visual-ingest-link');
  const readLink = document.getElementById('visual-ingest-read-link');
  const localFile = form.elements.namedItem('localFile');
  const body = form.elements.namedItem('content');
  const close = document.getElementById('visual-ingest-close');
  const prepare = document.getElementById('visual-ingest-prepare');
  const confirm = document.getElementById('visual-ingest-confirm');
  const preview = document.getElementById('visual-ingest-preview');
  const previewBody = document.getElementById('visual-ingest-preview-body');
  const notice = document.getElementById('visual-ingest-notice');
  const receipt = document.getElementById('visual-ingest-result');
  let plan;
  let sourceType = 'text';
  let loadedLink;
  let busy = false;
  function pending(value) {
    busy = fields.disabled = prepare.disabled = confirm.disabled = close.disabled = value;
    confirm.disabled = value || !plan;
  }
  function clearPlan() {
    plan = undefined;
    preview.hidden = confirm.hidden = confirm.disabled = true;
    previewBody.textContent = '';
    notice.textContent = '';
  }
  async function api(path, data) {
    const response = await fetch(path, {
      credentials: 'same-origin', redirect: 'error',
      ...(data ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) } : {}),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || '正文导入未完成');
    return result;
  }
  function route() {
    return '/api/projects/' + encodeURIComponent(project.value) + '/ingest';
  }
  async function recover() {
    if (!project.value) return;
    const result = await api(route() + '/recover', {});
    if (result.recovered) notice.textContent = '已恢复上次导入前的项目正文。';
  }
  function showSource() {
    const local = sourceKind.value === 'local';
    localChoice.hidden = !local;
    linkChoice.hidden = local;
    localFile.disabled = !local;
    sourceUrl.disabled = local;
  }
  sourceKind.addEventListener('change', () => {
    loadedLink = undefined;
    clearPlan();
    showSource();
  });
  sourceUrl.addEventListener('input', () => {
    loadedLink = undefined;
    clearPlan();
  });
  readLink.addEventListener('click', async () => {
    if (busy || !sourceUrl.value.trim() || !sourceUrl.reportValidity()) return;
    clearPlan();
    loadedLink = undefined;
    pending(true);
    notice.textContent = '正在读取链接正文…';
    try {
      const result = await api('/api/ingest/link', { type: sourceKind.value, url: sourceUrl.value });
      loadedLink = result.sourceUrl;
      body.value = result.content;
      notice.textContent = '正文已读出，可编辑后预览。';
    } catch (error) {
      notice.textContent = error.message || '链接读取失败';
    } finally {
      pending(false);
    }
  });
  document.getElementById('visual-ingest-open').addEventListener('click', async () => {
    if (dialog.open) return;
    dialog.showModal();
    clearPlan();
    pending(true);
    notice.textContent = '正在读取项目…';
    try {
      const { projects } = await api('/api/ingest/projects');
      const selected = project.value;
      project.replaceChildren(...projects.map(item => new Option(item.name, item.id)));
      if (projects.some(item => item.id === selected)) project.value = selected;
      notice.textContent = projects.length ? '' : '没有可导入的项目。';
      await recover();
    } catch (error) {
      notice.textContent = error.message || '项目读取失败';
    } finally {
      pending(false);
    }
  });
  project.addEventListener('change', async () => {
    clearPlan();
    pending(true);
    try { await recover(); }
    catch (error) { notice.textContent = error.message || '上次导入需要核对。'; }
    finally { pending(false); }
  });
  body.addEventListener('input', clearPlan);
  localFile.addEventListener('change', async () => {
    const file = localFile.files[0];
    if (!file) return;
    clearPlan();
    pending(true);
    try {
      if (file.size > 2 * 1024 * 1024 || !/\.(md|markdown|txt)$/i.test(file.name)) {
        throw new Error('请选择 2 MiB 以内的 Markdown 或 TXT 文件。');
      }
      body.value = new TextDecoder('utf-8', {fatal:true}).decode(await file.arrayBuffer());
      sourceType = 'markdown';
      notice.textContent = '已读取 ' + file.name + '。';
    } catch (error) {
      localFile.value = '';
      notice.textContent = error instanceof TypeError ? '文件无法按 UTF-8 读取。' : error.message;
    } finally {
      pending(false);
    }
  });
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (busy || !project.value || !body.value.trim()) return;
    clearPlan();
    const target = route();
    if (sourceKind.value !== 'local' && !loadedLink) {
      notice.textContent = '请先读取当前链接正文。';
      return;
    }
    const input = sourceKind.value === 'local'
      ? {type: sourceType, content: body.value}
      : {type: sourceKind.value, content: body.value, sourceUrl: loadedLink};
    pending(true);
    try {
      const result = await api(target + '/preview', input);
      plan = { route: target, input, revision: result.revision, name: result.projectName };
      previewBody.textContent = result.body;
      preview.hidden = confirm.hidden = false;
      preview.open = true;
      notice.textContent = result.replacing
        ? `确认后替换「${plan.name}」的当前正文，上一版会保留。`
        : `确认后写入「${plan.name}」的项目正文。`;
    } catch (error) {
      notice.textContent = error.message || '正文预览失败';
    } finally {
      pending(false);
    }
  });
  confirm.addEventListener('click', async () => {
    if (!plan || busy) return;
    const current = plan;
    pending(true);
    try {
      const saved = await api(current.route, {...current.input, revision: current.revision, confirm: true});
      receipt.textContent = `已导入「${current.name}」的项目正文。`
        + (saved.backupDirectory ? `上一版保存在 ${saved.backupDirectory}。` : '');
      body.value = localFile.value = '';
      sourceUrl.value = '';
      sourceKind.value = 'local';
      loadedLink = undefined;
      sourceType = 'text';
      showSource();
      clearPlan();
      dialog.close();
    } catch (error) {
      clearPlan();
      notice.textContent = error.message || '导入结果待核对，请重新预览。';
    } finally {
      pending(false);
    }
  });
  close.addEventListener('click', () => dialog.close());
  dialog.addEventListener('cancel', event => { if (busy) event.preventDefault(); });
}

function bindHistoryTrash() {
  const dialog = document.getElementById('history-trash-dialog');
  const description = document.getElementById('history-trash-description');
  const files = document.getElementById('history-trash-files');
  const notice = document.getElementById('history-trash-notice');
  const outcome = document.getElementById('history-trash-result');
  const confirm = document.getElementById('history-trash-confirm');
  const cancel = dialog.querySelector('[value="cancel"]');
  let selection;
  let applying = false;
  async function request(route, body) {
    const response = await fetch('/api/history/trash' + route, {
      method: 'POST', credentials: 'same-origin', redirect: 'error',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || '作品回收未完成');
    return result;
  }
  historyDetail.addEventListener('click', async event => {
    const button = event.target.closest('[data-history-trash]');
    if (!button || dialog.open) return;
    const selected = { projectId: button.dataset.project, id: button.dataset.item };
    selection = selected;
    confirm.disabled = true;
    outcome.replaceChildren();
    files.replaceChildren();
    description.textContent = '';
    notice.textContent = '正在核对作品文件…';
    dialog.showModal();
    try {
      const plan = await request('/preview', selected);
      if (selection !== selected || !dialog.open) return;
      selected.revision = plan.revision;
      description.textContent = '将「' + plan.title + '」的以下文件移入废纸篓。';
      for (const name of plan.files) {
        const item = document.createElement('li');
        item.textContent = name;
        files.append(item);
      }
      notice.textContent = '';
      confirm.disabled = false;
    } catch (error) {
      if (selection === selected) notice.textContent = error.message || '无法核对作品文件';
    }
  });
  confirm.addEventListener('click', async () => {
    if (!selection?.revision || applying) return;
    applying = confirm.disabled = cancel.disabled = true;
    notice.textContent = '正在移入废纸篓…';
    try {
      const result = await request('', { ...selection, confirm: true });
      dialog.close();
      wasm.open_history();
      outcome.textContent = `已移入废纸篓 ${result.moved.length} 个文件。`;
      if (result.archiveDirectory) {
        const location = document.createElement('p');
        location.textContent = `回收位置为 ${result.archiveDirectory}`;
        outcome.append(location);
      }
      if (result.failed.length) {
        const list = document.createElement('ul');
        for (const failure of result.failed) {
          const item = document.createElement('li');
          item.textContent = `${failure.name}（${failure.message}）`;
          list.append(item);
        }
        outcome.append(list);
      }
    } catch (error) {
      wasm.open_history();
      notice.textContent = error.message || '请核对作品列表和废纸篓';
    } finally {
      applying = cancel.disabled = false;
    }
  });
  dialog.addEventListener('cancel', event => { if (applying) event.preventDefault(); });
  dialog.addEventListener('close', () => { if (!dialog.open) selection = undefined; });
}

function bindRongjingTemplateEditor() {
  const dialog = document.getElementById('rongjing-template-dialog');
  document.getElementById('rongjing-template-editor').append(dialog);
  const form = document.getElementById('rongjing-template-form');
  const title = document.getElementById('rongjing-template-title');
  const picture = document.getElementById('rongjing-template-picture');
  const image = document.getElementById('rongjing-template-image');
  const markers = document.getElementById('rongjing-template-markers');
  const coordinates = document.getElementById('rongjing-template-points');
  const detect = document.getElementById('rongjing-detect-template');
  const notice = document.getElementById('rongjing-template-notice');
  const resultNotice = document.getElementById('rongjing-template-result');
  const save = form.querySelector('button[type="submit"]');
  const close = document.getElementById('rongjing-close-template');
  const trash = document.getElementById('rongjing-template-trash');
  const trashDialog = document.getElementById('rongjing-template-trash-dialog');
  const trashMessage = document.getElementById('rongjing-template-trash-message');
  let originalName = '';
  let pendingTrash;
  let removing = false;
  const previewPane = document.getElementById('rongjing-template-preview');
  const previewImage = document.getElementById('rongjing-preview-image');
  const previewNotice = document.getElementById('rongjing-preview-notice');
  const viewCorners = document.getElementById('rongjing-view-corners');
  const viewPreview = document.getElementById('rongjing-view-preview');
  const field = name => form.querySelector(`[name="${name}"]`);
  const axes = Array.from({ length: 4 }, (_, index) => [field(`x${index + 1}`), field(`y${index + 1}`)]);
  let background, submissionId, editing, expectedRevision;
  let sample, previewTimer, previewRequest;
  let sampleRevision = 0;
  let previewRevision = 0;
  let showPreview = false;
  let backgroundLoading = false;
  let generation = 0;
  let cornerChanges = 0;
  const points = () => axes.map(pair => pair.every(input => input.value !== '') ? pair.map(input => Number(input.value)) : null);
  const backgroundRef = selected => selected.backgroundId
    ? { backgroundId: selected.backgroundId } : { templateKey: editing, expectedRevision };
  const canvasEmptyHint = document.getElementById('rj-canvas-empty-hint');
  const clearPointsBtn = document.getElementById('rongjing-clear-points');
  const switchView = preview => {
    showPreview = preview;
    picture.hidden = !background || preview;
    previewPane.hidden = !preview;
    if (canvasEmptyHint) canvasEmptyHint.hidden = Boolean(background) || preview;
    viewCorners.setAttribute('aria-pressed', String(!preview));
    viewPreview.setAttribute('aria-pressed', String(preview));
  };
  const refreshPreview = () => {
    const revision = ++previewRevision;
    clearTimeout(previewTimer);
    previewRequest?.abort();
    previewImage.hidden = true;
    previewImage.removeAttribute('src');
    if (!sample || !background || backgroundLoading) {
      viewPreview.disabled = true;
      if (showPreview) switchView(false);
      return;
    }
    viewPreview.disabled = false;
    const corners = points();
    if (corners.some(point => !point || point.some(value => !Number.isFinite(value)))) {
      previewNotice.textContent = '请先标记四角。';
      return;
    }
    previewNotice.textContent = '正在生成预览…';
    const body = {
      ...backgroundRef(background), sourceBackgroundId: sample, points: corners,
      templateType: field('templateType').value, fit: 'stretch',
      outputWidth: Number(field('outputWidth').value), outputHeight: Number(field('outputHeight').value),
    };
    previewTimer = setTimeout(async () => {
      const request = new AbortController();
      previewRequest = request;
      try {
        const response = await fetch('/api/rongjing/previews', {
          method: 'POST', credentials: 'same-origin', redirect: 'error', signal: request.signal,
          headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
        });
        const data = await response.json();
        if (revision !== previewRevision || !dialog.open) return;
        if (!response.ok || !/^[0-9a-f-]{36}$/.test(data.previewId ?? '')) {
          previewNotice.textContent = data.error || '合成预览失败';
          return;
        }
        previewImage.hidden = false;
        previewImage.src = `/api/rongjing/previews/${data.previewId}`;
        previewNotice.textContent = data.cacheNotice || '';
      } catch {
        if (revision === previewRevision && dialog.open) previewNotice.textContent = '合成预览失败';
      }
    }, 300);
  };
  const draw = () => {
    markers.replaceChildren();
    refreshPreview();
    const pts = points();
    document.querySelectorAll('#rj-corners-pills [data-corner-pill]').forEach((pill, i) => {
      pill.classList.toggle('is-set', Boolean(pts[i]));
    });
    if (!background) return;
    pts.forEach((point, index) => {
      if (!point) return;
      const [x, y] = point;
      if (!(x >= 0 && y >= 0 && x < background.width && y < background.height)) return;
      const marker = document.createElement('span');
      marker.style.left = `${x / background.width * 100}%`;
      marker.style.top = `${y / background.height * 100}%`;
      marker.textContent = String(index + 1);
      markers.append(marker);
    });
  };
  const resetBackground = () => {
    background = null;
    coordinates.disabled = true;
    detect.disabled = false;
    picture.hidden = true;
    image.removeAttribute('src');
    for (const pair of axes) for (const field of pair) field.value = '';
    draw();
  };

  const showEditor = key => {
    const expected = ++generation;
    editing = key;
    expectedRevision = null;
    originalName = '';
    trash.hidden = true;
    resultNotice.textContent = '';
    title.textContent = '模板信息';
    form.reset();
    sample = null;
    sampleRevision++;
    backgroundLoading = false;
    switchView(false);
    resetBackground();
    notice.textContent = '';
    save.disabled = Boolean(editing);
    field('background').disabled = Boolean(editing);
    field('background').required = !editing;
    submissionId = editing ? undefined : crypto.randomUUID();
    for (const card of document.querySelectorAll('#rongjing-templates .rongjing-card')) {
      card.classList.toggle('is-selected', Boolean(key && card.dataset.rongjingCard === key));
    }
    const templateMode = rongjingPage.querySelector('button[data-rongjing-mode="templates"]');
    if (rongjingPage.dataset.rongjingMode !== 'templates') templateMode.click();
    if (!dialog.open) dialog.show();
    return expected;
  };
  const showBackground = (data, url) => {
    background = data;
    image.src = url;
    switchView(false);
    coordinates.disabled = false;
    detect.disabled = false;
    draw();
  };
  document.getElementById('rongjing-new-template').addEventListener('click', () => showEditor(null));
  document.getElementById('rj-tpl-create-btn')?.addEventListener('click', () => showEditor(null));
  clearPointsBtn?.addEventListener('click', () => {
    for (const pair of axes) for (const inp of pair) inp.value = '';
    draw();
  });
  document.getElementById('rj-tpl-batch-trash-btn')?.addEventListener('click', () => {
    if (editing && expectedRevision && !trash.hidden) {
      trash.click();
    } else {
      notice.textContent = '请先在模板库点击要删除的模板，再点移入回收区。';
    }
  });
  if (!dialog.open) showEditor(null);
  document.getElementById('rongjing-output').addEventListener('click', async event => {
    const button = event.target.closest('[data-rongjing-use-background]');
    if (!button || dialog.open) return;
    const path = button.dataset.rongjingUseBackground;
    if (!/^\/api\/projects\/[a-f0-9-]+\/rongjing\/jobs\/[a-f0-9-]+\/results\/\d+$/.test(path)) return;
    const expected = showEditor(null);
    save.disabled = field('background').disabled = true;
    backgroundLoading = true;
    notice.textContent = '正在读取生成的背景图…';
    try {
      const source = await fetch(path, {credentials:'same-origin',redirect:'error'});
      if (!source.ok) throw new Error('生成的背景图无法读取');
      const picture = await source.blob();
      if (generation !== expected || !dialog.open) return;
      const response = await fetch('/api/rongjing/backgrounds', {method:'POST',credentials:'same-origin',redirect:'error',
        headers:{'Content-Type':'application/octet-stream'},body:picture});
      const data = await response.json();
      if (generation !== expected || !dialog.open) return;
      if (!response.ok || !data.backgroundId || !data.width || !data.height) throw new Error(data.error || '背景图导入失败');
      field('background').required = false;
      showBackground(data, '/api/rongjing/backgrounds/' + encodeURIComponent(data.backgroundId));
      notice.textContent = '已导入背景图，请标记四角。';
    } catch (error) {
      if (generation === expected && dialog.open) notice.textContent = error instanceof Error ? error.message : '背景图无法读取';
    } finally {
      if (generation === expected) {
        save.disabled = field('background').disabled = false;
        backgroundLoading = false;
        refreshPreview();
      }
    }
  });
  document.getElementById('rongjing-templates').addEventListener('click', async event => {
    const edit = event.target.closest('[data-rongjing-edit]');
    if (!edit) return;
    const key = edit.dataset.rongjingEdit;
    const expected = showEditor(key);
    notice.textContent = '正在读取模板…';
    const path = `/api/rongjing/templates/${encodeURIComponent(key)}`;
    try {
      const response = await fetch(path, { credentials: 'same-origin', redirect: 'error' });
      const { template, error } = await response.json();
      if (generation !== expected || !dialog.open) return;
      if (!response.ok || template?.key !== key || !template.revision || !template.width || !template.height) {
        notice.textContent = error || '模板无法读取';
        return;
      }
      expectedRevision = template.revision;
      originalName = template.name;
      trash.hidden = false;
      for (const name of ['name', 'category', 'templateType', 'outputWidth', 'outputHeight']) {
        field(name).value = template[name] ?? '';
      }
      template.points.forEach(([x, y], index) => {
        axes[index][0].value = String(x);
        axes[index][1].value = String(y);
      });
      showBackground(template, `${path}/background?revision=${encodeURIComponent(template.revision)}`);
      notice.textContent = '';
      save.disabled = false;
      field('background').disabled = false;
    } catch {
      if (generation === expected) notice.textContent = '模板无法读取';
    }
  });
  close.addEventListener('click', () => dialog.close());
  dialog.addEventListener('cancel', event => { if (removing) event.preventDefault(); });
  trash.addEventListener('click', () => {
    if (!editing || !expectedRevision || save.disabled || removing || trashDialog.open) return;
    pendingTrash = { key: editing, revision: expectedRevision, generation };
    trashMessage.textContent = '将「' + originalName + '」移入回收区。';
    trashDialog.returnValue = '';
    trashDialog.showModal();
  });
  trashDialog.addEventListener('close', async () => {
    const selection = pendingTrash;
    pendingTrash = undefined;
    if (trashDialog.returnValue !== 'confirm' || !selection || !dialog.open
        || selection.generation !== generation || removing) return;
    removing = close.disabled = save.disabled = trash.disabled = true;
    notice.textContent = '正在移入回收区…';
    try {
      const response = await fetch('/api/rongjing/templates/' + encodeURIComponent(selection.key) + '/trash', {
        method: 'POST', credentials: 'same-origin', redirect: 'error',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirm: true, expectedKey: selection.key, expectedRevision: selection.revision }),
      });
      const data = await response.json();
      if (!response.ok || data.ok !== true) {
        notice.textContent = data.error || '模板未能移入回收区';
        return;
      }
      wasm.refresh_rongjing_templates();
      dialog.close();
      resultNotice.textContent = '模板已移入回收区。';
    } catch {
      wasm.refresh_rongjing_templates();
      notice.textContent = '未收到移入确认，请核对模板列表。';
    } finally {
      removing = close.disabled = save.disabled = trash.disabled = false;
    }
  });
  dialog.addEventListener('close', () => {
    generation++;
    sampleRevision++;
    sample = null;
    refreshPreview();
  });
  viewCorners.addEventListener('click', () => switchView(false));
  viewPreview.addEventListener('click', () => switchView(true));
  previewImage.addEventListener('error', () => {
    if (previewImage.hidden || !dialog.open) return;
    previewImage.hidden = true;
    previewNotice.textContent = '预览图片无法读取，请重新选择试样图后生成。';
  });
  field('previewSource').addEventListener('change', async event => {
    const file = event.target.files?.[0];
    const revision = ++sampleRevision;
    sample = null;
    refreshPreview();
    if (!file?.size || file.size > 20 * 1024 * 1024) {
      notice.textContent = '请选择 20 MB 以内的试样图';
      return;
    }
    notice.textContent = '正在读取试样图…';
    try {
      const response = await fetch('/api/rongjing/preview-sources', {
        method: 'POST', credentials: 'same-origin', redirect: 'error',
        headers: { 'Content-Type': 'application/octet-stream' }, body: file,
      });
      const data = await response.json();
      if (revision !== sampleRevision || !dialog.open) return;
      if (!response.ok || !data.backgroundId) {
        notice.textContent = data.error || '试样图无法读取';
        return;
      }
      sample = data.backgroundId;
      notice.textContent = '';
      refreshPreview();
      if (background && points().every(point => point)) switchView(true);
    } catch {
      if (revision === sampleRevision && dialog.open) notice.textContent = '试样图无法读取';
    }
  });
  field('background').addEventListener('change', async event => {
    const file = event.target.files?.[0];
    const expected = ++generation;
    if (!file?.size || file.size > 20 * 1024 * 1024) {
      notice.textContent = '请选择 20 MB 以内的背景图';
      detect.disabled = false;
      backgroundLoading = false;
      save.disabled = Boolean(editing && !background);
      refreshPreview();
      return;
    }
    notice.textContent = '正在读取背景…';
    save.disabled = true;
    detect.disabled = true;
    backgroundLoading = true;
    refreshPreview();
    try {
      const result = await fetch('/api/rongjing/backgrounds', {
        method: 'POST', credentials: 'same-origin', redirect: 'error',
        headers: { 'Content-Type': 'application/octet-stream' }, body: file,
      });
      const data = await result.json();
      if (generation !== expected || !dialog.open) return;
      if (!result.ok || !data.backgroundId || !data.width || !data.height) {
        notice.textContent = data.error || '背景图无法读取';
        return;
      }
      resetBackground();
      showBackground(data, `/api/rongjing/backgrounds/${encodeURIComponent(data.backgroundId)}`);
      notice.textContent = '';
    } catch {
      if (generation === expected) notice.textContent = '背景图无法读取';
    } finally {
      if (generation === expected) {
        save.disabled = false;
        detect.disabled = false;
        backgroundLoading = false;
        refreshPreview();
      }
    }
  });
  detect.addEventListener('click', async () => {
    if (!background || detect.disabled || save.disabled) return;
    const expected = generation;
    const expectedChanges = cornerChanges;
    const selected = background;
    const templateType = field('templateType').value;
    detect.disabled = true;
    notice.textContent = '正在识别四角…';
    try {
      const result = await fetch('/api/rongjing/detect', {
        method: 'POST', credentials: 'same-origin', redirect: 'error',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...backgroundRef(selected),
          templateType,
        }),
      });
      const data = await result.json();
      if (generation !== expected || selected !== background || !dialog.open || save.disabled) return;
      if (cornerChanges !== expectedChanges || field('templateType').value !== templateType) {
        notice.textContent = '';
        return;
      }
      if (!result.ok || data.width !== selected.width || data.height !== selected.height || data.points?.length !== 4) {
        notice.textContent = data.error || '未识别到四个边角，请手动标记';
        return;
      }
      data.points.forEach(([x, y], index) => {
        axes[index][0].value = String(Math.round(x * 10) / 10);
        axes[index][1].value = String(Math.round(y * 10) / 10);
      });
      draw();
      notice.textContent = '已标记四角，可微调后保存。';
    } catch {
      if (generation === expected && dialog.open) notice.textContent = '自动识别失败，请手动标记四角';
    } finally {
      if (generation === expected) detect.disabled = false;
    }
  });
  image.addEventListener('click', event => {
    const next = points().findIndex(point => !point);
    if (next < 0 || !background) return;
    const rect = image.getBoundingClientRect();
    const x = (event.clientX - rect.left) * background.width / rect.width;
    const y = (event.clientY - rect.top) * background.height / rect.height;
    axes[next][0].value = String(Math.floor(Math.max(0, Math.min(background.width - 1, x))));
    axes[next][1].value = String(Math.floor(Math.max(0, Math.min(background.height - 1, y))));
    cornerChanges++;
    draw();
  });
  coordinates.addEventListener('input', event => {
    if (!/^[xy][1-4]$/.test(event.target.name)) {
      if (event.target.name === 'outputWidth' || event.target.name === 'outputHeight') refreshPreview();
      return;
    }
    cornerChanges++;
    draw();
  });
  field('templateType').addEventListener('change', refreshPreview);
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (save.disabled || removing) return;
    const corners = points();
    if (!background || corners.some(point => point === null)) {
      notice.textContent = '请先选择背景并标记四角';
      return;
    }
    const expected = generation;
    const body = {
      name: field('name').value, category: field('category').value, templateType: field('templateType').value,
      backgroundId: background.backgroundId, points: corners, submissionId, expectedRevision: expectedRevision ?? undefined,
      outputWidth: Number(field('outputWidth').value), outputHeight: Number(field('outputHeight').value),
    };
    save.disabled = true;
    field('background').disabled = true;
    try {
      const path = editing ? `/api/rongjing/templates/${encodeURIComponent(editing)}` : '/api/rongjing/templates';
      const result = await fetch(path, {
        method: editing ? 'PUT' : 'POST', credentials: 'same-origin', redirect: 'error',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      const data = await result.json();
      if (result.ok && data.template?.key) {
        wasm.refresh_rongjing_templates();
        if (generation === expected && dialog.open) dialog.close();
      } else if (generation === expected) {
        notice.textContent = data.error || '模板未保存，请重试';
      }
    } catch {
      if (generation === expected) notice.textContent = '未收到保存确认，可以重试';
    } finally {
      if (generation === expected) {
        save.disabled = false;
        field('background').disabled = false;
      }
    }
  });
}

function bindRongjingBackup() {
  const button = document.getElementById('rongjing-backup-start');
  const panel = document.getElementById('rongjing-backup-result');
  const notice = document.getElementById('rongjing-backup-notice');
  const download = document.getElementById('rongjing-backup-download');
  button.addEventListener('click', async () => {
    if (button.disabled) return;
    button.disabled = true;
    panel.hidden = false;
    download.hidden = true;
    download.removeAttribute('href');
    notice.textContent = '正在生成模板备份…';
    try {
      const response = await fetch('/api/rongjing/backups', {method:'POST', credentials:'same-origin', redirect:'error'});
      const result = await response.json();
      const expected = '/api/rongjing/backups/' + result.backupId + '/content';
      if (!response.ok || !/^[a-f0-9-]{36}$/.test(result.backupId) || result.downloadUrl !== expected) {
        throw new Error(result.error || '融景模板备份未生成');
      }
      download.href = expected;
      download.download = 'tuyan-rongjing-' + result.backupId + '.zip';
      download.hidden = false;
      notice.textContent = '备份已生成。';
    } catch (error) {
      notice.textContent = error instanceof Error ? error.message : '融景备份失败';
    } finally {
      button.disabled = false;
    }
  });
}

function bindRongjingCache() {
  const opener = document.getElementById('rongjing-cache-open');
  const dialog = document.getElementById('rongjing-cache-dialog');
  const days = document.getElementById('rongjing-cache-days');
  const auto = document.getElementById('rongjing-cache-auto');
  const save = document.getElementById('rongjing-cache-save');
  const statsButton = document.getElementById('rongjing-cache-stats');
  const previewButton = document.getElementById('rongjing-cache-preview');
  const notice = document.getElementById('rongjing-cache-notice');
  const output = document.getElementById('rongjing-cache-result');
  const confirmation = document.getElementById('rongjing-cache-confirmation');
  const confirm = document.getElementById('rongjing-cache-confirm');
  const apply = document.getElementById('rongjing-cache-apply');
  const close = document.getElementById('rongjing-cache-close');
  let generation=0;
  let planId = '';
  let committing = false;
  let preferencesReady = false;
  const number=new Intl.NumberFormat('zh-CN',{maximumFractionDigits:1});
  const size=bytes=>bytes>=1048576?number.format(bytes/1048576)+' MiB':number.format(bytes/1024)+' KiB';
  function busy(active) {
    days.disabled = statsButton.disabled = previewButton.disabled = active;
    auto.disabled = save.disabled = active || !preferencesReady;
  }
  function retentionDays() {
    const value = Number(days.value);
    if (Number.isInteger(value) && value >= 1 && value <= 365) return value;
    notice.textContent = '请输入 1 到 365 天。';
    return null;
  }
  function setPlan(id = '') {
    planId = id;
    confirm.checked = false;
    confirmation.hidden = apply.hidden = !id;
    apply.disabled = true;
  }
  async function inspect(preview) {
    const retention = retentionDays();
    if (retention === null) return;
    const expected=++generation;
    busy(true);
    setPlan();
    output.replaceChildren();
    notice.textContent=preview?'正在核对可清理的过期预览…':'正在统计预览缓存…';
    try {
      const response=await fetch(preview?'/api/rongjing/cache/preview':'/api/rongjing/cache?days='+retention, {
        method:preview?'POST':'GET',credentials:'same-origin',redirect:'error',
        ...(preview?{headers:{'Content-Type':'application/json'},body:JSON.stringify({days:retention})}:{})
      });
      const result=await response.json();
      if(generation!==expected||!dialog.open)return;
      if(!response.ok)throw new Error(result.error||'无法读取预览缓存');
      const stats=preview?result.stats:result;
      const report=document.createElement('p');
      report.textContent='预览 '+stats.totalCount+' 项（'+size(stats.totalBytes)+'），过期 '+stats.expiredCount+' 项（'
        +size(stats.expiredBytes)+'），正在使用 '+stats.activeCount+' 项，归属待核对 '+stats.rejectedCount+' 项。';
      output.append(report);
      if(preview&&result.entries.length){
        const detail=document.createElement('details');
        const summary=document.createElement('summary');
        summary.textContent='可清理的预览 '+result.entries.length+' 项';
        const list=document.createElement('ul');
        for(const entry of result.entries){
          const item=document.createElement('li');
          item.textContent=entry.id+' · '+size(entry.bytes);
          list.append(item);
        }
        detail.append(summary,list);
        output.append(detail);
        setPlan(result.planId);
      }
      notice.textContent=preview?'清理预览已生成。':'';
    } catch(error) {
      if(generation===expected)notice.textContent=error instanceof Error?error.message:'无法读取预览缓存';
    } finally {
      if(generation===expected)busy(false);
    }
  }
  async function preferences(writing) {
    if (writing && !preferencesReady) return;
    const retention = writing ? retentionDays() : null;
    if (writing && retention === null) return;
    const expected = ++generation;
    const status = writing ? '正在保存缓存设置…' : '正在读取缓存设置…';
    const failure = writing ? '无法保存缓存设置' : '无法读取缓存设置';
    committing = close.disabled = writing;
    busy(true);
    setPlan();
    output.replaceChildren();
    notice.textContent = status;
    try {
      const response = await fetch('/api/rongjing/cache/preferences', {
        method: writing ? 'POST' : 'GET', credentials: 'same-origin', redirect: 'error',
        ...(writing ? {headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({autoCleanup: auto.checked, retentionDays: retention})} : {})
      });
      const result = await response.json();
      if (generation !== expected || !dialog.open) return;
      if (!response.ok) throw new Error(result.error || failure);
      days.value = result.retentionDays;
      auto.checked = result.autoCleanup === true;
      preferencesReady = true;
      notice.textContent = writing ? '缓存设置已保存。' : '';
    } catch (error) {
      if (generation === expected) notice.textContent = error instanceof Error ? error.message : failure;
    } finally {
      if (generation === expected) {
        committing = close.disabled = false;
        busy(false);
      }
    }
  }
  apply.addEventListener('click', async () => {
    if (!planId || !confirm.checked || committing) return;
    const id = planId;
    setPlan();
    committing = true;
    close.disabled = true;
    busy(true);
    notice.textContent = '正在清理本次确认的过期预览…';
    try {
      const response = await fetch('/api/rongjing/cache/commit', {
        method:'POST', credentials:'same-origin', redirect:'error',
        headers:{'Content-Type':'application/json'}, body:JSON.stringify({planId:id,confirm:true})
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || '请重新统计并核对清理结果');
      output.replaceChildren();
      notice.textContent = '已清理 ' + result.removedCount + ' 项预览（' + size(result.removedBytes)
        + '）。预览统计中的其余 ' + result.retainedCount + ' 项已保留。';
      if (result.errors.length) {
        const summary = document.createElement('p');
        summary.textContent = result.errors.length + ' 项需要核对。清理编号 ' + id + '。';
        const errors = document.createElement('ul');
        for (const error of result.errors) {
          const item = document.createElement('li');
          item.textContent = error;
          errors.append(item);
        }
        output.append(summary, errors);
      }
    } catch (error) {
      notice.textContent = error instanceof Error ? error.message : '请重新统计并核对清理结果';
    } finally {
      committing = false;
      close.disabled = false;
      busy(false);
    }
  });
  opener.addEventListener('click',()=>{
    if (dialog.open) return;
    generation++;
    output.replaceChildren();
    notice.textContent='';
    setPlan();
    preferencesReady = false;
    days.value = days.defaultValue;
    auto.checked = false;
    dialog.showModal();
    void preferences(false);
  });
  dialog.addEventListener('close',()=>{generation++;});
  dialog.addEventListener('cancel',event=>{if(committing)event.preventDefault();});
  confirm.addEventListener('change',()=>{apply.disabled=!planId||!confirm.checked;});
  days.addEventListener('change',()=>{setPlan();output.replaceChildren();notice.textContent='';});
  save.addEventListener('click',()=>void preferences(true));
  statsButton.addEventListener('click',()=>void inspect(false));
  previewButton.addEventListener('click',()=>void inspect(true));
}

function bindRongjingRestorePreview() {
  const button = document.getElementById('rongjing-restore-start');
  const dialog = document.getElementById('rongjing-restore-dialog');
  const file = document.getElementById('rongjing-restore-file');
  const mode = document.getElementById('rongjing-restore-mode');
  const notice = document.getElementById('rongjing-restore-notice');
  const changes = document.getElementById('rongjing-restore-changes');
  const confirmation=document.getElementById('rongjing-restore-confirmation');
  const confirm=document.getElementById('rongjing-restore-confirm');
  const closed=document.getElementById('rongjing-restore-closed');
  const apply=document.getElementById('rongjing-restore-apply');
  const close=document.getElementById('rongjing-restore-close');
  const confirmLabel=document.getElementById('rongjing-restore-confirm-label');
  const recoveryChoice=document.getElementById('rongjing-recovery-choice');
  const recoverySelect=document.getElementById('rongjing-recovery-id');
  let uploaded,ready;
  let waiting=false,committing=false;
  let pending=[],statusLoaded=false;
  let generation = 0;
  function recovery() {
    return pending.find(record=>record.transactionId===recoverySelect.value && record.canRollback);
  }
  function update() {
    const selected=recovery();
    file.disabled=mode.disabled=waiting||!statusLoaded||pending.length>0;
    close.disabled=committing;
    recoveryChoice.hidden=pending.length===0;
    recoverySelect.disabled=waiting;
    confirmation.hidden=apply.hidden=!ready&&!selected;
    apply.textContent=selected?'回滚未完成恢复':'确认恢复';
    confirmLabel.textContent=selected?'已核对这笔未完成的恢复':'已核对预览中的变更';
    confirm.disabled=closed.disabled=waiting;
    apply.disabled=waiting||(!ready&&!selected)||!confirm.checked||!closed.checked;
  }
  function busy(active) {waiting=active; update();}
  function clearPlan() {ready=undefined;confirm.checked=closed.checked=false;update();}
  async function send(path, type, body) {
    const response = await fetch(path,{method:'POST',credentials:'same-origin',redirect:'error',
      headers:{'Content-Type':type},body});
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || '无法读取恢复预览');
    return data;
  }
  async function loadPending(expected,keepNotice=false) {
    const response=await fetch('/api/rongjing/restores/pending',{credentials:'same-origin',redirect:'error'});
    const data=await response.json();
    if (!response.ok || !Array.isArray(data.restores)) throw new Error(data.error||'未完成恢复的状态无法读取');
    if(generation!==expected||!dialog.open)return;
    if(!data.restores.every(row=>/^[a-f0-9-]{36}$/.test(row.transactionId)))throw new Error('恢复记录编号无效');
    pending=data.restores;
    const phases={applying:'文件未全部写入',preferences:'偏好写入待核对',rolling_back:'回滚中断',recovery_required:'需要核对'};
    recoverySelect.replaceChildren(...pending.map(row=>new Option(
      row.transactionId + ' · ' + (phases[row.status]||'旧版记录'),row.transactionId)));
    statusLoaded=true;
    if(!keepNotice) {
      notice.textContent=pending.length ? (recovery()
        ? '检测到未完成的恢复。确认后可还原保留的原件。'
        : '此恢复记录需在原工作台版本处理。') : '';
    }
    update();
  }
  async function preview(expected) {
    if (!uploaded) return;
    clearPlan();
    const selected = mode.value;
    notice.textContent = '正在核对备份与本机模板…';
    changes.replaceChildren();
    const plan = await send('/api/rongjing/restores/preview','application/json',
      JSON.stringify({archiveId:uploaded.archiveId,mode:selected}));
    if (generation !== expected || !dialog.open) return;
    if (plan.archiveSha256 !== uploaded.sha256 || plan.mode !== selected) throw new Error('恢复预览与上传备份不一致');
    for (const [key,label] of Object.entries({added:'新增',skipped:'跳过',replaced:'替换',removed:'移出'})) {
      const items = plan.changes[key];
      const section = document.createElement('details');
      const summary = document.createElement('summary');
      summary.textContent = label + ' ' + items.length + ' 项';
      const list = document.createElement('ul');
      for (const item of items) {
        const row = document.createElement('li');
        row.textContent = item.replace(/^templates\//,'模板 / ').replace(/^collages\//,'拼图模板 / ');
        list.append(row);
      }
      section.append(summary,list);
      changes.append(section);
    }
    const prefs = document.createElement('p');
    const {before,after}=plan.preferences;
    const cleanup = value => value ? '开启' : '关闭';
    prefs.textContent = '缓存保留 ' + before.cache.retentionDays + ' → ' + after.cache.retentionDays
      + ' 天，自动清理 ' + cleanup(before.cache.autoCleanup) + ' → ' + cleanup(after.cache.autoCleanup)
      + '，背景模型 ' + before.ai.model + ' → ' + after.ai.model;
    changes.append(prefs);
    if(!/^[a-f0-9-]{36}$/.test(plan.planId))throw new Error('恢复预览编号无效');
    ready=plan.planId;
    update();
    notice.textContent = '预览已生成。';
  }
  button.addEventListener('click',async()=>{
    if (dialog.open) return;
    const expected=++generation;
    uploaded = undefined;
    clearPlan();
    mode.value = 'merge';
    file.value = '';
    changes.replaceChildren();
    pending=[];
    statusLoaded=false;
    notice.textContent='正在检查未完成的恢复…';
    busy(true);
    dialog.showModal();
    try { await loadPending(expected); }
    catch(error) {if(generation===expected)notice.textContent=error instanceof Error?error.message:'恢复状态读取失败';}
    finally {if(generation===expected)busy(false);}
  });
  dialog.addEventListener('close',()=>{generation++;});
  dialog.addEventListener('cancel',event=>{if(committing)event.preventDefault();});
  file.addEventListener('change',async()=>{
    const chosen=file.files[0];
    file.value='';
    if(!chosen) return;
    const expected=++generation;
    uploaded=undefined;
    clearPlan();
    changes.replaceChildren();
    if(chosen.size>512*1024*1024){notice.textContent='备份 ZIP 最多 512 MiB。';return;}
    busy(true);
    notice.textContent='正在读取备份…';
    try {
      const result=await send('/api/rongjing/restore-uploads','application/zip',chosen);
      if (generation!==expected || !dialog.open) return;
      if (!/^[a-f0-9-]{36}$/.test(result.archiveId)||!/^[a-f0-9]{64}$/.test(result.sha256)) throw new Error('备份上传回执无效');
      uploaded=result;
      await preview(expected);
    } catch(error) {
      if (generation===expected) notice.textContent=error instanceof Error?error.message:'无法读取恢复预览';
    } finally {
      if (generation===expected) busy(false);
    }
  });
  mode.addEventListener('change',async()=>{
    if(!uploaded) return;
    const expected=++generation;
    busy(true);
    try { await preview(expected); }
    catch(error) { if(generation===expected)notice.textContent=error instanceof Error?error.message:'无法读取恢复预览'; }
    finally { if(generation===expected)busy(false); }
  });
  confirm.addEventListener('change',update);
  closed.addEventListener('change',update);
  recoverySelect.addEventListener('change',()=>{
    clearPlan();
    notice.textContent=recovery()?'确认后将用保留的原件回滚。':'此恢复记录需在原工作台版本处理。';
  });
  apply.addEventListener('click',async()=>{
    if (apply.disabled) return;
    const selected=recovery();
    const planId=ready;
    if(!selected&&!planId)return;
    const expected=++generation;
    committing=true;
    busy(true);
    notice.textContent=selected?'正在回滚未完成的恢复…':'正在恢复融景模板…';
    try {
      const input=selected?{transactionId:selected.transactionId}:{planId};
      const path=selected?'/api/rongjing/restores/rollback':'/api/rongjing/restores/commit';
      const result=await send(path,'application/json',
        JSON.stringify({...input,confirm:confirm.checked,otherInstancesClosed:closed.checked}));
      if (generation!==expected) return;
      clearPlan();
      if(result.status==='restored'){
        notice.textContent='已恢复，原件副本保留在本机。';
        wasm.refresh_rongjing_templates();
        document.dispatchEvent(new Event('rongjing-restored'));
      }else if(result.status==='rolled_back'){
        notice.textContent=(selected?'已回滚，原件已还原。':'恢复失败，已还原原件。')+(result.error||'');
        if(selected){wasm.refresh_rongjing_templates();document.dispatchEvent(new Event('rongjing-restored'));}
      }else{
        notice.textContent=(result.error || '恢复状态需要核对') + (result.recoveryId ? '。恢复编号 ' + result.recoveryId : '');
      }
      if (selected||result.status==='recovery_required') {
        statusLoaded=false;
        await loadPending(expected,true);
      }
    } catch(error) {
      if (generation===expected) {
        clearPlan();
        notice.textContent=error instanceof Error?error.message:'恢复结果待核对';
      }
    } finally {
      if (generation===expected){committing=false;busy(false);}
    }
  });
}

function renderAttachments(files, disabled) {
  attachmentList.replaceChildren(...files.map((file, index) => {
    const row = document.createElement('div');
    if (file.preview) {
      const image = document.createElement('img');
      image.src = file.preview;
      image.alt = '';
      image.addEventListener('error', () => image.remove(), { once: true });
      row.append(image);
    }
    const label = document.createElement('span');
    label.textContent = file.skill ? `技能 · ${file.name}` : file.knowledgeReference ? `知识引用 · ${file.name}` : file.name;
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.textContent = '移除';
    remove.disabled = disabled;
    const selection = composerSelection;
    remove.addEventListener('click', () => changeAttachments(selection, { remove: index }));
    row.append(label, remove);
    return row;
  }));
}

try {
  const code = new URLSearchParams(location.hash.slice(1)).get('workbench-launch');
  if (code) {
    history.replaceState(null, '', location.pathname + location.search);
    const session = await fetch('/_desktop/session', {
      method: 'POST', headers: { 'x-tuyan-launch': code }, credentials: 'same-origin', redirect: 'error',
    });
    if (!session.ok) throw new Error('工作台会话未建立');
  }
  const { instance } = await WebAssembly.instantiateStreaming(fetch('/workbench.wasm'), { workbench_dom: dom });
  wasm = instance.exports;
  const dialog = document.getElementById('thread-action-dialog');
  const title = document.getElementById('thread-action-title');
  const field = document.getElementById('thread-name-field');
  const name = document.getElementById('thread-name');
  const description = document.getElementById('thread-action-description');
  let pendingAction;
  const manageThread = input => transfer(JSON.stringify(input), (ptr, len) => wasm.manage_thread(ptr, len));
  const runThreadAction = target => {
    const { id, action } = target.dataset;
    if (action === 'restore') { manageThread({ id, action }); return; }
    pendingAction = { id, action };
    const rename = action === 'rename';
    title.textContent = rename ? '重命名会话' : '归档会话';
    field.hidden = !rename;
    name.required = rename;
    name.value = rename ? target.parentElement.querySelector('[data-thread]').textContent : '';
    description.hidden = rename;
    dialog.returnValue = 'cancel';
    dialog.showModal();
    if (rename) name.select();
  };
  const clickThread = event => {
    const target = event.target.closest('button[data-thread], button[data-action]');
    if (!target) return;
    if (target.dataset.thread) {
      transfer(target.dataset.thread, (ptr, len) => wasm.open_thread(ptr, len));
      return;
    }
    runThreadAction(target);
  };
  const showThreadMenu = (row, anchor, x, y) => {
    const actions = [...(row?.querySelectorAll('button[data-action]') ?? [])];
    const threadBtn = row?.querySelector('button[data-thread]');
    if (!actions.length && !threadBtn) return;
    closeThreadMenu();
    menuRow = row;
    menuAnchor = anchor;
    const items = [];
    if (threadBtn?.dataset.thread && typeof window.__workbenchTogglePin === 'function') {
      const tid = threadBtn.dataset.thread;
      const isPinned = typeof window.__workbenchIsPinned === 'function' && window.__workbenchIsPinned(tid);
      const pinBtn = document.createElement('button');
      pinBtn.type = 'button';
      pinBtn.setAttribute('role', 'menuitem');
      pinBtn.textContent = isPinned ? '取消置顶' : '置顶会话';
      pinBtn.addEventListener('click', () => {
        closeThreadMenu(true);
        void window.__workbenchTogglePin(tid, threadBtn.textContent || '新会话', row.dataset.cwd || '');
      });
      items.push(pinBtn);
    }
    for (const action of actions) {
      const button = document.createElement('button');
      button.type = 'button';
      button.setAttribute('role', 'menuitem');
      button.textContent = action.textContent;
      button.addEventListener('click', () => {
        if (menuRow !== row || !action.isConnected) { closeThreadMenu(); return; }
        closeThreadMenu(true);
        runThreadAction(action);
      });
      items.push(button);
    }
    threadMenu.replaceChildren(...items);
    threadMenu.hidden = false;
    if (anchor === threadMenuTrigger) threadMenuTrigger.setAttribute('aria-expanded', 'true');
    const { width, height } = threadMenu.getBoundingClientRect();
    threadMenu.style.left = `${Math.max(8, Math.min(x, window.innerWidth - width - 8))}px`;
    threadMenu.style.top = `${Math.max(8, Math.min(y, window.innerHeight - height - 8))}px`;
    threadMenu.querySelector('button')?.focus({ preventScroll: true });
  };
  const showRowMenu = (event, keyboard) => {
    const row = event.target.closest('.session-row');
    if (!row || (keyboard && event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10'))) return;
    const anchor = row.querySelector('button[data-thread]');
    if (!anchor) return;
    const box = anchor.getBoundingClientRect();
    event.preventDefault();
    showThreadMenu(row, anchor, keyboard ? box.left : event.clientX, keyboard ? box.bottom : event.clientY);
  };
  threadList.addEventListener('click', clickThread);
  sessionSearch.addEventListener('input', filterConversationList);
  composerQuota.addEventListener('toggle', () => { if (composerQuota.open) void refreshComposerQuota(); });
  threadList.addEventListener('contextmenu', event => showRowMenu(event, false));
  threadList.addEventListener('keydown', event => showRowMenu(event, true));
  threadMenuTrigger.addEventListener('click', () => {
    if (!threadMenu.hidden && menuAnchor === threadMenuTrigger) { closeThreadMenu(true); return; }
    const box = threadMenuTrigger.getBoundingClientRect();
    showThreadMenu(currentThreadMenuButton()?.closest('.session-row'), threadMenuTrigger, box.right, box.bottom);
  });
  const closeMenuOutside = event => {
    if (!threadMenu.contains(event.target) && !threadMenuTrigger.contains(event.target)) closeThreadMenu();
  };
  document.addEventListener('pointerdown', closeMenuOutside, true);
  document.addEventListener('contextmenu', closeMenuOutside, true);
  window.addEventListener('scroll', event => { if (event.target !== threadMenu) closeThreadMenu(); }, true);
  window.addEventListener('resize', () => closeThreadMenu());
  threadMenu.addEventListener('keydown', event => {
    if (event.key === 'Escape' || event.key === 'Tab') {
      event.preventDefault();
      closeThreadMenu(true);
    } else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
      event.preventDefault();
      const actions = [...threadMenu.querySelectorAll('button')];
      const index = actions.indexOf(document.activeElement);
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? actions.length - 1 :
        (index + (event.key === 'ArrowDown' ? 1 : -1) + actions.length) % actions.length;
      actions[next]?.focus({ preventScroll: true });
    }
  });
  archiveList.addEventListener('click', event => {
    if (event.target.closest('button[data-thread]')) activateModule('conversation');
    clickThread(event);
  });
  recoveryNotice.addEventListener('click', event => {
    const button = event.target.closest('button');
    if (!button) return;
    if (button.hasAttribute('data-recheck-recovery')) { wasm.load_recovery(); return; }
    if (button.dataset.reviewRecovery) {
      transfer(button.dataset.reviewRecovery, (ptr, len) => wasm.review_recovery(ptr, len));
      return;
    }
    if (button.dataset.continueRecovery) {
      transfer(button.dataset.continueRecovery, (ptr, len) => wasm.continue_recovery(ptr, len));
      return;
    }
    if (button.dataset.dismissRecovery || button.hasAttribute('data-dismiss-all-recovery')) {
      const ids = button.dataset.dismissRecovery ? [button.dataset.dismissRecovery] :
        [...recoveryNotice.querySelectorAll('button[data-dismiss-recovery]')].map(row => row.dataset.dismissRecovery);
      transfer(JSON.stringify(ids), (ptr, len) => wasm.dismiss_recovery(ptr, len));
      return;
    }
    clickThread(event);
  });
  document.getElementById('archives').addEventListener('toggle', event => {
    if (event.currentTarget.open) wasm.load_archived_threads();
  });
  dialog.addEventListener('close', () => {
    if (pendingAction && dialog.returnValue === 'confirm') manageThread({ ...pendingAction, name: name.value, confirmed: true });
    pendingAction = undefined;
  });
  document.getElementById('register-directory').addEventListener('click', () => wasm.request_directory());
  document.getElementById('directory-list').addEventListener('click', event => {
    const workspace = event.target.closest('button[data-create-workspace-cwd]');
    if (workspace && event.isTrusted) {
      const create = workspace.hasAttribute('data-auto-review')
        ? wasm.create_auto_review_conversation : wasm.create_workspace_conversation;
      transfer(workspace.dataset.createWorkspaceCwd, create);
      newConversationMenu.open = false;
      return;
    }
    const button = event.target.closest('button[data-create-cwd]');
    if (button) {
      transfer(button.dataset.createCwd, (ptr, len) => wasm.create_conversation(ptr, len));
      newConversationMenu.open = false;
    }
  });
  let draftTimer;
  draft.addEventListener('input', () => {
    transfer(draft.value, (ptr, len) => wasm.set_draft(ptr, len));
    clearTimeout(draftTimer);
    draftTimer = setTimeout(() => wasm.flush_drafts(), 400);
  });
  executionFields.addEventListener('change', event => {
    if (event.target !== composerModel && event.target !== composerEffort) return;
    const selection = { selection: composerSelection, model: composerModel.value };
    if (event.target === composerEffort) selection.effort = composerEffort.value;
    transfer(JSON.stringify(selection), (ptr, len) => wasm.select_execution(ptr, len));
  });
  window.addEventListener('pagehide', () => wasm.flush_drafts());
  accountActions.addEventListener('click', async event => {
    const retry = event.target.closest('[data-codex-account-retry]');
    if (retry) {
      accountActionError.textContent = '';
      wasm.refresh_account();
      return;
    }
    const button = event.target.closest('[data-codex-login], [data-codex-login-cancel]');
    if (!button || accountActionOpen) return;
    accountActionOpen = true;
    button.disabled = true;
    accountActionError.textContent = '';
    try {
      await window.__TAURI_INTERNALS__.invoke('workbench_codex_login', {
        cancel: button.hasAttribute('data-codex-login-cancel'),
      });
    } catch (error) {
      accountActionError.textContent = typeof error === 'string' ? error : '登录请求未完成';
    } finally {
      accountActionOpen = false;
      button.disabled = false;
      wasm.refresh_account();
    }
  });
  setInterval(() => wasm.poll_account_login(), 1500);
  composer.addEventListener('submit', event => {
    event.preventDefault();
    transfer(draft.value, (ptr, len) => wasm.set_draft(ptr, len));
    transfer(crypto.randomUUID(), (ptr, len) => wasm.send_draft(ptr, len));
  });
  stopTurn.addEventListener('click', () => wasm.stop_turn());
  compactThread.addEventListener('click', () => wasm.compact_thread());
  queueTurn.addEventListener('click', () => {
    transfer(draft.value, (ptr, len) => wasm.set_draft(ptr, len));
    transfer(crypto.randomUUID(), (ptr, len) => wasm.queue_draft(ptr, len));
  });
  cancelQueuedTurn.addEventListener('click', () => wasm.cancel_queued_turn());
  rongjingNav.addEventListener('click', () => activateModule('rongjing'));
  rongjingPage.querySelector('.rongjing-module-nav').addEventListener('click', event => {
    const button = event.target.closest('button[data-rongjing-mode]');
    if (!button) return;
    const mode = button.dataset.rongjingMode;
    rongjingPage.dataset.rongjingMode = mode;
    for (const item of button.parentElement.querySelectorAll('button')) {
      if (item === button) item.setAttribute('aria-current', 'page');
      else item.removeAttribute('aria-current');
    }
    const panel = {documents:'rongjing-document-export',collage:'rongjing-collage-settings',
      background:'rongjing-ai-settings',clean:'rongjing-clean-settings'}[mode];
    if (panel) document.getElementById(panel).open = true;
    const collagePanel = document.getElementById('rongjing-collage-panel');
    if (collagePanel) collagePanel.hidden = mode !== 'collage';
    const cleanPanel = document.getElementById('rongjing-clean-preview');
    if (cleanPanel) cleanPanel.hidden = mode !== 'clean';
    if (mode === 'templates') {
      const dlg = document.getElementById('rongjing-template-dialog');
      if (dlg && !dlg.open) dlg.show();
    }
  });
  bindRongjingTemplateEditor();
  bindRongjingBackup();
  bindRongjingCache();
  bindRongjingRestorePreview();
  bindLocalPublishing();
  bindPublishingQueue();
  bindFeishuSettings();
  bindProductSettings();
  bindProductUpload();
  bindProductDirectoryUpload();
  bindProductShare();
  bindProductQianfan();
  bindMobileNotes();
  bindYixiaoerSettings();
  bindBitBrowserSettings();
  bindPublishingScheduleSettings();
  conversationNav.addEventListener('click', () => activateModule('conversation'));
  researchNav?.addEventListener('click', () => activateModule('research'));
  document.getElementById('research-account-form')?.addEventListener('submit', event => {
    event.preventDefault();
    const data = Object.fromEntries(new FormData(event.currentTarget));
    transfer(JSON.stringify(data), (ptr, len) => wasm.submit_research_account(ptr, len));
  });
  document.getElementById('research-link-form')?.addEventListener('submit', event => {
    event.preventDefault();
    const fields = Object.fromEntries(new FormData(event.currentTarget));
    transfer(JSON.stringify(fields), (ptr, len) => wasm.submit_research_link(ptr, len));
  });
  setInterval(() => {
    if (researchPage && !researchPage.hidden && researchPage.dataset.researchSection === 'jobs') wasm.poll_research_link();
  }, 1000);
  setInterval(() => {
    if (researchPage && !researchPage.hidden && researchPage.dataset.researchSection === 'topics') wasm.open_research_topics(0);
  }, 30000);
  document.getElementById('research-topic-platform')?.addEventListener('change', event => {
    const index = Number(event.currentTarget.value);
    document.getElementById('research-topic-comment-panel').hidden = index > 1;
    document.getElementById('research-topic-comments-form').reset();
    wasm.choose_research_topic_platform(index);
  });
  function queryTopicComments(more, form) {
    const value = new FormData(form).get('input');
    if (typeof value === 'string') transfer(value, (ptr, len) => wasm.query_research_topic_comments(more, ptr, len));
  }
  document.getElementById('research-topic-comments-form')?.addEventListener('submit', event => {
    event.preventDefault();
    queryTopicComments(0, event.currentTarget);
  });
  const feedbackPlatform = document.getElementById('feedback-platform');
  const feedbackKeyword = document.getElementById('feedback-keyword');
  const feedbackMetric = document.getElementById('feedback-metric');
  const feedbackGroup = document.getElementById('feedback-group');
  const feedbackOrder = document.getElementById('feedback-order');
  const feedbackRange = document.getElementById('feedback-range');
  const feedbackFrom = document.getElementById('feedback-from');
  const feedbackTo = document.getElementById('feedback-to');
  let feedbackPage = 1;
  function filterResearchFeedback({ selected = '', page = 1, resetAccount = false, resetTopic = false } = {}) {
    const account = resetAccount ? '' : researchFeedbackContent?.querySelector('select[name="account"]')?.value ?? '';
    const topic = resetTopic ? '' : researchFeedbackContent?.querySelector('select[name="topic"]')?.value ?? '';
    feedbackPage = page;
    const inputs = JSON.stringify({ platform: feedbackPlatform.value, keyword: feedbackKeyword.value, account, selected,
      topic, metric: feedbackMetric.value, group: feedbackGroup.value, order: feedbackOrder.value,
      from: feedbackFrom.value, to: feedbackTo.value, page });
    transfer(inputs, (ptr, len) => wasm.filter_research_feedback(ptr, len));
  }
  feedbackPlatform?.addEventListener('change', () => filterResearchFeedback({ resetAccount:true, resetTopic:true }));
  feedbackKeyword?.addEventListener('input', () => filterResearchFeedback());
  for (const control of [feedbackMetric, feedbackGroup, feedbackOrder, feedbackFrom, feedbackTo]) {
    control?.addEventListener('change', () => filterResearchFeedback());
  }
  feedbackRange?.addEventListener('change', () => {
    const range = feedbackRange.value;
    document.getElementById('feedback-date-fields').hidden = range !== 'custom';
    if (range === 'all') {
      feedbackFrom.value = '';
      feedbackTo.value = '';
    } else if (range !== 'custom') {
      const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
        timeZone:'Asia/Shanghai', year:'numeric', month:'2-digit', day:'2-digit',
      }).formatToParts(new Date()).map(part => [part.type, part.value]));
      const today = `${parts.year}-${parts.month}-${parts.day}`;
      feedbackTo.value = today;
      feedbackFrom.value = range === 'month' ? today.slice(0,7) + '-01'
        : new Date(Date.parse(today + 'T00:00:00Z') - (Number(range)-1)*86400000).toISOString().slice(0,10);
    }
    filterResearchFeedback();
  });
  researchFeedbackContent?.addEventListener('change', event => {
    if (event.target.matches('select[name="account"]')) filterResearchFeedback({ resetTopic:true });
    else if (event.target.matches('select[name="topic"]')) filterResearchFeedback();
  });
  function submitFeedback(action, value) {
    transfer(JSON.stringify(value), (ptr, len) => wasm.send_research_feedback_import(action, ptr, len));
  }
  const feedbackImportNotice = document.getElementById('feedback-import-notice');
  const feedbackImportForm = document.getElementById('feedback-import-form');
  const feedbackImportPicker = document.getElementById('feedback-import-file');
  const feedbackRemoteForm = document.getElementById('feedback-remote-form');
  const feedbackTrendForm = document.getElementById('feedback-trend-form');
  if (feedbackTrendForm) {
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
      timeZone:'Asia/Shanghai', year:'numeric', month:'2-digit', day:'2-digit',
    }).formatToParts(new Date()).map(part => [part.type,part.value]));
    const today = `${parts.year}-${parts.month}-${parts.day}`;
    feedbackTrendForm.elements.namedItem('endDate').value = today;
    feedbackTrendForm.elements.namedItem('startDate').value = new Date(Date.parse(today + 'T00:00:00Z') - 29*86400000).toISOString().slice(0,10);
    feedbackTrendForm.addEventListener('input', event => {
      if (event.target.id === 'feedback-trend-platform') {
        feedbackTrendAccount.value = '';
        filterTrendAccounts();
      }
      wasm.clear_feedback_trend();
    });
    feedbackTrendForm.addEventListener('submit', event => {
      event.preventDefault();
      const body = JSON.stringify(Object.fromEntries(new FormData(feedbackTrendForm)));
      transfer(body, (ptr,len) => wasm.query_feedback_trend(ptr,len));
    });
  }
  document.getElementById('feedback-trend-metric')?.addEventListener('change', event => {
    wasm.choose_feedback_trend_metric(Number(event.currentTarget.value));
  });
  researchFeedbackContent?.addEventListener('submit', event => {
    const form = event.target;
    if (form.matches('.feedback-schedule-form')) {
      event.preventDefault();
      const fields = new FormData(form);
      submitFeedback(8, { accountId:form.dataset.account, enabled:fields.has('enabled'), intervalHours:Number(fields.get('intervalHours')) });
      return;
    }
    if (form.id !== 'feedback-work-metadata') return;
    event.preventDefault();
    const fields = new FormData(form);
    const topic = String(fields.get('topic') ?? '');
    const published = String(fields.get('publishedAt') ?? '');
    const changes = {};
    if (topic !== form.dataset.topic) changes.topic = topic;
    if (published !== form.dataset.published) {
      if (!published) changes.publishedAt = null;
      else {
        const time = new Date(published + (published.length === 16 ? ':00' : '') + '+08:00');
        if (!Number.isFinite(time.valueOf())) {
          feedbackImportNotice.textContent = '请填写有效的北京时间。';
          return;
        }
        changes.publishedAt = time.toISOString();
      }
    }
    if (Object.keys(changes).length) submitFeedback(4, { id:form.dataset.publication, changes });
  });
  document.getElementById('feedback-account-form')?.addEventListener('submit', event => {
    event.preventDefault();
    submitFeedback(0, Object.fromEntries(new FormData(event.currentTarget)));
  });
  feedbackImportPicker?.addEventListener('change', async () => {
    const file = feedbackImportPicker.files?.[0];
    feedbackImportFile = null;
    wasm.invalidate_research_feedback_import(1);
    if (!file) return;
    const format = file.name.toLowerCase().split('.').at(-1);
    if (!['csv', 'json'].includes(format) || file.size > 2_000_000) {
      feedbackImportNotice.textContent = '请选择 2 MB 以内的 CSV 或 JSON 文件。';
      return;
    }
    try {
      const text = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer());
      if (feedbackImportPicker.files?.[0] !== file) return;
      feedbackImportFile = { fileName: file.name, text, format };
      submitFeedback(1, { text, format });
    } catch {
      if (feedbackImportPicker.files?.[0] === file) feedbackImportNotice.textContent = '请选择 UTF-8 编码的 CSV 或 JSON 文件。';
    }
  });
  feedbackImportForm?.addEventListener('input', event => {
    if (event.target === feedbackImportPicker) return;
    if (event.target.id === 'feedback-import-basis') {
      document.getElementById('feedback-import-period').hidden = event.target.value !== 'period';
    }
    wasm.invalidate_research_feedback_import(0);
  });
  feedbackImportForm?.addEventListener('submit', event => {
    event.preventDefault();
    if (!feedbackImportFile) {
      feedbackImportNotice.textContent = '请先选择数据文件。';
      return;
    }
    const data = new FormData(feedbackImportForm);
    const mapping = Object.fromEntries([...data].filter(([key, value]) => key.startsWith('map-') && value)
      .map(([key, value]) => [key.slice(4), value]));
    try {
      const date = key => new Date(data.get(key)).toISOString();
      const basis = data.get('basis');
      const input = { ...feedbackImportFile, accountId: data.get('accountId'), observedAt: date('observedAt'), basis, mapping };
      if (basis === 'period') {
        if (!data.get('periodStart') || !data.get('periodEnd')) throw new Error();
        input.periodStart = date('periodStart');
        input.periodEnd = date('periodEnd');
      }
      submitFeedback(2, input);
    } catch {
      feedbackImportNotice.textContent = '请核对采集时间和统计区间。';
    }
  });
  feedbackRemoteForm?.addEventListener('input', event => {
    wasm.invalidate_research_feedback_remote(Number(event.target === feedbackRemoteTarget || event.target.name === 'source'));
  });
  feedbackRemoteForm?.addEventListener('submit', event => {
    event.preventDefault();
    const fields = new FormData(feedbackRemoteForm);
    const mapping = Object.fromEntries([...fields].filter(([key,value]) => key.startsWith('map-') && value)
      .map(([key,value]) => [key.slice(4),value]));
    submitFeedback(6,{ mapping, confirmedCumulative:fields.has('confirmedCumulative') });
  });
  researchPage?.addEventListener('click', async event => {
    const source = event.target.closest('[data-research-source]');
    if (source) {
      const bridge = window.__TAURI_INTERNALS__;
      if (!bridge) return;
      event.preventDefault();
      if (!event.isTrusted) return;
      const { project, job } = source.dataset;
      try {
        await bridge.invoke('workbench_open_research_source', { project, job, href: source.getAttribute('href') });
      } catch (error) {
        if (source.isConnected) {
          document.getElementById('research-notice').textContent = error instanceof Error ? error.message : String(error);
        }
      }
      return;
    }
    const button = event.target.closest('button');
    if (!button) return;
    const notice = document.getElementById('research-notice');
    notice.textContent = '';
    if (button.id === 'research-quick-collect') {
      const linkForm = document.getElementById('research-link-form');
      if (linkForm) {
        linkForm.hidden = !linkForm.hidden;
        if (!linkForm.hidden) {
          wasm.select_research_tab(1);
          linkForm.querySelector('textarea')?.focus();
        }
      }
      return;
    }
    if (button.dataset.researchTab) {
      const tab = button.dataset.researchTab;
      researchPage.dataset.researchSection = tab;
      const titleMap = {
        accounts: '账号库',
        monitor: '动态监控',
        topics: '热点与选题',
        feedback: '后台分析',
      };
      const titleEl = document.getElementById('research-section-title');
      if (titleEl && titleMap[tab]) titleEl.textContent = titleMap[tab];
      for (const item of researchPage.querySelectorAll('[data-research-tab]')) {
        item.setAttribute('aria-pressed', String(item.dataset.researchTab === tab));
      }
      const linkForm = document.getElementById('research-link-form');
      if (linkForm) linkForm.hidden = true;
      const monitorBar = document.getElementById('research-monitor-bar');
      if (monitorBar) monitorBar.hidden = tab !== 'monitor';
      const composerBar = document.getElementById('research-composer-bar');
      if (composerBar) composerBar.hidden = tab === 'feedback';
      if (tab === 'topics') wasm.open_research_topics(0);
      else if (tab === 'feedback') wasm.open_research_feedback();
      else if (tab === 'monitor') wasm.select_research_tab(1);
      else wasm.select_research_tab(0);
    } else if (button.id === 'feedback-fetch-remote') {
      if (feedbackRemoteTarget?.reportValidity()) submitFeedback(5,{
        accountId:feedbackRemoteTarget.value, source:feedbackRemoteForm.elements.namedItem('source').value
      });
    } else if (button.id === 'feedback-confirm-remote') {
      submitFeedback(7,{});
    } else if (button.id === 'feedback-confirm-import') {
      submitFeedback(3, {});
    } else if (button.id === 'feedback-refresh') {
      wasm.open_research_feedback();
    } else if (button.dataset.feedbackCollect) {
      submitFeedback(9, { accountId:button.dataset.feedbackCollect });
    } else if (button.dataset.feedbackPage) {
      filterResearchFeedback({ page:Number(button.dataset.feedbackPage) });
    } else if (button.dataset.feedbackPublication) {
      filterResearchFeedback({ selected:button.dataset.feedbackPublication, page:feedbackPage });
      document.getElementById('feedback-selected-history')?.scrollIntoView({ block:'start' });
    } else if (button.id === 'research-topic-update') {
      wasm.open_research_topics(1);
    } else if (button.id === 'research-comment-more') {
      queryTopicComments(1, document.getElementById('research-topic-comments-form'));
    } else if (button.dataset.topicCopy) {
      if (!event.isTrusted) return;
      try {
        const url = button.dataset.topicCopy;
        await copyResearchText({ kind: 'topic', url }, () => url);
        notice.textContent = '已复制话题链接';
      } catch (error) {
        notice.textContent = error instanceof Error ? error.message : String(error);
      }
    } else if (button.id === 'research-refresh') {
      wasm.open_research();
    } else if (button.dataset.researchJob !== undefined) {
      const index = button.dataset.researchJob;
      wasm.select_research_job(Number(index));
      researchList.querySelector(`[data-research-job="${index}"]`)?.focus({ preventScroll: true });
    } else if (button.dataset.researchAction) {
      wasm.research_job_action(Number(button.dataset.researchAction === 'retry'));
    } else if (button.id === 'research-copy') {
      if (!event.isTrusted) return;
      try {
        const { project, job } = button.dataset;
        await copyResearchText({ kind: 'analysis', project, job }, () => {
          const material = document.getElementById('research-copy-content');
          material.textContent = '';
          wasm.copy_research_material();
          const text = material.textContent;
          material.textContent = '';
          return text;
        });
        notice.textContent = '已复制分析材料';
      } catch (error) {
        notice.textContent = error instanceof Error ? error.message : String(error);
      }
    }
  });
  videoNav.addEventListener('click', () => activateModule('video'));
  visualNav.addEventListener('click', () => {
    if (wasm.open_visual_conversation()) activateModule('conversation');
    else activateModule('visual');
  });
  document.getElementById('visual-subnav')?.addEventListener('click', event => {
    const btn = event.target.closest('[data-rail-visual-skill]');
    if (!btn) return;
    activateModule('visual');
    const subnav = document.getElementById('visual-subnav');
    if (subnav) subnav.hidden = false;
    for (const item of subnav.querySelectorAll('[data-rail-visual-skill]')) {
      if (item === btn) item.setAttribute('aria-current', 'page');
      else item.removeAttribute('aria-current');
    }
    const select = visualForm.querySelector('[name="skillName"]');
    if (select) {
      select.value = btn.dataset.railVisualSkill;
      select.dispatchEvent(new Event('change', { bubbles: true }));
    }
  });
  knowledgeNav.addEventListener('click', () => {
    if (wasm.open_knowledge_conversation()) activateModule('conversation');
    else activateModule('knowledge');
  });
  settingsNav.addEventListener('click', () => activateModule('settings'));
  const githubAction = (kind, value = '') => {
    transfer(JSON.stringify({ kind, value }), (ptr, len) => wasm.github_settings_action(ptr, len));
  };
  githubSettings.addEventListener('click', event => {
    const button = event.target.closest('[data-github-action]');
    if (button && (!['backup-confirm', 'backup-restore-confirm'].includes(button.dataset.githubAction) || event.isTrusted)) {
      githubAction(button.dataset.githubAction, button.dataset.githubValue);
    }
  });
  githubSettings.addEventListener('change', event => {
    if (event.target.matches('#github-mapping-form select, select[name="backup-project"]')) githubAction(event.target.name, event.target.value);
    if (event.isTrusted && event.target.matches('input[name="backup-approved"]')) githubAction('backup-approved', String(event.target.checked));
  });
  githubSettings.addEventListener('submit', event => {
    if (!event.target.matches('#github-mapping-form')) return;
    event.preventDefault();
    githubAction('save');
  });
  workspaceEnvironmentButton.addEventListener('click', () => {
    wasm.refresh_auto_review_requirements();
    if (wasm.load_workspace_environment() && !workspaceEnvironmentDialog.open) workspaceEnvironmentDialog.showModal();
  });
  document.getElementById('workspace-environment-refresh').addEventListener('click',
    () => wasm.load_workspace_environment());
  workspaceEnvironmentDialog.addEventListener('close', () => wasm.close_workspace_environment());
  workspaceEnvironmentDialog.addEventListener('click', event => {
    const useWorktree = event.target.closest('button[data-worktree-conversation]');
    if (useWorktree) {
      const open = useWorktree.hasAttribute('data-auto-review') ? wasm.create_auto_review_worktree_conversation
        : useWorktree.hasAttribute('data-worktree-writable') ? wasm.create_workspace_worktree_conversation
          : wasm.create_worktree_conversation;
      if (event.isTrusted && transfer(useWorktree.dataset.worktreeConversation, open)) {
        workspaceEnvironmentDialog.close();
      }
      return;
    }
    const launcher = event.target.closest('button[data-workspace-open]');
    if (launcher) {
      if (!event.isTrusted || launcher.disabled) return;
      const group = launcher.closest('[data-workspace-open-directory]');
      const status = group?.querySelector('[data-workspace-open-status]');
      if (!group || !status) return;
      launcher.disabled = true;
      status.hidden = false;
      status.textContent = '正在打开目录…';
      const cwd = group.dataset.workspaceOpenDirectory;
      const target = launcher.dataset.workspaceOpen;
      void Promise.resolve().then(() => window.__TAURI_INTERNALS__.invoke('workbench_open_workspace_directory', {cwd, target}))
        .then(() => { status.textContent = '已请求打开目录'; })
        .catch(error => { status.textContent = String(error); })
        .finally(() => { launcher.disabled = false; });
      return;
    }
    const remove = event.target.closest('button[data-worktree-remove]');
    if (remove && event.isTrusted) {
      transfer(JSON.stringify({action:'removeWorktree',target:remove.dataset.worktreeRemove}),
        (ptr,len) => wasm.request_workspace_git_action(ptr,len));
    }
    const button = event.target.closest('button[data-worktree-view]');
    if (button) transfer(button.dataset.worktreeView, (ptr,len) => wasm.inspect_workspace_worktree(ptr,len));
  });
  workspaceEnvironmentDialog.addEventListener('submit', event => {
    const form = event.target;
    if (!form.matches('form[data-workspace-git]')) return;
    event.preventDefault();
    if (!event.isTrusted) return;
    const action = form.dataset.workspaceGit;
    const field = action === 'commit' ? 'message' : 'branch';
    const input = action === 'push' ? {action} : {action,[field]:String(new FormData(form).get(field) ?? '')};
    transfer(JSON.stringify(input),
      (ptr,len) => wasm.request_workspace_git_action(ptr,len));
  });
  sidebarSettings.addEventListener('change', event => {
    const control = event.target;
    if (!control.matches('input[data-sidebar-control]')) return;
    transfer(JSON.stringify({module:control.dataset.sidebarControl,visible:control.checked}),
      (ptr,len) => wasm.sidebar_visibility_action(ptr,len));
  });
  wechatImportSettings.addEventListener('click', event => {
    const button = event.target.closest('[data-wechat-refresh], [data-wechat-scan], [data-wechat-configure], [data-wechat-thread]');
    if (!button) return;
    if (button.hasAttribute('data-wechat-refresh')) {
      wasm.load_wechat_import_status();
    } else if (button.hasAttribute('data-wechat-scan')) {
      wasm.scan_wechat_import_directory();
    } else if (button.dataset.wechatConfigure && event.isTrusted) {
      const enabled = button.dataset.wechatConfigure === 'enable';
      const id = wasm.begin_wechat_receiver_change();
      if (!id) return;
      void Promise.resolve().then(() => window.__TAURI_INTERNALS__.invoke('workbench_configure_wechat_receiver', { enabled }))
        .then(result => deliver(id, result ? 200 : 204, encoder.encode(JSON.stringify(result))))
        .catch(error => deliver(id, 409, encoder.encode(JSON.stringify({ error: String(error) }))));
    } else if (button.dataset.wechatThread) {
      const thread = button.dataset.wechatThread;
      activateModule('conversation');
      transfer(thread, (ptr, len) => wasm.open_thread(ptr, len));
    }
  });
  document.getElementById('knowledge-register').addEventListener('click', async event => {
    const button = event.currentTarget;
    if (button.disabled) return;
    button.disabled = true;
    const status = document.getElementById('knowledge-status');
    status.textContent = '请选择库根，再选择允许读取的目录。';
    try {
      const saved = await window.__TAURI_INTERNALS__.invoke('workbench_register_knowledge');
      if (saved) wasm.open_knowledge();
      else status.textContent = '';
    } catch (error) {
      status.textContent = typeof error === 'string' ? error : '知识库目录尚未登记。';
    } finally {
      button.disabled = false;
    }
  });
  document.getElementById('knowledge-refresh').addEventListener('click', () => afterKnowledgeReading(() => wasm.open_knowledge()));
  knowledgeLibraries.addEventListener('change', () => knowledgeAction('book', knowledgeLibraries.value));
  knowledgeRoots.addEventListener('change', () => knowledgeAction('root', knowledgeRoots.value));
  knowledgeOrder.addEventListener('change', () => knowledgeAction('order', knowledgeOrder.value));
  knowledgeConnections.addEventListener('click', event => {
    const action = event.target.closest('[data-knowledge-revoke]');
    if (action) knowledgeAction('revoke', action.dataset.knowledgeRevoke);
  });
  document.getElementById('knowledge-search').addEventListener('submit', event => {
    event.preventDefault();
    knowledgeAction('search', new FormData(event.currentTarget).get('query') ?? '');
  });
  knowledgeDirectory.addEventListener('click', event => {
    const folder = event.target.closest('[data-knowledge-folder]');
    const page = event.target.closest('[data-knowledge-page]');
    if (folder) knowledgeAction('directory', folder.dataset.knowledgeFolder);
    else if (page) knowledgeAction('file', page.dataset.knowledgePage);
    else if (event.target.closest('[data-knowledge-directory-view]')) knowledgeAction('directory-view');
    else if (event.target.closest('[data-knowledge-more]')) knowledgeAction('more');
  });
  knowledgeDocument.addEventListener('click', event => {
    if (event.target.closest('[data-archive-knowledge]')) {
      flushKnowledgeReading();
      knowledgeAction('reading-archive');
      return;
    }
    const annotation = event.target.closest('[data-find-annotation]');
    if (annotation) {
      const id = CSS.escape(annotation.dataset.findAnnotation);
      knowledgeDocument.querySelector(`[data-knowledge-annotation="${id}"]`)?.scrollIntoView({ block: 'center' });
      return;
    }
    if (event.target.closest('[data-highlight-knowledge]') && selectedKnowledgeRange) {
      annotateKnowledge({ action: 'add', selection: selectedKnowledgeRange, note: '', color: 'yellow' });
      return;
    }
    if (event.target.closest('[data-note-knowledge]') && selectedKnowledgeRange) {
      openKnowledgeAnnotation({ action: 'add', selection: selectedKnowledgeRange });
      return;
    }
    const editAnnotation = event.target.closest('[data-edit-annotation]');
    if (editAnnotation) {
      const entry = editAnnotation.closest('[data-annotation-entry]');
      openKnowledgeAnnotation({ action: 'edit', id: editAnnotation.dataset.editAnnotation },
        entry.querySelector('[data-annotation-note]').textContent, entry.dataset.annotationColor);
      return;
    }
    const removeAnnotation = event.target.closest('[data-remove-annotation]');
    if (removeAnnotation) {
      annotateKnowledge({ action: 'remove', id: removeAnnotation.dataset.removeAnnotation });
      return;
    }
    if (event.target.closest('[data-edit-knowledge]')) {
      if (wasm.open_knowledge_editor() && !knowledgeEditorDialog.open) knowledgeEditorDialog.showModal();
      return;
    }
    if (event.target.closest('[data-quote-knowledge]') && selectedKnowledgeText) {
      const request = { kind: 'quote', value: selectedKnowledgeText, requestId: crypto.randomUUID() };
      transfer(JSON.stringify(request), (ptr, len) => wasm.knowledge_action(ptr, len));
      return;
    }
    const page = event.target.closest('[data-knowledge-page]');
    const wiki = event.target.closest('[data-knowledge-wiki]');
    const heading = event.target.closest('[data-knowledge-section]');
    if (page) {
      event.preventDefault();
      knowledgeAction('file', page.dataset.knowledgePage, page.dataset.knowledgeFragment);
    } else if (wiki) {
      event.preventDefault();
      knowledgeAction('wiki', wiki.dataset.knowledgeWiki, wiki.dataset.knowledgeFragment);
    } else if (heading) {
      event.preventDefault();
      focusKnowledgeHeading(heading.dataset.knowledgeSection);
    }
  });
  knowledgeDocument.addEventListener('mousedown', event => {
    if (event.target.closest('[data-quote-knowledge], [data-highlight-knowledge], [data-note-knowledge]')
      && selectedKnowledgeText) event.preventDefault();
  });
  knowledgeDocument.addEventListener('scroll', () => {
    if (knowledgePage.hidden || !knowledgeDocument.querySelector('[data-knowledge-reading-offset]')) return;
    const offset = Math.min(10_000_000, Math.max(0, Math.round(knowledgeDocument.scrollTop)));
    if (offset === displayedReadingOffset) return;
    displayedReadingOffset = offset;
    pendingReadingOffset = offset;
    clearTimeout(knowledgeReadingTimer);
    knowledgeReadingTimer = setTimeout(flushKnowledgeReading, 800);
  });
  knowledgeAnnotationDialog.addEventListener('submit', event => {
    event.preventDefault();
    if (!knowledgeAnnotationChange) return;
    const values = new FormData(event.target);
    annotateKnowledge({ ...knowledgeAnnotationChange, note: values.get('note'), color: values.get('color') });
  });
  knowledgeAnnotationDialog.addEventListener('cancel', event => {
    if (wasm.knowledge_annotation_busy()) event.preventDefault();
  });
  knowledgeAnnotationDialog.addEventListener('click', event => {
    if (event.target.closest('[data-close-knowledge-annotation]') && !wasm.knowledge_annotation_busy()) {
      knowledgeAnnotationDialog.close();
    }
  });
  knowledgeAnnotationDialog.addEventListener('close', () => { knowledgeAnnotationChange = undefined; });
  knowledgeEditorDialog.addEventListener('submit', event => {
    event.preventDefault();
    if (knowledgeDraftComposing) return;
    knowledgeAction('edit-draft-input', new FormData(event.target).get('content') ?? '');
    if (event.submitter?.hasAttribute('data-save-knowledge-draft')) {
      clearTimeout(knowledgeDraftTimer);
      knowledgeAction('edit-draft-save');
    } else {
      finishKnowledgeEdit('preview');
    }
  });
  knowledgeEditorDialog.addEventListener('input', event => {
    if (!event.target.matches('textarea[name="content"]')) return;
    knowledgeAction('edit-draft-input', event.target.value);
    if (event.isComposing) clearTimeout(knowledgeDraftTimer);
    else scheduleKnowledgeDraft();
  });
  knowledgeEditorDialog.addEventListener('compositionstart', () => {
    knowledgeDraftComposing = true;
    clearTimeout(knowledgeDraftTimer);
  });
  knowledgeEditorDialog.addEventListener('compositionend', () => {
    knowledgeDraftComposing = false;
    scheduleKnowledgeDraft();
  });
  knowledgeEditorDialog.addEventListener('click', event => {
    const action = event.target.closest('[data-knowledge-edit]');
    if (action) knowledgeAction(action.dataset.knowledgeEdit);
    if (event.target.closest('[data-knowledge-editor-close]')) finishKnowledgeEdit('close');
  });
  knowledgeEditorDialog.addEventListener('cancel', event => {
    event.preventDefault();
    finishKnowledgeEdit('close');
  });
  knowledgeEditorDialog.addEventListener('close', () => {
    clearTimeout(knowledgeDraftTimer);
    knowledgeAfterDraft = undefined;
    knowledgeDraftComposing = false;
    knowledgeAction('edit-close');
  });
  window.addEventListener('beforeunload', event => {
    if (knowledgeEditorDialog.open && wasm.knowledge_draft_dirty()) {
      event.preventDefault();
      event.returnValue = '';
    }
  });
  document.addEventListener('selectionchange', () => {
    if (knowledgePage.hidden) return;
    const control = knowledgeDocument.querySelector('[data-quote-knowledge]');
    const article = knowledgeDocument.querySelector('.knowledge-text');
    const selection = document.getSelection();
    selectedKnowledgeRange = undefined;
    let value = '';
    if (article && selection && article.contains(selection.anchorNode) && article.contains(selection.focusNode)) {
      value = selection.toString();
    }
    selectedKnowledgeText = value.trim() && value.length <= 20_000 ? value : '';
    if (control) control.disabled = !selectedKnowledgeText;
    if (selectedKnowledgeText && selection.rangeCount && !selection.isCollapsed) {
      const range = selection.getRangeAt(0);
      const before = range.cloneRange();
      before.selectNodeContents(article);
      before.setEnd(range.startContainer, range.startOffset);
      const text = range.toString();
      const all = article.textContent ?? '';
      const start = before.toString().length;
      const end = start + text.length;
      if (all.slice(start, end) === text) {
        const leading = Array.from(all.slice(Math.max(0, start - 50), start)).slice(-24).join('');
        const trailing = Array.from(all.slice(end, end + 50)).slice(0, 24).join('');
        selectedKnowledgeRange = { text, start, end, prefix: leading, suffix: trailing };
      }
    }
    for (const button of knowledgeDocument.querySelectorAll('[data-highlight-knowledge], [data-note-knowledge]')) {
      button.disabled = !selectedKnowledgeRange;
    }
  });
  knowledgeContents.addEventListener('click', event => {
    const heading = event.target.closest('[data-knowledge-heading]');
    if (heading) focusKnowledgeHeading(heading.dataset.knowledgeHeading);
  });
  document.getElementById('visual-reset').addEventListener('click', () => wasm.reset_visual());
  visualForm.addEventListener('change', event => {
    if (event.target.matches('[name="skillName"]')) {
      transfer(JSON.stringify(visualSettings(event.target.form)), (ptr, len) => wasm.select_visual_template(ptr, len));
    }
  });
  visualForm.addEventListener('submit', event => {
    event.preventDefault();
    const input = { requestId: crypto.randomUUID(), settings: visualSettings(event.target) };
    transfer(JSON.stringify(input), (ptr, len) => wasm.start_visual(ptr, len));
  });
  visualForm.addEventListener('click', event => {
    if (event.target.closest('[data-visual-trigger-ingest]')) {
      document.getElementById('visual-ingest-open')?.click();
      return;
    }
    if (event.target.closest('[data-visual-trigger-reset]')) {
      document.getElementById('visual-reset')?.click();
      return;
    }
    const ratioBtn = event.target.closest('[data-visual-ratio]');
    if (ratioBtn) {
      const sel = visualForm.querySelector('[name="aspectRatio"]');
      if (sel) sel.value = ratioBtn.dataset.visualRatio;
      ratioBtn.parentElement?.querySelectorAll('[data-visual-ratio]').forEach(b =>
        b.setAttribute('aria-pressed', String(b === ratioBtn)));
      return;
    }
    const dimBtn = event.target.closest('[data-visual-dim-key]');
    if (dimBtn) {
      const key = dimBtn.dataset.visualDimKey;
      const val = dimBtn.dataset.visualDimVal;
      const sel = visualForm.querySelector(`[data-visual-dimension="${key}"]`);
      if (sel) sel.value = val;
      dimBtn.parentElement?.querySelectorAll('[data-visual-dim-key]').forEach(b =>
        b.setAttribute('aria-pressed', String(b === dimBtn)));
      return;
    }
    const skillBtn = event.target.closest('[data-visual-skill]');
    if (skillBtn) {
      const select = visualForm.querySelector('[name="skillName"]');
      if (select && select.value !== skillBtn.dataset.visualSkill) {
        select.value = skillBtn.dataset.visualSkill;
        select.dispatchEvent(new Event('change', { bubbles: true }));
      }
      return;
    }
    const sample = event.target.closest('[data-visual-preview]');
    if (sample) {
      if (visualPreview.open) return;
      const ready = transfer(sample.dataset.visualPreview, (ptr, len) => wasm.open_visual_preview(ptr, len));
      if (ready) visualPreview.showModal();
      return;
    }
    const styleCard = event.target.closest('[data-visual-pick-style]');
    if (styleCard) {
      const style = styleCard.dataset.visualPickStyle;
      const sel = visualForm.querySelector('[data-visual-dimension="style"]');
      if (sel && style) sel.value = style;
      visualForm.querySelectorAll('[data-visual-pick-style]').forEach(card => {
        const picked = card === styleCard;
        if (picked) card.dataset.selected = 'true';
        else delete card.dataset.selected;
        const head = card.querySelector('.visual-style-card__head');
        const oldCheck = head?.querySelector('.visual-style-card__check');
        if (picked && head && !oldCheck) {
          const check = document.createElement('span');
          check.className = 'visual-style-card__check';
          check.setAttribute('aria-label', '已选中');
          check.textContent = '✓';
          head.append(check);
        } else if (!picked && oldCheck) {
          oldCheck.remove();
        }
      });
    }
  });
  visualPreview.addEventListener('click', event => {
    const step = event.target.closest('[data-preview-step]');
    if (step) changePreviewPage(Number(step.dataset.previewStep));
    const style = event.target.closest('[data-use-visual-style]');
    if (!style) return;
    const control = visualForm.querySelector('[data-visual-dimension="style"]');
    if (control && [...control.options].some(item => item.value === style.dataset.useVisualStyle)) {
      control.value = style.dataset.useVisualStyle;
      visualPreview.close();
      control.focus();
    }
  });
  visualPreview.addEventListener('keydown', event => {
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault();
      changePreviewPage(event.key === 'ArrowLeft' ? -1 : 1);
    }
  });
  historyNav.addEventListener('click', () => {
    if (wasm.open_history_conversation()) activateModule('conversation');
    else activateModule('history');
  });
  historyRange.addEventListener('change', filterHistory);
  historyTools.addEventListener('change', filterHistory);
  bindHistoryTrash();
  bindVisualIngest();
  historyList.addEventListener('click', event => {
    if (event.target.closest('[data-reload-history]')) wasm.open_history();
    const button = event.target.closest('[data-history-index]');
    if (button) wasm.select_history(Number(button.dataset.historyIndex));
  });
  historyDetail.addEventListener('click', async event => {
    const reveal = event.target.closest('[data-reveal-history-file]');
    if (reveal) {
      if (!event.isTrusted || reveal.hidden || reveal.disabled) return;
      const status = historyDetail.querySelector('[data-history-reveal-status]');
      const { project, item, name } = reveal.dataset;
      if (status) status.hidden = true;
      reveal.disabled = true;
      try {
        await window.__TAURI_INTERNALS__.invoke('workbench_reveal_history_file', { project, item, name });
      } catch (error) {
        if (status?.isConnected) {
          status.textContent = error instanceof Error ? error.message : String(error);
          status.hidden = false;
        }
      } finally {
        reveal.disabled = false;
      }
      return;
    }
    if (event.target.closest('[data-confirm-history]')) wasm.confirm_history();
    if (event.target.closest('[data-continue-history]')) {
      transfer(crypto.randomUUID(), (ptr, len) => wasm.continue_history(ptr, len));
    }
    const visual = event.target.closest('[data-visual-history]');
    if (visual) {
      activateModule('visual');
      transfer(JSON.stringify({ projectId: visual.dataset.project, id: visual.dataset.item }),
        (ptr, len) => wasm.open_visual_history(ptr, len));
    }
  });
  transcriptScroll.addEventListener('click', async event => {
    const file = event.target.closest('[data-conversation-file]');
    if (file) {
      if (event.isTrusted) await openLocalFilePreview(file.dataset.conversationFile);
      return;
    }
    const link = event.target.closest('[data-conversation-url]');
    if (link) {
      if (!event.isTrusted || !composerThread || link.disabled) return;
      const threadId = composerThread;
      const href = link.dataset.conversationUrl;
      const notice = document.getElementById('conversation-save-notice');
      const bridge = window.__TAURI_INTERNALS__;
      link.disabled = true;
      try {
        if (bridge) {
          await workspaceSelection;
          if (threadId !== composerThread) return;
          await bridge.invoke('workbench_open_conversation_link', { threadId, href });
        } else {
          const url = new URL(href);
          if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('链接地址无效');
          window.open(url, '_blank', 'noopener,noreferrer');
        }
      } catch (error) {
        if (threadId === composerThread) notice.textContent = error instanceof Error ? error.message : String(error);
      } finally { link.disabled = false; }
      return;
    }
    const code = event.target.closest('[data-copy-code]');
    if (code) {
      if (!event.isTrusted || !composerThread || pendingReplyCopy) return;
      const text = code.closest('.message-code')?.querySelector('code')?.textContent ?? '';
      pendingReplyCopy = { button: code, thread: composerThread, label: '复制代码' };
      code.disabled = true;
      code.textContent = '正在复制…';
      await finishReplyCopy(pendingReplyCopy, text);
      return;
    }
    const copy = event.target.closest('[data-copy-reply]');
    if (copy) {
      if (!event.isTrusted || !composerThread || pendingReplyCopy || messageDialog.open) return;
      pendingReplyCopy = { button: copy, thread: composerThread, label: '复制回复' };
      copy.disabled = true;
      copy.textContent = '正在复制…';
      if (!transfer(JSON.stringify({turnId:copy.dataset.turn,itemId:copy.dataset.item,copy:true}), wasm.open_conversation_message)) {
        void finishReplyCopy(pendingReplyCopy, '');
      }
      return;
    }
    const message = event.target.closest('[data-message-full]');
    if (message) {
      if (!pendingReplyCopy && event.isTrusted && transfer(JSON.stringify({turnId:message.dataset.turn,itemId:message.dataset.item}), wasm.open_conversation_message)
          && !messageDialog.open) messageDialog.showModal();
      return;
    }
    const process = event.target.closest('[data-turn-process]');
    if (process) {
      if (event.isTrusted && transfer(process.dataset.turnProcess, wasm.open_conversation_process)) {
        if (!processDialog.open) processDialog.showModal();
        processContent.scrollTop = 0;
      }
      return;
    }
    if (event.target.closest('[data-older-conversation]')) {
      wasm.load_older_conversation();
      return;
    }
  });
  const scrollBottomBtn = document.getElementById('transcript-scroll-bottom');
  const syncTranscriptScrollBtn = () => {
    if (!scrollBottomBtn) return;
    const distance = transcriptScroll.scrollHeight - transcriptScroll.scrollTop - transcriptScroll.clientHeight;
    scrollBottomBtn.hidden = distance < 140;
  };
  scrollBottomBtn?.addEventListener('click', () => {
    transcriptScroll.scrollTo({ top: transcriptScroll.scrollHeight, behavior: 'smooth' });
  });
  transcriptScroll.addEventListener('scroll', () => {
    const top = transcriptScroll.scrollTop;
    const movingUp = top < lastTranscriptTop;
    lastTranscriptTop = top;
    syncTranscriptScrollBtn();
    if (!movingUp || top > 64) return;
    const more = transcriptScroll.querySelector('button[data-older-conversation]:enabled');
    if (more && !more.nextElementSibling?.matches('[role="alert"]')) {
      wasm.load_older_conversation();
    }
  }, { passive: true });
  processDialog.addEventListener('close', () => wasm.close_conversation_process());
  messageDialog.addEventListener('close', () => wasm.close_conversation_message());
  inspectorToggle.addEventListener('click', () => {
    if (filePreviewDialog.hidden) showConversationInspector('preview');
    else closeConversationInspector();
  });
  document.getElementById('conversation-inspector-close').addEventListener('click', closeConversationInspector);
  filePreviewDialog.addEventListener('click', event => {
    const tab = event.target.closest('[data-inspector-tab]');
    if (tab) showConversationInspector(tab.dataset.inspectorTab);
  });
  processContent.addEventListener('click', event => {
    if (event.target.closest('[data-process-next]')) wasm.load_conversation_process();
  });
  processContent.addEventListener('scroll', () => {
    if (processDialog.open && processContent.querySelector('[data-process-next="more"]')
      && processContent.scrollHeight - processContent.scrollTop - processContent.clientHeight < 40) {
      wasm.load_conversation_process();
    }
  }, { passive: true });
  skillsNav.addEventListener('click', () => activateModule('skills'));
  productsNav?.addEventListener('click', () => activateModule('products'));
  document.getElementById('products-refresh')?.addEventListener('click', () => wasm.open_products());
  const updateProduct = input => transfer(JSON.stringify(input), (ptr,len) => wasm.update_products(ptr,len));
  productsPage?.addEventListener('submit', event => {
    const form = event.target.closest('form[data-product-action]');
    if (!form) return;
    event.preventDefault();
    updateProduct({action:form.dataset.productAction,...Object.fromEntries(new FormData(form))});
  });
  productsPage?.addEventListener('click', event => {
    const conversation = event.target.closest('[data-product-conversation]');
    if (conversation) {
      updateProduct({action:'start',task:conversation.dataset.productConversation,requestId:crypto.randomUUID()});
      return;
    }
    const resume = event.target.closest('[data-resume-product]');
    if (resume) {
      if (transfer(resume.dataset.resumeProduct, (ptr,len) => wasm.resume_product_conversation(ptr,len))) {
        activateModule('conversation');
      }
      return;
    }
    const history = event.target.closest('[data-product-history], [data-product-history-more]');
    if (history) {
      updateProduct({action:history.hasAttribute('data-product-history-more')?'historyMore':'history'});
      return;
    }
    const preview = event.target.closest('[data-product-preview]');
    if (preview) {
      const ready = transfer(preview.dataset.productPreview, (ptr,len) => wasm.open_product_preview(ptr,len));
      if (ready && !productPreview.open) productPreview.showModal();
      return;
    }
    const remove = event.target.closest('[data-product-trash]');
    if (remove && !productTrash.open) {
      if (productPreview.open) productPreview.close();
      productTrash.returnValue = '';
      productTrash.dataset.templateId = remove.dataset.productTrash;
      document.getElementById('product-trash-message').textContent = '将「' + remove.dataset.productName + '」移入模板回收区。';
      productTrash.showModal();
    }
  });
  productsPage?.addEventListener('change', event => {
    const choice = event.target.closest('[data-product-template-choice]');
    if (choice) {
      const id = choice.dataset.productTemplateChoice;
      updateProduct({action:'toggleTemplate',id});
      productsPage.querySelector(`[data-product-template-choice="${id}"]`)?.focus({preventScroll:true});
    }
  });
  productTrash?.addEventListener('close', () => {
    const id = productTrash.dataset.templateId;
    delete productTrash.dataset.templateId;
    if (id && productTrash.returnValue === 'confirm') updateProduct({action:'trash',id});
  });
  publishingNav.addEventListener('click', () => activateModule('publishing'));
  publishingPage.addEventListener('click', event => {
    if (event.target.closest('[data-publishing-refresh]')) {
      const remote = publishingPage.querySelector('[data-feishu-read], [data-yixiaoer-read]');
      if (remote) remote.click();
      else wasm.open_publishing();
      return;
    }
    const receipt = event.target.closest('[data-publishing-receipt]');
    if (receipt) {
      const {publishingReceipt, plan, record} = receipt.dataset;
      transfer(JSON.stringify({action:publishingReceipt,id:plan,recordId:record}),
        (ptr,len) => wasm.update_publishing_preparations(ptr,len));
      return;
    }
    const preparation = event.target.closest('[data-download-preparation], [data-cancel-preparation]');
    if (preparation) {
      const { downloadPreparation, cancelPreparation } = preparation.dataset;
      transfer(JSON.stringify({action:downloadPreparation ? 'materials' : 'cancel',id:downloadPreparation ?? cancelPreparation}),
        (ptr,len) => wasm.update_publishing_preparations(ptr,len));
      return;
    }
    if (event.target.closest('[data-schedule-scan]')) {
      const platform = Number(publishingPage.querySelector('[data-schedule-scan-platform]').value);
      wasm.scan_publishing_schedule(platform);
      return;
    }
    const schedulerButton = event.target.closest('[data-publishing-scheduler]');
    if (schedulerButton) {
      const action = schedulerButton.dataset.publishingScheduler;
      if (action === 'start' || action === 'stop' || action === 'dispatch') {
        schedulerButton.disabled = true;
        const statusEl = document.getElementById('publishing-overview-status');
        if (statusEl) statusEl.textContent = action === 'start' ? '正在启动调度…' : action === 'stop' ? '正在停止调度…' : '正在触发补发检查…';
        fetch('/api/publishing/schedule/' + action, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
        })
          .then(res => res.json().catch(() => ({})))
          .then(() => { wasm.open_publishing(); })
          .catch(() => { wasm.open_publishing(); });
      }
      return;
    }
    if (event.target.closest('[data-yixiaoer-read]')) {
      wasm.load_yixiaoer_accounts();
      return;
    }
    const remote = event.target.closest('[data-feishu-read], [data-feishu-more]');
    if (remote) {
      const platform = Number(publishingPage.querySelector('[data-feishu-platform]').value);
      const status = Number(publishingPage.querySelector('[data-feishu-status]').value);
      wasm.load_feishu_publishing(platform, status, remote.hasAttribute('data-feishu-more'));
      return;
    }
    const conversation = event.target.closest('[data-open-publishing-conversation]');
    if (conversation) {
      activateModule('conversation');
      transfer(JSON.stringify({projectId: conversation.dataset.openPublishingConversation, cwd: conversation.dataset.cwd}),
        (ptr, len) => wasm.create_publishing_conversation(ptr, len));
      return;
    }
    const panel = event.target.closest('[data-publishing-panel]');
    if (!panel) return;
    const id = Number(panel.dataset.publishingPanel);
    wasm.select_publishing_panel(id);
    publishingPage.querySelector(`[data-publishing-panel="${id}"]`)?.focus({ preventScroll: true });
  });
  publishingPage.addEventListener('submit', event => {
    const preparation = event.target.closest('[data-schedule-prepare]');
    if (preparation) {
      event.preventDefault();
      const records = [...preparation.querySelectorAll('input[data-prepare-record]:checked')].map(input => ({
        recordId: input.dataset.prepareRecord, platform: input.dataset.platform,
      }));
      transfer(JSON.stringify({action:'create',scanId:preparation.dataset.schedulePrepare,requestId:crypto.randomUUID(),records}),
        (ptr,len) => wasm.update_publishing_preparations(ptr,len));
      return;
    }
    const form = event.target.closest('[data-yixiaoer-authorization]');
    if (!form) return;
    event.preventDefault();
    const choices = [...form.querySelectorAll('input[data-account-id]:checked')].map(input => ({
      name: input.value, id: input.dataset.accountId,
    }));
    transfer(JSON.stringify({ platform: form.dataset.yixiaoerAuthorization, choices }),
      (ptr, len) => wasm.authorize_yixiaoer_accounts(ptr, len));
  });
  document.getElementById('pick-skill').addEventListener('click', () => {
    if (skillPicker.open) return;
    skillPicker.showModal();
    wasm.load_skills(true);
  });
  skillsPage.addEventListener('click', event => {
    if (event.target.closest('[data-reload-skills]')) wasm.load_skills(false);
    const button = event.target.closest('[data-skill-toggle]');
    if (button) wasm.toggle_skill(Number(button.dataset.skillToggle));
  });
  const pluginsList = document.getElementById('plugins-list');
  const pluginDialog = document.getElementById('plugin-dialog');
  const skillsListEl = document.getElementById('skills-list');
  const pluginsToggle = document.getElementById('plugins-toggle');
  const skillsSectionTitle = document.getElementById('skills-section-title');
  const skillsAnimPane = document.getElementById('skills-animation-pane');
  const skillsCatSplit = document.getElementById('skills-category-split');
  const skillsCatList = document.getElementById('skills-category-list');
  const skillsCatDetail = document.getElementById('skills-category-detail');
  const animPackTabs = document.getElementById('animation-pack-tabs');
  const animSearch = document.getElementById('animation-search');
  const animGrid = document.getElementById('animation-cards-grid');
  const animDetailDialog = document.getElementById('animation-detail-dialog');
  const animDetailBody = document.getElementById('animation-detail-body');
  const animDraftInput = document.getElementById('animation-draft-input');

  let activeSkillsTab = 'animation';
  let activeSkillIndex = 0;
  let animCatalog = null;
  let animScriptsReady = false;
  let animPack = 'all';
  let animQuery = '';
  let animObserver = null;
  const animRafs = new Map();

  const classifySkill = (name, desc) => {
    if (/^(lark-|obsidian-|vercel-|team-feishu|skill-|session-|subagent-)|review|crawler|analysis|deploy/i.test(name)) return '其他技能';
    if (/video|rongjing|bgm|music|clip/i.test(name)) return '视频技能';
    if (/image|imagegen|draw|canvas|poster|cover|art|design|baby-book|material-export|ppt-redesign/i.test(name)) return '绘图技能';
    if (/writ|copy|note|memo|script|article|mail|style|beikegao|jiaoan|doc-coauthor/i.test(name)) return '文案技能';
    if (/视频(?!会议)|剪辑|配乐|口播/.test(desc)) return '视频技能';
    if (/生图|出图|画图|插画|海报|封面图|配图/.test(desc)) return '绘图技能';
    if (/文案|写作|逐字稿|讲稿|教案|备课稿|公众号文章/.test(desc)) return '文案技能';
    return '其他技能';
  };

  const renderCategorizedSkills = () => {
    if (!skillsCatList || !skillsCatDetail || !skillsListEl) return;
    if (activeSkillsTab === 'animation' || activeSkillsTab === 'plugins') return;
    const rawItems = [...skillsListEl.querySelectorAll('article')].map((art, idx) => {
      const name = art.querySelector('h2')?.textContent?.trim() || '';
      const desc = art.querySelector('p')?.textContent?.trim() || '';
      const meta = art.querySelector('small')?.textContent?.trim() || '';
      const toggleBtn = art.querySelector('button[data-skill-toggle]');
      return {
        idx,
        name,
        desc,
        meta,
        path: art.dataset.skillPath || '',
        scope: art.dataset.skillScope || '',
        cat: classifySkill(name, desc),
        toggleIdx: toggleBtn ? Number(toggleBtn.dataset.skillToggle) : null,
        enabled: meta.includes('已启用'),
      };
    });
    const inTab = rawItems.filter(item => item.cat === activeSkillsTab);
    skillsCatList.replaceChildren();
    skillsCatDetail.replaceChildren();
    if (!inTab.length) {
      const statusText = skillsListEl.querySelector('[role="status"], [role="alert"]')?.textContent || '这个分类暂时没有技能。';
      const p = document.createElement('p');
      p.className = 'empty-sessions';
      p.textContent = statusText;
      skillsCatList.append(p);
      return;
    }
    if (activeSkillIndex >= inTab.length) activeSkillIndex = 0;
    inTab.forEach((item, pos) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `skills-cat-item${pos === activeSkillIndex ? ' is-active' : ''}`;
      const strong = document.createElement('strong');
      strong.textContent = item.name;
      const small = document.createElement('small');
      small.textContent = item.meta;
      btn.append(strong, small);
      btn.addEventListener('click', () => {
        activeSkillIndex = pos;
        renderCategorizedSkills();
      });
      skillsCatList.append(btn);
    });
    const cur = inTab[activeSkillIndex];
    if (cur) {
      const card = document.createElement('div');
      card.className = 'skill-detail-card';
      const head = document.createElement('div');
      head.className = 'skill-detail-card__head';
      const titleBox = document.createElement('div');
      const h2 = document.createElement('h2');
      h2.textContent = cur.name;
      const sm = document.createElement('small');
      sm.textContent = cur.meta;
      titleBox.append(h2, sm);
      head.append(titleBox);
      if (cur.toggleIdx !== null) {
        const sw = document.createElement('input');
        sw.type = 'checkbox';
        sw.className = 'sc-switch-input';
        sw.checked = cur.enabled;
        sw.setAttribute('aria-label', `${cur.enabled ? '停用' : '启用'} ${cur.name}`);
        sw.addEventListener('change', () => wasm.toggle_skill(cur.toggleIdx));
        head.append(sw);
      }
      const body = document.createElement('p');
      body.className = 'skill-detail-card__desc';
      body.textContent = cur.desc || '暂无技能说明。';
      card.append(head, body);
      if (cur.path) {
        const pathEl = document.createElement('p');
        pathEl.className = 'skill-detail-card__path';
        pathEl.textContent = cur.path;
        card.append(pathEl);
      }
      if (cur.path && cur.scope === 'user') {
        const foot = document.createElement('div');
        foot.className = 'skill-detail-card__foot';
        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'btn-danger-ghost';
        delBtn.textContent = '移出技能登记';
        delBtn.addEventListener('click', async () => {
          delBtn.disabled = true;
          try {
            const res = await fetch('/api/conversations/skill-registrations', {
              method: 'DELETE',
              credentials: 'same-origin',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ path: cur.path }),
            });
            if (res.ok) wasm.load_skills(false);
          } finally {
            delBtn.disabled = false;
          }
        });
        foot.append(delBtn);
        card.append(foot);
      }
      skillsCatDetail.append(card);
    }
  };
  if (skillsListEl) {
    new MutationObserver(renderCategorizedSkills).observe(skillsListEl, { childList: true, subtree: true });
  }

  const loadScriptOnce = src => new Promise((resolve, reject) => {
    if (document.querySelector(`script[data-ae-src="${src}"]`)) { resolve(); return; }
    const s = document.createElement('script');
    s.src = src;
    s.dataset.aeSrc = src;
    s.onload = () => resolve();
    s.onerror = () => reject(new Error(src));
    document.head.append(s);
  });

  const stopAnimCanvases = () => {
    for (const id of animRafs.values()) cancelAnimationFrame(id);
    animRafs.clear();
    if (animObserver) { animObserver.disconnect(); animObserver = null; }
  };

  const renderAnimationGallery = () => {
    if (!animCatalog || !animPackTabs || !animGrid) return;
    stopAnimCanvases();
    animPackTabs.replaceChildren();
    const allBtn = document.createElement('button');
    allBtn.type = 'button';
    allBtn.className = animPack === 'all' ? 'is-active' : '';
    allBtn.textContent = animPack === 'all' ? '✓ 全部' : '全部';
    allBtn.addEventListener('click', () => { animPack = 'all'; renderAnimationGallery(); });
    animPackTabs.append(allBtn);
    for (const p of animCatalog.packs || []) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = animPack === p.pack ? 'is-active' : '';
      b.textContent = p.title?.['zh-Hans'] || p.pack;
      b.addEventListener('click', () => { animPack = p.pack; renderAnimationGallery(); });
      animPackTabs.append(b);
    }
    const term = animQuery.trim().toLowerCase();
    const list = (animCatalog.elements || []).filter(el => {
      if (animPack !== 'all' && el.pack !== animPack) return false;
      if (!term) return true;
      return [el.id, el.name?.['zh-Hans'], el.name?.en, el.meaning?.['zh-Hans'], ...(el.tags || [])]
        .some(v => String(v || '').toLowerCase().includes(term));
    });
    animGrid.replaceChildren();
    if (!list.length) {
      const empty = document.createElement('p');
      empty.className = 'empty-sessions';
      empty.textContent = '没有匹配的效果，试试其他名称或编号。';
      animGrid.append(empty);
      return;
    }
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    animObserver = new IntersectionObserver(entries => {
      for (const entry of entries) {
        const canvas = entry.target;
        const old = animRafs.get(canvas);
        if (old) { cancelAnimationFrame(old); animRafs.delete(canvas); }
        if (!entry.isIntersecting || !animScriptsReady) continue;
        const pack = canvas.dataset.pack;
        const no = Number(canvas.dataset.no);
        const cycle = Number(canvas.dataset.cycle) || 2.4;
        const cell = window.MotionPrompt?.packs?.[pack]?.cells?.[no - 1];
        const ctx = canvas.getContext('2d');
        if (!cell || !ctx) continue;
        const start = performance.now();
        const paint = now => {
          ctx.setTransform(1, 0, 0, 1, 0, 0);
          ctx.clearRect(0, 0, canvas.width, canvas.height);
          ctx.save();
          try { cell(ctx, canvas.width, canvas.height, reduced ? cycle * 0.4 : ((now - start) / 1000) % cycle); } catch {}
          ctx.restore();
          if (!reduced && animRafs.has(canvas)) {
            animRafs.set(canvas, requestAnimationFrame(paint));
          }
        };
        animRafs.set(canvas, requestAnimationFrame(paint));
      }
    }, { threshold: 0.05 });

    for (const el of list) {
      const card = document.createElement('button');
      card.type = 'button';
      card.className = 'anim-card';
      const wrap = document.createElement('span');
      wrap.className = 'anim-card__canvas';
      const canvas = document.createElement('canvas');
      canvas.width = el.width || 320;
      canvas.height = el.height || 180;
      canvas.dataset.pack = el.pack;
      canvas.dataset.no = el.no;
      canvas.dataset.cycle = String(el.cycle || 2.4);
      wrap.append(canvas);
      const text = document.createElement('span');
      text.className = 'anim-card__text';
      const title = document.createElement('strong');
      title.textContent = `#${el.id}  ${el.name?.['zh-Hans'] || el.name?.en || ''}`;
      const mean = document.createElement('small');
      mean.textContent = el.meaning?.['zh-Hans'] || '';
      text.append(title, mean);
      card.append(wrap, text);
      card.addEventListener('click', () => {
        if (!animDetailDialog || !animDetailBody) return;
        animDetailBody.replaceChildren();
        const h2 = document.createElement('h2');
        h2.textContent = `#${el.id} ${el.name?.['zh-Hans'] || ''}`;
        const p1 = document.createElement('p');
        p1.textContent = el.summary?.['zh-Hans'] || el.meaning?.['zh-Hans'] || '';
        const p2 = document.createElement('p');
        p2.textContent = `适用场景：${el.use?.['zh-Hans'] || '视频与交互动效'}`;
        const actions = document.createElement('div');
        actions.className = 'dialog-actions';
        const closeBtn = document.createElement('button');
        closeBtn.type = 'button';
        closeBtn.textContent = '关闭';
        closeBtn.addEventListener('click', () => animDetailDialog.close());
        const useBtn = document.createElement('button');
        useBtn.type = 'button';
        useBtn.className = 'btn-primary';
        useBtn.textContent = `选用 #${el.id}`;
        useBtn.addEventListener('click', () => {
          if (animDraftInput) {
            animDraftInput.value = `请使用动画效果 #${el.id}「${el.name?.['zh-Hans'] || ''}」制作或修改画面：`;
            animDraftInput.focus();
          }
          animDetailDialog.close();
        });
        actions.append(closeBtn, useBtn);
        animDetailBody.append(h2, p1, p2, actions);
        animDetailDialog.showModal();
      });
      animGrid.append(card);
      animObserver.observe(canvas);
    }
  };

  let animLoadPromise = null;
  const ensureAnimationGallery = async () => {
    if (!animCatalog) {
      try {
        const res = await fetch('/animation-effects/catalog.json', { credentials: 'same-origin' });
        if (res.ok) animCatalog = await res.json();
      } catch {}
    }
    if (!animCatalog) return;
    if (!animScriptsReady && !animLoadPromise) {
      animLoadPromise = loadScriptOnce('/animation-effects/runtime.js')
        .then(() => Promise.all((animCatalog.packs || []).map(p => loadScriptOnce(`/animation-effects/packs/${p.pack}/pack.js`))))
        .then(() => { animScriptsReady = true; })
        .catch(() => { animLoadPromise = null; });
    }
    if (animLoadPromise) await animLoadPromise;
    renderAnimationGallery();
  };

  animSearch?.addEventListener('input', () => {
    animQuery = animSearch.value || '';
    renderAnimationGallery();
  });

  const switchSkillsTab = tab => {
    activeSkillsTab = tab;
    activeSkillIndex = 0;
    skillsPage.dataset.skillsTab = tab;
    if (skillsSectionTitle) skillsSectionTitle.textContent = tab === 'animation' ? '动画效果' : tab === 'plugins' ? '插件' : tab;
    for (const btn of skillsPage.querySelectorAll('[data-skills-cat]')) {
      if (btn.dataset.skillsCat === tab) btn.setAttribute('aria-current', 'page');
      else btn.removeAttribute('aria-current');
    }
    pluginsToggle.setAttribute('aria-pressed', String(tab === 'plugins'));
    if (tab === 'plugins') pluginsToggle.setAttribute('aria-current', 'page');
    else pluginsToggle.removeAttribute('aria-current');
    if (skillsAnimPane) skillsAnimPane.hidden = tab !== 'animation';
    if (skillsCatSplit) skillsCatSplit.hidden = tab === 'animation' || tab === 'plugins';
    pluginsList.hidden = tab !== 'plugins';
    if (tab === 'animation') {
      void ensureAnimationGallery();
    } else if (tab === 'plugins') {
      stopAnimCanvases();
      wasm.load_plugins(false);
    } else {
      stopAnimCanvases();
      wasm.load_skills(false);
      renderCategorizedSkills();
    }
  };
  window.__workbenchOpenSkills = () => switchSkillsTab(activeSkillsTab);
  skillsPage.addEventListener('click', event => {
    const catBtn = event.target.closest('[data-skills-cat]');
    if (catBtn) { switchSkillsTab(catBtn.dataset.skillsCat); return; }
  });
  pluginsToggle.addEventListener('click', () => switchSkillsTab('plugins'));
  document.getElementById('skills-refresh-btn')?.addEventListener('click', () => {
    if (activeSkillsTab === 'plugins') wasm.load_plugins(true);
    else if (activeSkillsTab === 'animation') void ensureAnimationGallery();
    else wasm.load_skills(false);
  });
  const skillRegDialog = document.getElementById('skill-register-dialog');
  const skillRegForm = document.getElementById('skill-register-form');
  const skillRegList = document.getElementById('skill-registrations-list');
  const skillRegNotice = document.getElementById('skill-register-notice');
  const refreshSkillRegistrations = async () => {
    if (!skillRegList) return;
    skillRegList.innerHTML = '<p class="empty-sessions">正在读取已登记技能…</p>';
    try {
      const res = await fetch('/api/conversations/skill-registrations', { credentials: 'same-origin', cache: 'no-store' });
      const data = await res.json();
      const rows = Array.isArray(data?.registrations) ? data.registrations : [];
      if (!rows.length) {
        skillRegList.innerHTML = '<p class="empty-sessions">暂无手动登记的个人技能。</p>';
        return;
      }
      skillRegList.replaceChildren(...rows.map(row => {
        const item = document.createElement('div');
        item.className = 'skill-reg-row';
        const info = document.createElement('div');
        info.className = 'skill-reg-row__info';
        const strong = document.createElement('strong');
        strong.textContent = `${row.name}${row.version ? ` · v${row.version}` : ''}`;
        const small = document.createElement('small');
        small.textContent = row.path;
        info.append(strong, small);
        const rm = document.createElement('button');
        rm.type = 'button';
        rm.textContent = '移出';
        rm.addEventListener('click', async () => {
          rm.disabled = true;
          try {
            const del = await fetch('/api/conversations/skill-registrations', {
              method: 'DELETE',
              credentials: 'same-origin',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ path: row.path }),
            });
            if (!del.ok) {
              const err = await del.json().catch(() => ({}));
              throw new Error(err?.error || '移出失败');
            }
            if (skillRegNotice) skillRegNotice.textContent = `已移出「${row.name}」。`;
            await refreshSkillRegistrations();
            wasm.load_skills(false);
          } catch (error) {
            if (skillRegNotice) skillRegNotice.textContent = error instanceof Error ? error.message : '移出失败';
          } finally {
            rm.disabled = false;
          }
        });
        item.append(info, rm);
        return item;
      }));
    } catch {
      skillRegList.innerHTML = '<p class="empty-sessions">暂时无法读取登记清单。</p>';
    }
  };
  document.getElementById('skills-register-open')?.addEventListener('click', () => {
    if (!skillRegDialog) return;
    if (skillRegNotice) skillRegNotice.textContent = '';
    if (!skillRegDialog.open) skillRegDialog.showModal();
    void refreshSkillRegistrations();
  });
  document.getElementById('skill-register-close')?.addEventListener('click', () => skillRegDialog?.close());
  skillRegForm?.addEventListener('submit', async event => {
    event.preventDefault();
    const fields = Object.fromEntries(new FormData(skillRegForm));
    const payload = {
      name: String(fields.name || '').trim(),
      path: String(fields.path || '').trim(),
      source: String(fields.source || '').trim(),
    };
    const ver = String(fields.version || '').trim();
    if (ver) payload.version = ver;
    if (skillRegNotice) skillRegNotice.textContent = '正在保存技能登记…';
    try {
      const res = await fetch('/api/conversations/skill-registrations', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data?.error || '技能登记失败');
      skillRegForm.reset();
      if (skillRegNotice) skillRegNotice.textContent = `已登记「${payload.name}」。`;
      await refreshSkillRegistrations();
      wasm.load_skills(false);
    } catch (error) {
      if (skillRegNotice) skillRegNotice.textContent = error instanceof Error ? error.message : '技能登记失败';
    }
  });

  // 知识库底部内嵌 AI 对话框：同步当前文档标题与选文状态，发送自动带入对话
  const syncKnowledgeChatLabel = () => {
    const label = document.getElementById('knowledge-chat-doc-label');
    if (label) {
      const docTitle = knowledgeDocument.querySelector('.knowledge-title h2')?.textContent?.trim();
      label.textContent = docTitle || '知识库阅读';
    }
    const hint = document.getElementById('knowledge-chat-selection-hint');
    if (hint) hint.hidden = !selectedKnowledgeText;
  };
  if (knowledgeDocument) {
    new MutationObserver(syncKnowledgeChatLabel).observe(knowledgeDocument, { childList: true, subtree: true });
    document.addEventListener('selectionchange', syncKnowledgeChatLabel);
  }
  const sendKnowledgeChat = () => {
    const input = document.getElementById('knowledge-chat-input');
    const question = (input?.value || '').trim();
    const docTitle = knowledgeDocument.querySelector('.knowledge-title h2')?.textContent?.trim() || '';
    const quote = selectedKnowledgeText ? `引用段落：\n> ${selectedKnowledgeText.slice(0, 1200).replace(/\n/g, '\n> ')}\n\n` : '';
    const header = docTitle ? `结合知识库文章《${docTitle}》：\n` : '';
    const composed = `${header}${quote}${question || '请帮我总结这篇知识库文章的核心要点。'}`.trim();
    if (input) input.value = '';
    activateModule('conversation');
    if (draft) {
      draft.value = composed;
      draft.dispatchEvent(new Event('input', { bubbles: true }));
      draft.focus();
    }
  };
  document.getElementById('knowledge-chat-send')?.addEventListener('click', sendKnowledgeChat);
  document.getElementById('knowledge-chat-input')?.addEventListener('keydown', event => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      sendKnowledgeChat();
    }
  });
  document.getElementById('knowledge-new-chat')?.addEventListener('click', () => activateModule('conversation'));
  document.getElementById('knowledge-chat-history')?.addEventListener('click', () => activateModule('conversation'));

  // 图文合成：模板全选 / 全不选
  document.getElementById('rongjing-tpl-select-all')?.addEventListener('click', () => {
    const boxes = document.querySelectorAll('#rongjing-templates input[name="templateKeys"]');
    boxes.forEach(box => { box.checked = true; });
    boxes[0]?.dispatchEvent(new Event('change', { bubbles: true }));
  });
  document.getElementById('rongjing-tpl-select-none')?.addEventListener('click', () => {
    const boxes = document.querySelectorAll('#rongjing-templates input[name="templateKeys"]');
    boxes.forEach(box => { box.checked = false; });
    boxes[0]?.dispatchEvent(new Event('change', { bubbles: true }));
  });
  document.getElementById('animation-send-btn')?.addEventListener('click', () => {
    const text = (animDraftInput?.value || '').trim();
    activateModule('conversation');
    if (text && draft) {
      draft.value = text;
      draft.dispatchEvent(new Event('input', { bubbles: true }));
      draft.focus();
    }
  });
  document.getElementById('skills-new-chat')?.addEventListener('click', () => activateModule('conversation'));
  document.getElementById('skills-chat-history')?.addEventListener('click', () => activateModule('conversation'));
  document.getElementById('mobile-send-btn')?.addEventListener('click', () => {
    const inp = document.getElementById('mobile-draft-input');
    const text = (inp?.value || '').trim();
    activateModule('conversation');
    if (text && draft) {
      draft.value = text;
      draft.dispatchEvent(new Event('input', { bubbles: true }));
      draft.focus();
    }
  });

  // 设置页：账号完整连接状态 + 登录/取消 + 实时额度双进度条 + 默认模型与思考强度 + 本地偏好
  const EFFORT_LABELS = { none: '关闭', minimal: '极简', low: '轻量', medium: '标准', high: '深入', xhigh: '最高', max: '最高' };
  let settingsModelsCache = [];
  const syncEffortSelect = (modelId, preferredEffort) => {
    const effortSelect = document.getElementById('settings-default-effort');
    if (!effortSelect) return;
    const entry = settingsModelsCache.find(m => m.model === modelId || m.id === modelId);
    const list = Array.isArray(entry?.supportedReasoningEfforts) && entry.supportedReasoningEfforts.length
      ? entry.supportedReasoningEfforts
      : (Array.isArray(entry?.reasoningEfforts) ? entry.reasoningEfforts : []);
    effortSelect.replaceChildren();
    if (!list.length) {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = '默认强度';
      effortSelect.append(opt);
      effortSelect.disabled = true;
      return;
    }
    effortSelect.disabled = false;
    const norm = item => typeof item === 'string' ? item : (item?.effort || item?.value || '');
    const values = list.map(norm).filter(Boolean);
    for (const v of values) {
      const opt = document.createElement('option');
      opt.value = v;
      opt.textContent = EFFORT_LABELS[v] || v;
      effortSelect.append(opt);
    }
    const chosen = values.includes(preferredEffort) ? preferredEffort
      : (values.includes(entry?.defaultReasoningEffort) ? entry.defaultReasoningEffort : values[0]);
    if (chosen) effortSelect.value = chosen;
  };
  const renderSettingsAccountQuota = async () => {
    const quotaEl = document.getElementById('settings-quota-list');
    const emailRow = document.getElementById('settings-account-email-row');
    const emailEl = document.getElementById('settings-account-email');
    const navDesc = document.getElementById('settings-nav-account-desc');
    const navDot = document.getElementById('settings-nav-account-dot');
    const loginBtn = document.getElementById('settings-codex-login');
    const cancelBtn = document.getElementById('settings-codex-cancel');
    const modelSelect = document.getElementById('settings-default-model');
    try {
      const reply = await fetch('/api/codex/account/status', { credentials: 'same-origin', cache: 'no-store' });
      if (!reply.ok) return;
      const data = await reply.json();
      const ready = data?.state === 'ready';
      const waiting = data?.state === 'logging-in';
      if (navDot) navDot.dataset.ready = ready ? '1' : '0';
      if (navDesc) navDesc.textContent = ready ? '文字 已连接 · 内置出图 可用' : waiting ? '等待浏览器完成登录' : 'AI 连接未就绪';
      if (loginBtn) {
        loginBtn.textContent = ready ? '重新登录 ChatGPT' : waiting ? '正在等待登录…' : '登录 ChatGPT';
        loginBtn.disabled = waiting;
      }
      if (cancelBtn) cancelBtn.hidden = !waiting;
      const logoutBtn = document.getElementById('settings-codex-logout');
      if (logoutBtn) logoutBtn.hidden = !ready;
      if (emailRow && emailEl) {
        const email = data?.account?.email || '';
        const plan = data?.account?.planType || '';
        emailEl.textContent = email ? `${email}${plan ? ` · ${plan}` : ''}` : '';
        emailRow.hidden = !email;
      }
      // 同步默认模型与思考强度列表
      if (modelSelect) {
        let models = Array.isArray(data?.models) ? data.models : [];
        if (!models.length && ready) {
          try {
            const mr = await fetch('/api/codex/account/models', { credentials: 'same-origin', cache: 'no-store' });
            if (mr.ok) {
              const md = await mr.json();
              models = Array.isArray(md) ? md : (Array.isArray(md?.models) ? md.models : []);
            }
          } catch {}
        }
        settingsModelsCache = models;
        if (models.length) {
          modelSelect.replaceChildren();
          for (const m of models) {
            const id = m.model || m.id || '';
            if (!id) continue;
            const opt = document.createElement('option');
            opt.value = id;
            opt.textContent = m.displayName || id;
            modelSelect.append(opt);
          }
          modelSelect.disabled = false;
          const prefModel = data?.preference?.model || models[0]?.model || models[0]?.id || '';
          if (prefModel) modelSelect.value = prefModel;
          syncEffortSelect(modelSelect.value, data?.preference?.effort || '');
        }
      }
      if (!quotaEl) return;
      let buckets = Array.isArray(data?.rateLimits) ? data.rateLimits : [];
      if (!buckets.length && ready) {
        try {
          const rl = await fetch('/api/codex/account/rate-limits', { credentials: 'same-origin', cache: 'no-store' });
          if (rl.ok) {
            const live = await rl.json();
            if (Array.isArray(live)) buckets = live;
          }
        } catch {}
      }
      if (buckets.length) cachedRateLimitBuckets = buckets;
      const nodes = buildRateLimitNodes(buckets);
      if (nodes.length) {
        quotaEl.replaceChildren(...nodes);
      } else {
        quotaEl.innerHTML = '<p class="empty-sessions">当前账号额度窗口暂未返回，点击上方「刷新状态」重试。</p>';
      }
    } catch {}
  };

  // 本地偏好恢复（默认审批方式 / 完成时提醒 / 减少动态效果）
  const approvalSelect = document.getElementById('settings-default-approval');
  const notifyCheck = document.getElementById('settings-pref-notify');
  const reduceMotionCheck = document.getElementById('settings-pref-reduce-motion');
  try {
    if (approvalSelect) {
      const savedApproval = localStorage.getItem('workbench.defaultApproval');
      if (savedApproval && ['request', 'auto', 'full'].includes(savedApproval)) approvalSelect.value = savedApproval;
      approvalSelect.addEventListener('change', () => {
        try { localStorage.setItem('workbench.defaultApproval', approvalSelect.value); } catch {}
      });
    }
    if (notifyCheck) {
      const savedNotify = localStorage.getItem('workbench.pref.notify');
      if (savedNotify !== null) notifyCheck.checked = savedNotify !== '0';
      notifyCheck.addEventListener('change', () => {
        try { localStorage.setItem('workbench.pref.notify', notifyCheck.checked ? '1' : '0'); } catch {}
      });
    }
    if (reduceMotionCheck) {
      const savedReduce = localStorage.getItem('workbench.pref.reduceMotion');
      reduceMotionCheck.checked = savedReduce === '1';
      document.documentElement.classList.toggle('reduce-motion', reduceMotionCheck.checked);
      reduceMotionCheck.addEventListener('change', () => {
        document.documentElement.classList.toggle('reduce-motion', reduceMotionCheck.checked);
        try { localStorage.setItem('workbench.pref.reduceMotion', reduceMotionCheck.checked ? '1' : '0'); } catch {}
      });
    }
  } catch {}

  document.getElementById('settings-default-model')?.addEventListener('change', event => {
    syncEffortSelect(event.currentTarget.value, '');
  });

  // AI 服务商（OpenAI API Key / DeepSeek）+ 飞书独立授权状态 + 知发排期备份导出/恢复
  let deepseekModelsCache = [];
  const syncDeepseekEffortSelect = (modelId, preferredEffort) => {
    const effortSelect = document.getElementById('settings-deepseek-effort');
    if (!effortSelect) return;
    const entry = deepseekModelsCache.find(m => m.model === modelId || m.id === modelId);
    const values = Array.isArray(entry?.supportedReasoningEfforts) ? entry.supportedReasoningEfforts : [];
    effortSelect.replaceChildren();
    for (const v of values) {
      const opt = document.createElement('option');
      opt.value = v;
      opt.textContent = EFFORT_LABELS[v] || v;
      effortSelect.append(opt);
    }
    const chosen = values.includes(preferredEffort) ? preferredEffort
      : (values.includes(entry?.defaultReasoningEffort) ? entry.defaultReasoningEffort : values[0]);
    if (chosen) effortSelect.value = chosen;
  };
  const applyAiProvidersSnapshot = data => {
    if (!data || typeof data !== 'object') return;
    const defSel = document.getElementById('settings-default-provider');
    if (defSel && data.defaultProvider) defSel.value = data.defaultProvider;
    const ds = data.providers?.deepseek;
    if (!ds) return;
    const statusEl = document.getElementById('settings-deepseek-status');
    const disBtn = document.getElementById('settings-deepseek-disconnect');
    const remBox = document.getElementById('settings-deepseek-remember');
    if (statusEl) {
      statusEl.textContent = ds.state === 'ready' ? '已连接并通过验证'
        : ds.hasKey ? (ds.remembered ? '已保存密钥（待测试连接）' : '本次会话已填入密钥')
        : '未配置';
    }
    if (disBtn) disBtn.hidden = !ds.hasKey;
    if (remBox && typeof ds.remembered === 'boolean' && ds.hasKey) remBox.checked = ds.remembered;
    const models = Array.isArray(ds.models) ? ds.models : [];
    deepseekModelsCache = models;
    const mSel = document.getElementById('settings-deepseek-model');
    if (mSel && models.length) {
      mSel.replaceChildren();
      for (const m of models) {
        const opt = document.createElement('option');
        opt.value = m.model || m.id;
        opt.textContent = m.displayName || m.model;
        mSel.append(opt);
      }
      const prefModel = ds.preference?.model || models[0].model;
      mSel.value = prefModel;
      syncDeepseekEffortSelect(prefModel, ds.preference?.effort || '');
    }
  };
  const refreshAiProviders = async () => {
    try {
      const res = await fetch('/api/ai/providers', { credentials: 'same-origin', cache: 'no-store' });
      if (res.ok) applyAiProvidersSnapshot(await res.json());
    } catch {}
  };
  document.getElementById('settings-deepseek-model')?.addEventListener('change', event => {
    syncDeepseekEffortSelect(event.currentTarget.value, '');
  });
  document.getElementById('settings-default-provider')?.addEventListener('change', event => {
    const provider = event.currentTarget.value;
    void fetch('/api/ai/providers/default', {
      method: 'PUT',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ provider }),
    }).then(r => r.ok ? r.json() : null).then(d => {
      if (d) {
        applyAiProvidersSnapshot(d);
        wasm.refresh_account();
      }
    }).catch(() => {});
  });
  document.getElementById('settings-openai-apikey-form')?.addEventListener('submit', async event => {
    event.preventDefault();
    const form = event.currentTarget;
    const apiKey = String(new FormData(form).get('apiKey') || '').trim();
    const msg = document.getElementById('settings-account-message');
    if (!apiKey) return;
    if (msg) msg.textContent = '正在验证并连接 OpenAI API 密钥…';
    try {
      const res = await fetch('/api/codex/account/api-key', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ apiKey }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data?.error || 'API 密钥连接失败');
      form.reset();
      if (msg) msg.textContent = '已切换为 OpenAI API 密钥连接。';
      wasm.refresh_account();
      void renderSettingsAccountQuota();
    } catch (error) {
      if (msg) msg.textContent = error instanceof Error ? error.message : 'API 密钥连接失败';
    }
  });
  document.getElementById('settings-deepseek-key-form')?.addEventListener('submit', async event => {
    event.preventDefault();
    const form = event.currentTarget;
    const fd = new FormData(form);
    const apiKey = String(fd.get('apiKey') || '').trim();
    const remember = document.getElementById('settings-deepseek-remember')?.checked ?? true;
    const msg = document.getElementById('settings-deepseek-message');
    if (!apiKey) {
      if (msg) msg.textContent = '请输入 DeepSeek API 密钥。';
      return;
    }
    if (msg) msg.textContent = '正在保存 DeepSeek 密钥…';
    try {
      const res = await fetch('/api/ai/providers/deepseek/key', {
        method: 'PUT',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ apiKey, remember }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data?.error || '保存密钥失败');
      const keyInput = document.getElementById('settings-deepseek-key');
      if (keyInput) keyInput.value = '';
      if (msg) msg.textContent = '已保存 DeepSeek API 密钥，可点击「测试连接」验证。';
      applyAiProvidersSnapshot(data);
      wasm.refresh_account();
    } catch (error) {
      if (msg) msg.textContent = error instanceof Error ? error.message : '保存密钥失败';
    }
  });
  void refreshAiProviders();

  window.__workbenchRefreshLarkStatus = async () => {
    const statusEl = document.getElementById('settings-lark-status');
    const rowEl = document.getElementById('settings-lark-account-row');
    const accEl = document.getElementById('settings-lark-account');
    const detailEl = document.getElementById('settings-lark-detail');
    if (statusEl) statusEl.textContent = '正在检查…';
    if (detailEl) detailEl.textContent = '';
    try {
      const res = await fetch('/api/lark/status', { credentials: 'same-origin', cache: 'no-store' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data?.error || '无法读取飞书授权状态');
      const auth = data.userAuthState;
      if (statusEl) {
        statusEl.textContent = !data.toolAvailable ? '未安装 lark-cli'
          : auth === 'authorized' ? `已授权${data.version ? `（${data.version}）` : ''}`
          : auth === 'unauthorized' ? '未登录授权'
          : '状态未知';
      }
      if (rowEl && accEl) {
        const who = data.identity || '';
        const scopeCount = Array.isArray(data.scopes) ? data.scopes.length : 0;
        accEl.textContent = who ? `${who}${scopeCount ? ` · ${scopeCount} 项权限` : ''}` : '';
        rowEl.hidden = !who;
      }
      if (detailEl) detailEl.textContent = data.error || data.rawSummary || '';
    } catch (error) {
      if (statusEl) statusEl.textContent = '检查失败';
      if (detailEl) detailEl.textContent = error instanceof Error ? error.message : '飞书授权状态检查失败';
    }
    void refreshLarkTargets();
  };

  const LARK_KIND_LABELS = { docx: '文档', docs: '文档', wiki: '知识库', folder: '文件夹' };
  const renderLarkTargets = targets => {
    const listEl = document.getElementById('settings-lark-targets-list');
    if (!listEl) return;
    if (!Array.isArray(targets) || !targets.length) {
      listEl.innerHTML = '<p class="empty-sessions">暂无已保存的飞书常用目标。</p>';
      return;
    }
    listEl.replaceChildren(...targets.map(item => {
      const row = document.createElement('div');
      row.className = 'settings-target-row';
      const info = document.createElement('div');
      info.className = 'settings-target-row__info';
      const titleLine = document.createElement('div');
      titleLine.className = 'settings-target-row__title';
      const strong = document.createElement('strong');
      strong.textContent = item.name || '未命名目标';
      const tag = document.createElement('span');
      tag.className = 'settings-target-badge';
      tag.textContent = LARK_KIND_LABELS[item.kind] || '链接';
      titleLine.append(strong, tag);
      const urlEl = document.createElement('small');
      urlEl.textContent = item.url || '';
      info.append(titleLine, urlEl);
      const rmBtn = document.createElement('button');
      rmBtn.type = 'button';
      rmBtn.className = 'settings-link-btn';
      rmBtn.textContent = '删除';
      rmBtn.addEventListener('click', async () => {
        rmBtn.disabled = true;
        const notice = document.getElementById('settings-lark-target-notice');
        try {
          const res = await fetch('/api/lark/targets', {
            method: 'DELETE',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ id: item.id }),
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok) throw new Error(data?.error || '删除失败');
          if (notice) notice.textContent = `已删除常用目标「${item.name}」。`;
          renderLarkTargets(data.targets || []);
        } catch (error) {
          if (notice) notice.textContent = error instanceof Error ? error.message : '删除失败';
        } finally {
          rmBtn.disabled = false;
        }
      });
      row.append(info, rmBtn);
      return row;
    }));
  };
  const refreshLarkTargets = async () => {
    try {
      const res = await fetch('/api/lark/targets', { credentials: 'same-origin', cache: 'no-store' });
      if (res.ok) {
        const data = await res.json();
        renderLarkTargets(data.targets || []);
      }
    } catch {}
  };
  document.getElementById('settings-lark-target-form')?.addEventListener('submit', async event => {
    event.preventDefault();
    const form = event.currentTarget;
    const fd = new FormData(form);
    const name = String(fd.get('name') || '').trim();
    const url = String(fd.get('url') || '').trim();
    const notice = document.getElementById('settings-lark-target-notice');
    if (!name || !url) return;
    if (notice) notice.textContent = '正在保存常用目标…';
    try {
      const res = await fetch('/api/lark/targets', {
        method: 'PUT',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name, url }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data?.error || '保存常用目标失败');
      form.reset();
      if (notice) notice.textContent = `已保存「${name}」。`;
      renderLarkTargets(data.targets || []);
    } catch (error) {
      if (notice) notice.textContent = error instanceof Error ? error.message : '保存常用目标失败';
    }
  });

  // 知发排期与草稿备份导出 / 导入恢复
  let zhifaPreviewId = '';
  const getPublishingWorkspaceId = () => document.getElementById('settings-open-feishu')?.dataset.feishuSettings || '';
  document.getElementById('settings-data-zhifa-export')?.addEventListener('click', async () => {
    const notice = document.getElementById('settings-data-backup-notice');
    const projectId = getPublishingWorkspaceId();
    if (!projectId) {
      if (notice) notice.textContent = '当前尚未登记发布工作区，请先进入发布排期模块初始化。';
      return;
    }
    if (notice) notice.textContent = '正在导出排期与草稿备份…';
    try {
      const res = await fetch('/api/zhifa/backups/export?projectId=' + encodeURIComponent(projectId), {
        credentials: 'same-origin',
        cache: 'no-store',
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data?.error || '导出排期备份失败');
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `zhifa-backup-${new Date().toISOString().slice(0, 10)}.json`;
      document.body.append(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
      if (notice) notice.textContent = `已导出排期与草稿备份（共 ${data.fileCount ?? 0} 个配置文件）。`;
    } catch (error) {
      if (notice) notice.textContent = error instanceof Error ? error.message : '导出排期备份失败';
    }
  });
  const zhifaRestoreDlg = document.getElementById('zhifa-restore-dialog');
  const zhifaRestoreFile = document.getElementById('zhifa-restore-file');
  const zhifaRestoreNotice = document.getElementById('zhifa-restore-notice');
  const zhifaRestoreSummary = document.getElementById('zhifa-restore-summary');
  const zhifaRestoreConfirmRow = document.getElementById('zhifa-restore-confirm-row');
  const zhifaRestoreConfirm = document.getElementById('zhifa-restore-confirm');
  const zhifaRestoreApply = document.getElementById('zhifa-restore-apply');
  document.getElementById('settings-data-zhifa-restore')?.addEventListener('click', () => {
    if (!zhifaRestoreDlg) return;
    zhifaPreviewId = '';
    if (zhifaRestoreFile) zhifaRestoreFile.value = '';
    if (zhifaRestoreNotice) zhifaRestoreNotice.textContent = '';
    if (zhifaRestoreSummary) { zhifaRestoreSummary.hidden = true; zhifaRestoreSummary.textContent = ''; }
    if (zhifaRestoreConfirmRow) zhifaRestoreConfirmRow.hidden = true;
    if (zhifaRestoreConfirm) zhifaRestoreConfirm.checked = false;
    if (zhifaRestoreApply) { zhifaRestoreApply.hidden = true; zhifaRestoreApply.disabled = true; }
    if (!zhifaRestoreDlg.open) zhifaRestoreDlg.showModal();
  });
  document.getElementById('zhifa-restore-close')?.addEventListener('click', () => zhifaRestoreDlg?.close());
  zhifaRestoreConfirm?.addEventListener('change', () => {
    if (zhifaRestoreApply) zhifaRestoreApply.disabled = !zhifaRestoreConfirm.checked || !zhifaPreviewId;
  });
  zhifaRestoreFile?.addEventListener('change', async () => {
    const file = zhifaRestoreFile.files?.[0];
    if (!file) return;
    const projectId = getPublishingWorkspaceId();
    if (!projectId) {
      if (zhifaRestoreNotice) zhifaRestoreNotice.textContent = '发布工作区未初始化，无法预览恢复。';
      return;
    }
    if (zhifaRestoreNotice) zhifaRestoreNotice.textContent = '正在校验备份文件…';
    try {
      const backup = JSON.parse(await file.text());
      const res = await fetch('/api/zhifa/backups/preview', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ projectId, backup }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data?.error || '备份文件校验失败');
      zhifaPreviewId = data.previewId || '';
      if (zhifaRestoreNotice) zhifaRestoreNotice.textContent = '校验通过，请核对以下内容后确认恢复。';
      if (zhifaRestoreSummary) {
        zhifaRestoreSummary.textContent = `共包含 ${data.files ?? 0} 个文件（草稿 ${data.drafts ?? 0} 份，排期计划 ${data.plans ?? 0} 份）。${(data.warnings || []).join(' ')}`;
        zhifaRestoreSummary.hidden = false;
      }
      if (zhifaRestoreConfirmRow) zhifaRestoreConfirmRow.hidden = false;
      if (zhifaRestoreConfirm) zhifaRestoreConfirm.checked = false;
      if (zhifaRestoreApply) { zhifaRestoreApply.hidden = false; zhifaRestoreApply.disabled = true; }
    } catch (error) {
      zhifaPreviewId = '';
      if (zhifaRestoreNotice) zhifaRestoreNotice.textContent = error instanceof Error ? error.message : '备份文件解析失败';
    }
  });
  zhifaRestoreApply?.addEventListener('click', async () => {
    const projectId = getPublishingWorkspaceId();
    if (!projectId || !zhifaPreviewId || !zhifaRestoreConfirm?.checked) return;
    zhifaRestoreApply.disabled = true;
    if (zhifaRestoreNotice) zhifaRestoreNotice.textContent = '正在恢复排期与草稿数据…';
    try {
      const res = await fetch('/api/zhifa/backups/restore', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ projectId, previewId: zhifaPreviewId, confirmed: true }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data?.error || '恢复失败');
      zhifaPreviewId = '';
      const mainNotice = document.getElementById('settings-data-backup-notice');
      if (mainNotice) mainNotice.textContent = `已完成排期与草稿恢复（写入 ${data.restoredFiles ?? 0} 个文件）。`;
      zhifaRestoreDlg?.close();
    } catch (error) {
      if (zhifaRestoreNotice) zhifaRestoreNotice.textContent = error instanceof Error ? error.message : '恢复失败';
      zhifaRestoreApply.disabled = false;
    }
  });

  document.getElementById('settings-page')?.addEventListener('click', event => {
    const jump = event.target.closest('[data-settings-jump]');
    if (jump) {
      activateModule(jump.dataset.settingsJump);
      return;
    }
    if (event.target.closest('#settings-add-directory')) {
      document.getElementById('register-directory')?.click();
      return;
    }
    if (event.target.closest('#settings-codex-login')) {
      const msg = document.getElementById('settings-account-message');
      const bridge = window.__TAURI__?.core;
      if (bridge?.invoke) {
        if (msg) msg.textContent = '正在打开浏览器登录 ChatGPT…';
        void bridge.invoke('workbench_codex_login', { cancel: false }).then(() => {
          if (msg) msg.textContent = '请在系统浏览器中完成登录，完成后点「刷新状态」。';
          wasm.refresh_account();
          void renderSettingsAccountQuota();
        }).catch(err => {
          if (msg) msg.textContent = err instanceof Error ? err.message : String(err || '无法启动登录');
        });
      } else {
        const btn = document.querySelector('#account-actions [data-codex-login]');
        if (btn) btn.click();
      }
      return;
    }
    if (event.target.closest('#settings-codex-cancel')) {
      const bridge = window.__TAURI__?.core;
      if (bridge?.invoke) {
        void bridge.invoke('workbench_codex_login', { cancel: true }).finally(() => {
          wasm.refresh_account();
          void renderSettingsAccountQuota();
        });
      }
      return;
    }
    if (event.target.closest('#settings-save-model')) {
      const model = document.getElementById('settings-default-model')?.value || '';
      const effort = document.getElementById('settings-default-effort')?.value || '';
      const status = document.getElementById('settings-model-status');
      if (!model) return;
      if (status) status.textContent = '正在保存…';
      void fetch('/api/codex/account/preferences', {
        method: 'PUT',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model, effort: effort || undefined }),
      }).then(async res => {
        if (!res.ok) {
          const err = await res.json().catch(() => ({}));
          throw new Error(err?.error || '保存失败，请重试');
        }
        if (status) status.textContent = '已保存为默认模型。';
        wasm.refresh_account();
      }).catch(err => {
        if (status) status.textContent = err instanceof Error ? err.message : '保存失败';
      });
      return;
    }
    if (event.target.closest('#settings-account-action')) {
      wasm.refresh_account();
      void renderSettingsAccountQuota();
      void refreshAiProviders();
      return;
    }
    if (event.target.closest('#settings-codex-logout')) {
      const msg = document.getElementById('settings-account-message');
      if (msg) msg.textContent = '正在退出账号…';
      void fetch('/api/codex/account/logout', { method: 'POST', credentials: 'same-origin' })
        .then(async res => {
          const d = await res.json().catch(() => ({}));
          if (!res.ok) throw new Error(d?.error || '退出账号失败');
          if (msg) msg.textContent = '已退出当前 OpenAI 账号。';
          cachedRateLimitBuckets = null;
          wasm.refresh_account();
          void renderSettingsAccountQuota();
        }).catch(err => {
          if (msg) msg.textContent = err instanceof Error ? err.message : '退出账号失败';
        });
      return;
    }
    const provBtn = event.target.closest('[data-account-provider-btn]');
    if (provBtn) {
      const prov = provBtn.dataset.accountProviderBtn;
      const group = provBtn.closest('[data-settings-group="account"]');
      if (group && prov) {
        group.dataset.accountProvider = prov;
        for (const b of group.querySelectorAll('[data-account-provider-btn]')) {
          b.setAttribute('aria-pressed', String(b === provBtn));
        }
        for (const pane of group.querySelectorAll('[data-account-provider-pane]')) {
          pane.hidden = pane.dataset.accountProviderPane !== prov;
        }
        if (prov === 'deepseek') void refreshAiProviders();
      }
      return;
    }
    if (event.target.closest('#settings-deepseek-test')) {
      const msg = document.getElementById('settings-deepseek-message');
      if (msg) msg.textContent = '正在测试 DeepSeek 接口连接…';
      void fetch('/api/ai/providers/deepseek/test', { method: 'POST', credentials: 'same-origin' })
        .then(async res => {
          const d = await res.json().catch(() => ({}));
          if (!res.ok) throw new Error(d?.error || '连接测试失败');
          if (msg) msg.textContent = 'DeepSeek 接口连接测试通过。';
          applyAiProvidersSnapshot(d);
        }).catch(err => {
          if (msg) msg.textContent = err instanceof Error ? err.message : '连接测试失败';
          void refreshAiProviders();
        });
      return;
    }
    if (event.target.closest('#settings-deepseek-disconnect')) {
      const msg = document.getElementById('settings-deepseek-message');
      if (msg) msg.textContent = '正在断开 DeepSeek 连接…';
      void fetch('/api/ai/providers/deepseek', { method: 'DELETE', credentials: 'same-origin' })
        .then(async res => {
          const d = await res.json().catch(() => ({}));
          if (!res.ok) throw new Error(d?.error || '断开失败');
          if (msg) msg.textContent = '已清除 DeepSeek API 密钥并断开连接。';
          const keyInput = document.getElementById('settings-deepseek-key');
          if (keyInput) keyInput.value = '';
          applyAiProvidersSnapshot(d);
          wasm.refresh_account();
        }).catch(err => {
          if (msg) msg.textContent = err instanceof Error ? err.message : '断开失败';
        });
      return;
    }
    if (event.target.closest('#settings-deepseek-save-pref')) {
      const model = document.getElementById('settings-deepseek-model')?.value || '';
      const effort = document.getElementById('settings-deepseek-effort')?.value || '';
      const status = document.getElementById('settings-deepseek-pref-status');
      if (!model) return;
      if (status) status.textContent = '正在保存…';
      void fetch('/api/ai/providers/deepseek/preference', {
        method: 'PUT',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model, effort }),
      }).then(async res => {
        const d = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(d?.error || '保存失败');
        if (status) status.textContent = '已保存 DeepSeek 默认模型配置。';
        applyAiProvidersSnapshot(d);
        wasm.refresh_account();
      }).catch(err => {
        if (status) status.textContent = err instanceof Error ? err.message : '保存失败';
      });
      return;
    }
    const connBtn = event.target.closest('[data-conn-tab-btn]');
    if (connBtn) {
      const connTab = connBtn.dataset.connTabBtn;
      const group = connBtn.closest('[data-settings-group="connections"]');
      if (group && connTab) {
        group.dataset.connTab = connTab;
        for (const b of group.querySelectorAll('[data-conn-tab-btn]')) {
          b.setAttribute('aria-pressed', String(b === connBtn));
        }
        for (const pane of group.querySelectorAll('[data-conn-pane]')) {
          pane.hidden = pane.dataset.connPane !== connTab;
        }
        if (connTab === 'feishu') void window.__workbenchRefreshLarkStatus?.();
      }
      return;
    }
    if (event.target.closest('#settings-conn-guide-open')) {
      const dlg = document.getElementById('connections-guide-dialog');
      if (dlg && !dlg.open) dlg.showModal();
      return;
    }
    if (event.target.closest('#settings-conn-open-baidu')) {
      document.getElementById('settings-open-products')?.click();
      return;
    }
    if (event.target.closest('#settings-lark-refresh')) {
      void window.__workbenchRefreshLarkStatus?.();
      return;
    }
    if (event.target.closest('#settings-data-rongjing-export')) {
      const notice = document.getElementById('settings-data-backup-notice');
      if (notice) notice.textContent = '正在启动融景备份导出…';
      document.getElementById('rongjing-backup-start')?.click();
      return;
    }
    if (event.target.closest('#settings-data-rongjing-restore') || event.target.closest('#settings-rj-restore-btn')) {
      document.getElementById('rongjing-restore-start')?.click();
      return;
    }
    if (event.target.closest('#settings-rj-export-btn')) {
      document.getElementById('rongjing-backup-start')?.click();
      return;
    }
    if (event.target.closest('#settings-data-cache-clean') || event.target.closest('#settings-rj-cache-btn')) {
      document.getElementById('rongjing-cache-open')?.click();
      return;
    }
    if (event.target.closest('#settings-knowledge-register')) {
      document.getElementById('knowledge-register')?.click();
      return;
    }
    if (event.target.closest('#settings-rj-schedule-btn')) {
      document.getElementById('settings-open-schedule')?.click();
      return;
    }
    const tab = event.target.closest('[data-settings-tab]');
    if (!tab) return;
    const section = tab.dataset.settingsTab;
    const page = document.getElementById('settings-page');
    page.dataset.settingsSection = section;
    const titleEl = document.getElementById('settings-section-title');
    if (titleEl) titleEl.textContent = tab.querySelector('strong')?.textContent || '设置';
    for (const btn of page.querySelectorAll('[data-settings-tab]')) {
      if (btn === tab) btn.setAttribute('aria-current', 'page');
      else btn.removeAttribute('aria-current');
    }
    if (section === 'account') void renderSettingsAccountQuota();
  });
  // 同步账号状态、项目文件夹列表与发布/商品设置弹窗 ID 到设置页与左栏底部状态
  const settingsAccountStatus = document.getElementById('settings-account-status');
  const railAiStatus = document.getElementById('rail-ai-status');
  const railAiStatusText = document.getElementById('rail-ai-status-text');
  const accountNoticeEl = document.getElementById('account-notice');
  if (accountNoticeEl) {
    const syncAccount = () => {
      const text = (accountNoticeEl.textContent || '').trim();
      if (settingsAccountStatus) settingsAccountStatus.textContent = text || '正在检查…';
      if (railAiStatus && railAiStatusText) {
        const connected = text.includes('已连接');
        railAiStatus.dataset.state = connected ? 'ready' : text ? 'offline' : 'checking';
        railAiStatusText.textContent = connected ? 'AI 已连接' : (text || 'AI 检查中');
      }
      void renderSettingsAccountQuota();
    };
    syncAccount();
    new MutationObserver(syncAccount).observe(accountNoticeEl, { childList: true, characterData: true, subtree: true });
  }
  const syncSettingsProjects = () => {
    const target = document.getElementById('settings-project-list');
    const source = document.getElementById('directory-list');
    const projNavDesc = document.getElementById('settings-nav-project-desc');
    if (!target || !source) return;
    const cards = [...source.querySelectorAll('.project-card')];
    if (projNavDesc) projNavDesc.textContent = cards[0]?.querySelector('strong')?.textContent || '登记与管理项目目录';
    if (!cards.length) {
      target.innerHTML = '<p class="empty-sessions">暂无已登记项目文件夹，点击右上角「登记已有文件夹」添加。</p>';
      return;
    }
    const activeProjectName = document.getElementById('thread-project')?.textContent?.trim() || '';
    target.replaceChildren(...cards.map((card, idx) => {
      const row = document.createElement('div');
      row.className = 'settings-project-row';
      const info = document.createElement('div');
      info.className = 'settings-project-row__info';
      const name = card.querySelector('strong')?.textContent || '未命名项目';
      const cwd = card.getAttribute('title') || '';
      const title = document.createElement('strong');
      title.textContent = name;
      const pathEl = document.createElement('small');
      pathEl.textContent = cwd;
      info.append(title, pathEl);
      const actions = document.createElement('div');
      actions.className = 'settings-project-row__links';
      if ((activeProjectName && activeProjectName === name) || (!activeProjectName && idx === 0)) {
        const badge = document.createElement('span');
        badge.className = 'settings-project-badge';
        badge.textContent = '当前';
        actions.append(badge);
      }
      const openBtn = document.createElement('button');
      openBtn.type = 'button';
      openBtn.className = 'settings-link-btn';
      openBtn.textContent = '打开对话';
      openBtn.addEventListener('click', () => {
        activateModule('conversation');
        const autoBtn = card.querySelector('[data-auto-review]') || card.querySelector('.project-card__actions button');
        if (autoBtn) autoBtn.click();
      });
      const removeBtn = document.createElement('button');
      removeBtn.type = 'button';
      removeBtn.className = 'settings-link-btn';
      removeBtn.textContent = '移出列表';
      removeBtn.addEventListener('click', async () => {
        if (!cwd) return;
        removeBtn.disabled = true;
        try {
          const res = await fetch('/api/conversations/directories', {
            method: 'DELETE',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ cwd }),
          });
          if (res.ok) wasm.start();
        } finally {
          removeBtn.disabled = false;
        }
      });
      actions.append(openBtn, removeBtn);
      row.append(info, actions);
      return row;
    }));
  };
  const rongjingBackupNotice = document.getElementById('rongjing-backup-notice');
  const rongjingBackupDownload = document.getElementById('rongjing-backup-download');
  const settingsDataBackupNotice = document.getElementById('settings-data-backup-notice');
  if (rongjingBackupNotice && settingsDataBackupNotice) {
    const syncBackupNotice = () => {
      const txt = (rongjingBackupNotice.textContent || '').trim();
      if (!txt) return;
      settingsDataBackupNotice.replaceChildren(document.createTextNode(txt));
      if (rongjingBackupDownload && !rongjingBackupDownload.hidden && rongjingBackupDownload.href) {
        const sep = document.createTextNode(' · ');
        const link = document.createElement('a');
        link.href = rongjingBackupDownload.href;
        link.download = rongjingBackupDownload.download || 'rongjing-backup.zip';
        link.textContent = '下载 ZIP';
        settingsDataBackupNotice.append(sep, link);
      }
    };
    new MutationObserver(syncBackupNotice).observe(rongjingBackupNotice, { childList: true, characterData: true, subtree: true });
    if (rongjingBackupDownload) {
      new MutationObserver(syncBackupNotice).observe(rongjingBackupDownload, { attributes: true, attributeFilter: ['hidden', 'href'] });
    }
  }
  const directoryListEl = document.getElementById('directory-list');
  if (directoryListEl) {
    syncSettingsProjects();
    new MutationObserver(syncSettingsProjects).observe(directoryListEl, { childList: true, subtree: true });
  }
  void fetch('/api/bootstrap', { credentials: 'same-origin', cache: 'no-store' })
    .then(reply => reply.ok ? reply.json() : null)
    .then(data => {
      const pubId = data?.businessWorkspaces?.publishing?.id || '';
      const prodId = data?.businessWorkspaces?.products?.id || '';
      for (const [id, attr, val] of [
        ['settings-open-yixiaoer', 'yixiaoerSettings', pubId],
        ['settings-open-feishu', 'feishuSettings', pubId],
        ['settings-open-bitbrowser', 'bitbrowserSettings', pubId],
        ['settings-open-schedule', 'publishingScheduleSettings', pubId],
        ['settings-open-products', 'productSettings', prodId],
      ]) {
        const el = document.getElementById(id);
        if (el) {
          el.dataset[attr] = val;
          el.disabled = !val;
        }
      }
      const dataDirEl = document.getElementById('settings-app-datadir');
      if (dataDirEl) {
        dataDirEl.textContent = data?.settings?.projectRoot || data?.environment?.projectsRoot || '默认本地工作区目录';
      }
      const verEl = document.getElementById('settings-app-version');
      const footerVer = document.querySelector('.settings-version-bar');
      const ver = data?.environment?.appVersion || data?.version || '';
      if (ver) {
        if (verEl) verEl.textContent = ver;
        if (footerVer) footerVer.textContent = ver;
      }
    }).catch(() => {});

  // 会话置顶与项目分组折叠持久化（接入 /api/conversations/preferences）
  let conversationPrefs = { pinnedThreads: [], collapsedCwds: [], hiddenCwds: [] };
  const saveConversationPrefs = async next => {
    conversationPrefs = next;
    applyConversationPrefs();
    try {
      const reply = await fetch('/api/conversations/preferences', {
        method: 'PUT',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(next),
      });
      if (reply.ok) conversationPrefs = await reply.json();
    } catch {}
    applyConversationPrefs();
  };
  const applyConversationPrefs = () => {
    const pinnedContainer = document.getElementById('pinned-thread-list');
    if (pinnedContainer) {
      const pins = Array.isArray(conversationPrefs.pinnedThreads) ? conversationPrefs.pinnedThreads : [];
      pinnedContainer.hidden = pins.length === 0;
      if (pins.length) {
        const section = document.createElement('section');
        section.className = 'session-group session-group--pinned';
        const heading = document.createElement('div');
        heading.className = 'session-group__title session-group__title--static';
        heading.textContent = '置顶';
        section.append(heading);
        for (const item of pins) {
          const row = document.createElement('div');
          row.className = 'session-row';
          row.dataset.cwd = item.cwd || '';
          const openBtn = document.createElement('button');
          openBtn.type = 'button';
          openBtn.className = 'session-item';
          openBtn.dataset.thread = item.id;
          if (item.id === composerThread) openBtn.setAttribute('aria-current', 'true');
          openBtn.textContent = item.title || '置顶会话';
          openBtn.addEventListener('click', () => transfer(item.id, (ptr, len) => wasm.open_thread(ptr, len)));
          const unpinBtn = document.createElement('button');
          unpinBtn.type = 'button';
          unpinBtn.className = 'session-unpin';
          unpinBtn.title = '取消置顶';
          unpinBtn.setAttribute('aria-label', '取消置顶');
          unpinBtn.textContent = '×';
          unpinBtn.addEventListener('click', () => void window.__workbenchTogglePin(item.id, item.title, item.cwd));
          row.append(openBtn, unpinBtn);
          section.append(row);
        }
        pinnedContainer.replaceChildren(section);
      } else {
        pinnedContainer.replaceChildren();
      }
    }
    const collapsed = new Set(Array.isArray(conversationPrefs.collapsedCwds) ? conversationPrefs.collapsedCwds : []);
    for (const group of threadList.querySelectorAll('.session-group[data-cwd]')) {
      const isCollapsed = collapsed.has(group.dataset.cwd);
      group.classList.toggle('is-collapsed', isCollapsed);
      const toggle = group.querySelector('[data-toggle-group]');
      if (toggle) toggle.setAttribute('aria-expanded', String(!isCollapsed));
    }
  };
  window.__workbenchIsPinned = id => (conversationPrefs.pinnedThreads || []).some(item => item.id === id);
  window.__workbenchTogglePin = async (id, title, cwd) => {
    const pins = Array.isArray(conversationPrefs.pinnedThreads) ? [...conversationPrefs.pinnedThreads] : [];
    const idx = pins.findIndex(item => item.id === id);
    if (idx >= 0) pins.splice(idx, 1);
    else if (cwd) pins.unshift({ id, title: title || '新会话', cwd });
    await saveConversationPrefs({ ...conversationPrefs, pinnedThreads: pins });
  };
  threadList.addEventListener('click', event => {
    const toggle = event.target.closest('[data-toggle-group]');
    if (!toggle) return;
    const group = toggle.closest('.session-group[data-cwd]');
    if (!group || !group.dataset.cwd) return;
    const collapsed = new Set(Array.isArray(conversationPrefs.collapsedCwds) ? conversationPrefs.collapsedCwds : []);
    if (collapsed.has(group.dataset.cwd)) collapsed.delete(group.dataset.cwd);
    else collapsed.add(group.dataset.cwd);
    void saveConversationPrefs({ ...conversationPrefs, collapsedCwds: [...collapsed] });
  });
  new MutationObserver(applyConversationPrefs).observe(threadList, { childList: true });
  void fetch('/api/conversations/preferences', { credentials: 'same-origin', cache: 'no-store' })
    .then(reply => reply.ok ? reply.json() : null)
    .then(data => { if (data) { conversationPrefs = data; applyConversationPrefs(); } })
    .catch(() => {});

  // 输入区「当前项目权限」弹出菜单：按当前项目快速以所选权限开新会话
  const approvalMenuEl = document.getElementById('composer-approval-menu');
  approvalMenuEl?.addEventListener('click', event => {
    const btn = event.target.closest('[data-quick-permission]');
    if (!btn) return;
    const currentRow = currentThreadMenuButton()?.closest('.session-row');
    const cwd = currentRow?.dataset.cwd || document.querySelector('#directory-list .project-card')?.getAttribute('title') || '';
    approvalMenuEl.open = false;
    if (!cwd) return;
    const mode = btn.dataset.quickPermission;
    if (mode === 'auto') transfer(cwd, wasm.create_auto_review_conversation);
    else if (mode === 'workspace') transfer(cwd, wasm.create_workspace_conversation);
    else transfer(cwd, (ptr, len) => wasm.create_conversation(ptr, len));
  });
  document.addEventListener('click', event => {
    if (approvalMenuEl?.open && !approvalMenuEl.contains(event.target)) approvalMenuEl.open = false;
  });
  document.getElementById('legacy-reopen-thread')?.addEventListener('click', () => {
    const currentRow = currentThreadMenuButton()?.closest('.session-row');
    const cwd = currentRow?.dataset.cwd || document.querySelector('#directory-list .project-card')?.getAttribute('title') || '';
    if (cwd) transfer(cwd, wasm.create_auto_review_conversation);
  });
  document.querySelectorAll('[data-history-range-btn]').forEach(btn => {
    btn.addEventListener('click', () => {
      const value = btn.dataset.historyRangeBtn;
      const sel = document.getElementById('history-range');
      if (!sel || !value) return;
      sel.value = value;
      document.querySelectorAll('[data-history-range-btn]').forEach(b =>
        b.setAttribute('aria-pressed', String(b === btn)));
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    });
  });
  if (!window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
    window.addEventListener('pointermove', event => {
      const gaze = document.getElementById('mascot-gaze');
      if (!gaze || !gaze.isConnected) return;
      const svg = gaze.ownerSVGElement;
      if (!svg) return;
      const rect = svg.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      const dx = event.clientX - (rect.left + rect.width / 2);
      const dy = event.clientY - (rect.top + rect.height / 2);
      const dist = Math.hypot(dx, dy);
      const reach = dist < 1 ? 0 : Math.min(1, dist / 240);
      const gx = dist < 1 ? 0 : (dx / dist) * reach * 11;
      const gy = dist < 1 ? 0 : (dy / dist) * reach * 9;
      gaze.setAttribute('transform', `translate(${gx.toFixed(2)} ${gy.toFixed(2)})`);
    }, { passive: true });
  }
  productsPage?.addEventListener('click', event => {
    if (event.target.closest('[data-product-toggle-create]')) {
      const tools = productsPage.querySelector('.product-tools');
      if (tools) {
        tools.hidden = !tools.hidden;
        if (!tools.hidden) tools.querySelector('details')?.setAttribute('open', '');
      }
      return;
    }
    const tab = event.target.closest('[data-product-tab]');
    if (!tab) return;
    const section = tab.dataset.productTab;
    productsPage.dataset.productSection = section;
    const titleEl = document.getElementById('products-section-title');
    if (titleEl) titleEl.textContent = tab.textContent || '商品管理';
    for (const btn of productsPage.querySelectorAll('[data-product-tab]')) {
      if (btn === tab) btn.setAttribute('aria-current', 'page');
      else btn.removeAttribute('aria-current');
    }
  });
  pluginsList.addEventListener('click', event => {
    if (event.target.closest('[data-plugins-refresh]')) wasm.load_plugins(true);
    const detail = event.target.closest('[data-plugin-detail]');
    const change = event.target.closest('[data-plugin-change]');
    if (detail && wasm.open_plugin(Number(detail.dataset.pluginDetail), false)
      || change && wasm.open_plugin(Number(change.dataset.pluginChange), true)) pluginDialog.showModal();
  });
  pluginDialog.addEventListener('click', event => {
    if (event.target.closest('[data-plugin-close]')) pluginDialog.close();
    else if (event.target.closest('[data-plugin-confirm]') && wasm.confirm_plugin_change()) pluginDialog.close();
  });
  pluginDialog.addEventListener('close', () => wasm.cancel_plugin_change());
  skillPicker.addEventListener('click', event => {
    if (event.target.closest('[data-reload-skills]')) wasm.load_skills(true);
    const button = event.target.closest('[data-skill-index]');
    if (button && wasm.choose_skill(Number(button.dataset.skillIndex))) skillPicker.close();
  });
  document.getElementById('video-create').addEventListener('click', () => {
    transfer(crypto.randomUUID(), (ptr, len) => wasm.start_video_draft(ptr, len));
  });
  videoList.addEventListener('click', event => {
    const button = event.target.closest('[data-video-id]');
    if (button) transfer(button.dataset.videoId, (ptr, len) => wasm.select_video(ptr, len));
  });
  document.getElementById('video-detail').addEventListener('submit', event => {
    const shotForm = event.target.closest('[data-shot-form]');
    if (shotForm) {
      event.preventDefault();
      saveVideoShots(shotForm);
      return;
    }
    if (videoPage.querySelector('[data-shot-dirty]')) {
      event.preventDefault();
      document.getElementById('video-notice').textContent = '请先保存分镜修改';
      return;
    }
    const importForm = event.target.closest('[data-video-import]');
    if (importForm) {
      event.preventDefault();
      void importVideo(importForm);
      return;
    }
    const form = event.target.closest('[data-video-settings]');
    if (!form) return;
    event.preventDefault();
    const fields = Object.fromEntries(new FormData(form));
    fields.targetSeconds = Number(fields.targetSeconds);
    transfer(JSON.stringify(fields), (ptr, len) => wasm.save_video_settings(ptr, len));
  });
  document.getElementById('video-detail').addEventListener('click', event => {
    const add = event.target.closest('[data-add-video-shot]');
    if (add) addVideoShot(add.closest('[data-shot-form]'));
    const render = event.target.closest('[data-video-preview], [data-video-approve], [data-video-final]');
    if (render && !render.disabled) {
      if (videoPage.querySelector('[data-shot-dirty]')) {
        document.getElementById('video-notice').textContent = '请先保存分镜修改';
      } else {
        const { videoPreview, videoApprove, videoFinal } = render.dataset;
        const action = videoFinal ? 2 : videoApprove ? 1 : 0;
        transfer(videoPreview ?? videoApprove ?? videoFinal, (ptr, len) => wasm.start_video_render(ptr, len, action));
      }
    }
  });
  document.getElementById('video-detail').addEventListener('input', event => {
    const form = event.target.closest('[data-shot-form]');
    if (form) form.dataset.shotDirty = '';
  });
  document.getElementById('video-detail').addEventListener('change', event => {
    const shots = event.target.closest('[data-shot-form]');
    if (shots) shots.dataset.shotDirty = '';
    if (event.target.name === 'template' && event.target.value === 'material') {
      event.target.closest('form').querySelector('[name="ratio"]').value = '16:9';
    }
  });
  for (const id of ['rongjing-files', 'rongjing-folder']) {
    document.getElementById(id).addEventListener('change', event => void importRongjing(event.currentTarget));
  }
  for (const id of ['rongjing-embed-video-files','rongjing-embed-video-folder']) {
    document.getElementById(id).addEventListener('change',event=>void importRongjingVideos(event.currentTarget));
  }
  document.getElementById('rongjing-embed-video-sources').addEventListener('change',event=>{
    if (!event.target.matches('[data-video-override],[data-video-template]')) return;
    const row = event.target.closest('[data-rongjing-video-asset]');
    if (!row) return;
    const custom = row.querySelector('[data-video-override]').checked;
    row.querySelector('[data-video-options]').hidden = !custom;
    const keys = [...row.querySelectorAll('[data-video-template]:checked')].map(input=>input.value);
    transfer(JSON.stringify({assetId:row.dataset.rongjingVideoAsset,custom,keys}),
      (ptr,len)=>wasm.set_rongjing_video_templates(ptr,len));
  });
  const documentPanel = document.getElementById('rongjing-document-export');
  const documentExport = documentPanel.querySelector('form');
  const documentFormat = documentExport.elements.namedItem('format');
  const documentConverter = documentExport.elements.namedItem('converter');
  const exportStop = bindDocumentStop(document.getElementById('rongjing-document-stop'));
  const converterChoice = document.getElementById('rongjing-document-converter-choice');
  const converterNotice = document.getElementById('rongjing-document-converter-notice');
  const converterNames = {
    ppt_mac: 'PowerPoint（macOS）', ppt_com: 'PowerPoint（Windows）',
    word_mac: 'Word（macOS）', word_com: 'Word（Windows）', libreoffice: 'LibreOffice',
  };
  let officeBackends;
  let backendLoading = false;
  let backendError = '';
  function showConverters() {
    const format = documentFormat.value;
    const previous = documentConverter.value;
    const prefix = format === 'ppt' ? 'ppt_' : 'word_';
    const choices = (officeBackends ?? []).filter(key =>
      Object.hasOwn(converterNames, key) && (key.startsWith(prefix) || key === 'libreoffice'));
    converterChoice.hidden = format === 'pdf';
    documentConverter.replaceChildren(new Option('自动选择', 'auto'),
      ...choices.map(key => new Option(converterNames[key], key)));
    documentConverter.value = choices.includes(previous) ? previous : 'auto';
    converterNotice.textContent = format === 'pdf' ? '' : backendError ||
      (officeBackends && !choices.length ? '尚未检测到可转换此资料的 Microsoft Office 或 LibreOffice。' : '');
  }
  documentPanel.addEventListener('toggle', async () => {
    if (!documentPanel.open || backendLoading) return;
    backendLoading = true;
    try {
      const response = await fetch('/api/rongjing/office-backends', { credentials:'same-origin', redirect:'error' });
      const data = await response.json();
      if (!response.ok || !Array.isArray(data.backends)) throw new Error('probe');
      officeBackends = data.backends;
      backendError = '';
    } catch {
      officeBackends = undefined;
      backendError = '暂时无法读取转换软件列表，可使用自动选择。';
    } finally {
      backendLoading = false;
      showConverters();
    }
  });
  documentFormat.addEventListener('change', showConverters);
  documentExport.addEventListener('submit', async event => {
    event.preventDefault();
    if (documentExport.getAttribute('aria-busy') === 'true') return;
    const notice = document.getElementById('rongjing-document-notice');
    const fields = new FormData(documentExport);
    const buttons = documentExport.querySelectorAll('button[type="submit"]');
    documentExport.setAttribute('aria-busy', 'true');
    buttons.forEach(button => { button.disabled = true; });
    const runId = exportStop.begin();
    notice.textContent = '选择资料和保存目录，页图生成后会在这里显示结果。';
    try {
      const result = await window.__TAURI_INTERNALS__.invoke('workbench_export_document_pages', {
        format: fields.get('format'),
        folder: event.submitter?.value === 'folder',
        maxPages: Number(fields.get('maxPages')),
        converter: fields.get('converter'),
        runId,
      });
      notice.textContent = result?.cancelled ? '已停止资料导出。' : '';
      if (result?.count) {
        notice.textContent += `已保存 ${result.count} 张页图（${result.documents} 份资料完整导出），目录 ${result.directory}`;
      } else if (result?.directory) {
        notice.textContent += `输出目录为 ${result.directory}`;
      }
      if (result?.failures?.length) {
        const details = document.createElement('details');
        const summary = document.createElement('summary');
        summary.textContent = `${result.failures.length} 份资料未完成`;
        const list = document.createElement('ul');
        for (const failure of result.failures) {
          const item = document.createElement('li');
          item.textContent = `${failure.name}（${failure.reason}）`;
          list.append(item);
        }
        details.append(summary, list);
        notice.append(details);
      }
    } catch (error) {
      notice.textContent = typeof error === 'string' ? error : '资料导出失败';
    } finally {
      exportStop.finish();
      buttons.forEach(button => { button.disabled = false; });
      documentExport.removeAttribute('aria-busy');
    }
  });
  const collageSettings = document.getElementById('rongjing-collage-settings');
  bindCleanPreview();
  bindRongjingMusic();
  document.getElementById('rongjing-page-video-preview-start').addEventListener('click', () => {
    const form = new FormData(rongjingForm);
    const input = {...Object.fromEntries(form),templateKeys:form.getAll('templateKeys'),pageMusicIds:form.getAll('pageMusicIds')};
    transfer(JSON.stringify(input), (ptr,len) => wasm.preview_rongjing_page_video(ptr,len));
  });
  const pageSettings = document.getElementById('rongjing-page-video-settings');
  pageSettings.addEventListener('toggle', () => {
    if (!pageSettings.open) wasm.clear_rongjing_page_video_preview();
  });
  rongjingForm.addEventListener('change', event => {
    if (['templateKeys','pageDirection','pageMusicMode','pageMusicIds','pageMusicVolume','realismEnabled','realismStrength'].includes(event.target.name)) {
      wasm.clear_rongjing_page_video_preview();
    }
  });
  bindRongjingBackgroundSettings();
  bindCollageSources();
  bindCollageTemplates(collageSettings);
  bindCollageTexts(collageSettings);
  collageSettings.addEventListener('toggle', refreshCollagePreview);
  const backgroundFile = document.getElementById('rongjing-collage-background-file');
  collageSettings.addEventListener('change', event => {
    if (event.target !== backgroundFile) refreshCollagePreview();
  });
  let collageBackgroundRevision = 0;
  backgroundFile.addEventListener('change', async () => {
    const file = backgroundFile.files[0];
    backgroundFile.value = '';
    if (!file) return;
    const revision = ++collageBackgroundRevision;
    const field = rongjingForm.elements.namedItem('collageBackgroundId');
    const notice = document.getElementById('rongjing-collage-background-notice');
    field.value = '';
    notice.textContent = '正在导入背景图…';
    refreshCollagePreview();
    try {
      const response = await fetch('/api/rongjing/backgrounds', {method:'POST', credentials:'same-origin',
        redirect:'error', headers:{'Content-Type':'application/octet-stream'}, body:file});
      const data = await response.json();
      if (!response.ok || typeof data.backgroundId !== 'string') throw new Error(data.error || '背景图导入失败');
      if (revision !== collageBackgroundRevision) return;
      field.value = data.backgroundId;
      notice.textContent = file.name;
    } catch (error) {
      if (revision !== collageBackgroundRevision) return;
      notice.textContent = error instanceof Error ? error.message : '背景图导入失败';
    }
    refreshCollagePreview();
  });
  rongjingForm.addEventListener('submit', event => {
    event.preventDefault();
    const form = new FormData(rongjingForm);
    const input = event.submitter?.value === 'collage' ? collageFormInput(form) : Object.fromEntries(form);
    input.templateKeys = form.getAll('templateKeys');
    input.pageMusicIds = form.getAll('pageMusicIds');
    input.mode = event.submitter?.value || 'batch';
    input.submissionId = crypto.randomUUID();
    transfer(JSON.stringify(input), (ptr, len) => wasm.submit_rongjing(ptr, len));
  });
  rongjingForm.addEventListener('click', event => {
    if (event.target.closest('[data-rongjing-stop]')) wasm.cancel_rongjing();
    if (event.target.closest('[data-rongjing-retry]')) wasm.retry_rongjing();
  });
  document.getElementById('rongjing-history-panel').addEventListener('toggle', event => {
    if (event.currentTarget.open) wasm.history_rongjing();
  });
  document.getElementById('rongjing-history').addEventListener('click', event => {
    const button = event.target.closest('[data-rongjing-job]');
    if (button) transfer(button.dataset.rongjingJob, (ptr, len) => wasm.select_rongjing(ptr, len));
  });
  document.getElementById('rongjing-output').addEventListener('click', async event => {
    const button = event.target.closest('[data-rongjing-export]');
    if (!button || rongjingExportOpen) return;
    const notice = button.parentElement.querySelector('[data-rongjing-export-notice]');
    notice.textContent = '';
    button.disabled = true;
    rongjingExportOpen = true;
    try {
      const result = await window.__TAURI_INTERNALS__.invoke('workbench_export_rongjing', {
        project: button.dataset.project, job: button.dataset.rongjingExport,
      });
      if (result && button.isConnected) notice.textContent = `已保存 ${result.count} 张图片到 ${result.directory}`;
    } catch (error) {
      if (button.isConnected) notice.textContent = typeof error === 'string' ? error : '成品保存失败';
    } finally {
      button.disabled = false;
      rongjingExportOpen = false;
    }
  });
  setInterval(() => wasm.poll_rongjing(), 600);
  setInterval(() => {
    if (!videoPage.hidden) wasm.poll_video_preview();
  }, 700);
  bindSketch();
  snapshotOpen.hidden = !(navigator.platform.startsWith('Mac') && window.__TAURI_INTERNALS__);
  snapshotOpen.addEventListener('click', chooseSnapshot);
  snapshotSave.addEventListener('click', saveSnapshot);
  snapshotDialog.addEventListener('close', () => {
    discardSnapshot(snapshotSelection);
    snapshotSelection = undefined;
    snapshotImage.removeAttribute('src');
  });
  draft.addEventListener('paste', importConversationAttachments);
  const attachmentDropTarget = composer.closest('.main-stage');
  attachmentDropTarget.addEventListener('dragover', event => {
    if (event.isTrusted && Array.from(event.dataTransfer?.types || []).includes('Files')) {
      event.preventDefault();
      event.dataTransfer.dropEffect = 'copy';
    }
  });
  attachmentDropTarget.addEventListener('drop', importConversationAttachments);
  attachmentTools.addEventListener('click', async event => {
    const button = event.target.closest('button[data-pick-attachment]');
    if (!button || attachmentPickerOpen || !composerThread) return;
    const selection = composerSelection;
    attachmentPickerOpen = true;
    try {
      const kind = button.dataset.pickAttachment;
      if (kind === 'project-reference') {
        const reply = await fetch(`/api/conversations/${encodeURIComponent(composerThread)}/project-reference`,
          { credentials: 'same-origin', redirect: 'error', cache: 'no-store' });
        const reference = await reply.json();
        if (!reply.ok) throw reference.error || '无法读取项目正文';
        changeAttachments(selection, { files: [reference] });
        return;
      }
      const files = await window.__TAURI_INTERNALS__.invoke('workbench_pick_attachments', { kind, thread: composerThread });
      if (files.length) changeAttachments(selection, { files });
    } catch (error) {
      changeAttachments(selection, { error: typeof error === 'string' ? error : '附件选择失败' });
    } finally { attachmentPickerOpen = false; }
  });
  approvalPanel.addEventListener('click', event => {
    const verify = event.target.closest('button[data-mcp-verification]');
    if (verify) {
      const fieldset = verify.closest('fieldset');
      const status = fieldset?.querySelector('[data-mcp-verification-status]');
      if (!event.isTrusted || !fieldset || fieldset.disabled || !status || !composerThread) return;
      const input = { threadId: composerThread, requestId: verify.dataset.requestId,
        connectionNonce: verify.dataset.connectionNonce };
      const generation = Number(verify.dataset.generation);
      const key = Number(verify.dataset.mcpVerification);
      fieldset.disabled = true;
      status.hidden = true;
      void workspaceSelection.then(() => window.__TAURI_INTERNALS__.invoke('workbench_open_mcp_verification', input))
        .then(opened => { if (opened) wasm.finish_mcp_verification(generation, key); })
        .catch(error => { status.textContent = String(error); status.hidden = false; })
        .finally(() => { fieldset.disabled = false; });
      return;
    }
    const button = event.target.closest('button[data-approval]');
    if (button && !button.disabled) {
      wasm.respond_to_approval(Number(button.dataset.generation), Number(button.dataset.approval), Number(button.dataset.accept));
    }
  });
  approvalPanel.addEventListener('submit', event => {
    const form = event.target;
    if (!form.matches('form[data-approval-form]')) return;
    event.preventDefault();
    const fields = Object.fromEntries(new FormData(form));
    transfer(JSON.stringify(fields), (ptr, len) => wasm.submit_approval_form(
      Number(form.dataset.generation), Number(form.dataset.approvalForm), ptr, len));
  });
  // 图文合成 6 子页原貌交互联动
  (() => {
    const rjPage = document.getElementById('rongjing-page');
    const rjForm = document.getElementById('rongjing-form');
    if (!rjPage || !rjForm) return;
    // 1. 批量导出：处理模式分段（图片文件夹 / 图片批量 / 视频文件）
    const batchModeSeg = document.getElementById('rj-batch-mode-seg');
    batchModeSeg?.addEventListener('click', event => {
      const btn = event.target.closest('button[data-batch-submode]');
      if (!btn) return;
      const sub = btn.dataset.batchSubmode;
      rjPage.dataset.batchMode = sub;
      for (const item of batchModeSeg.querySelectorAll('button[data-batch-submode]')) {
        item.setAttribute('aria-pressed', String(item === btn));
      }
      const embedBox = document.getElementById('rongjing-embed-video-settings');
      const pageVidBox = document.getElementById('rongjing-page-video-settings');
      if (embedBox) embedBox.open = sub === 'video';
      if (pageVidBox) pageVidBox.open = sub === 'video';
    });
    // 2. 批量导出：批次差异化分段 & 实拍强度数值
    const divSeg = document.getElementById('rj-diversify-seg');
    const divSel = rjForm.elements.namedItem('batchDiversify');
    divSeg?.addEventListener('click', event => {
      const btn = event.target.closest('button[data-diversify]');
      if (!btn) return;
      if (divSel) divSel.value = btn.dataset.diversify;
      for (const item of divSeg.querySelectorAll('button[data-diversify]')) {
        item.setAttribute('aria-pressed', String(item === btn));
      }
    });
    const realismRange = rjForm.elements.namedItem('realismStrength');
    const realismVal = document.getElementById('rj-realism-val');
    realismRange?.addEventListener('input', () => {
      if (realismVal) realismVal.textContent = String(realismRange.value);
    });
    // 3. 批量导出：统一选模板弹窗与分组清单同步
    const pickerDialog = document.getElementById('rj-tpl-picker-dialog');
    const pickerList = document.getElementById('rj-tpl-picker-list');
    const pickerSearch = document.getElementById('rj-tpl-picker-search');
    const pickerCount = document.getElementById('rj-tpl-picker-count');
    const pickedSummary = document.getElementById('rj-batch-picked-summary');
    const groupRowsEl = document.getElementById('rj-batch-group-rows');
    const sourcesEl = document.getElementById('rongjing-sources');
    const getAllTemplates = () => [...document.querySelectorAll('#rongjing-templates .rongjing-card')].map(card => ({
      key: card.dataset.rongjingCard || card.querySelector('input[name="templateKeys"]')?.value || '',
      name: card.querySelector('.rongjing-card__name')?.textContent || '',
      cat: card.querySelector('.rongjing-card__cat')?.textContent || '未分类',
      checked: Boolean(card.querySelector('input[name="templateKeys"]')?.checked),
    })).filter(t => t.key);
    const syncBatchStage = () => {
      const all = getAllTemplates();
      const picked = all.filter(t => t.checked);
      if (pickedSummary) {
        pickedSummary.textContent = picked.length
          ? `已选 ${picked.length} 个模板（${picked.slice(0, 3).map(t => t.name).join('、')}${picked.length > 3 ? '…' : ''}）`
          : `未选择模板（共 ${all.length} 个可用）`;
      }
      if (!groupRowsEl) return;
      const srcText = (sourcesEl?.textContent || '').trim();
      const m = srcText.match(/已导入\s*(\d+)\s*张/);
      if (!m) {
        groupRowsEl.innerHTML = '<p class="rj-muted-hint">从左侧选择图片，分组清单将显示在这里。</p>';
        return;
      }
      const count = m[1];
      const tplLabel = picked.length ? `已选 ${picked.length} 个模板` : '点击选择模板…';
      groupRowsEl.innerHTML = `<div class="rj-batch-table__row"><span>当前导入图片组</span><span>${count} 张</span><button type="button" class="rj-link-btn" data-open-tpl-picker>${tplLabel}</button><span class="rj-muted-hint">就绪</span></div>`;
    };
    const renderPickerList = () => {
      if (!pickerList) return;
      const kw = (pickerSearch?.value || '').trim().toLowerCase();
      const all = getAllTemplates();
      const filtered = kw ? all.filter(t => t.name.toLowerCase().includes(kw) || t.cat.toLowerCase().includes(kw)) : all;
      const groups = new Map();
      for (const item of filtered) {
        if (!groups.has(item.cat)) groups.set(item.cat, []);
        groups.get(item.cat).push(item);
      }
      const frag = document.createDocumentFragment();
      for (const [cat, items] of groups) {
        const sec = document.createElement('div');
        sec.className = 'rj-picker-group';
        const h4 = document.createElement('h4');
        h4.textContent = `${cat}（${items.length}）`;
        sec.append(h4);
        const grid = document.createElement('div');
        grid.className = 'rj-picker-grid';
        for (const item of items) {
          const lb = document.createElement('label');
          lb.className = 'rj-picker-item';
          const cb = document.createElement('input');
          cb.type = 'checkbox';
          cb.value = item.key;
          cb.checked = item.checked;
          const sp = document.createElement('span');
          sp.textContent = item.name;
          lb.append(cb, sp);
          grid.append(lb);
        }
        sec.append(grid);
        frag.append(sec);
      }
      if (!filtered.length) {
        const p = document.createElement('p');
        p.className = 'rj-muted-hint';
        p.textContent = '没有匹配的模板。';
        frag.append(p);
      }
      pickerList.replaceChildren(frag);
      if (pickerCount) pickerCount.textContent = `已选 ${pickerList.querySelectorAll('input:checked').length} 个`;
    };
    const openPicker = () => {
      if (!pickerDialog) return;
      if (pickerSearch) pickerSearch.value = '';
      renderPickerList();
      if (!pickerDialog.open) pickerDialog.showModal();
    };
    document.getElementById('rj-batch-pick-templates')?.addEventListener('click', openPicker);
    groupRowsEl?.addEventListener('click', event => {
      if (event.target.closest('[data-open-tpl-picker]')) openPicker();
    });
    pickerSearch?.addEventListener('input', renderPickerList);
    pickerList?.addEventListener('change', () => {
      if (pickerCount) pickerCount.textContent = `已选 ${pickerList.querySelectorAll('input:checked').length} 个`;
    });
    document.getElementById('rj-tpl-picker-all')?.addEventListener('click', () => {
      pickerList?.querySelectorAll('input[type="checkbox"]').forEach(cb => { cb.checked = true; });
      if (pickerCount) pickerCount.textContent = `已选 ${pickerList?.querySelectorAll('input:checked').length || 0} 个`;
    });
    document.getElementById('rj-tpl-picker-none')?.addEventListener('click', () => {
      pickerList?.querySelectorAll('input[type="checkbox"]').forEach(cb => { cb.checked = false; });
      if (pickerCount) pickerCount.textContent = '已选 0 个';
    });
    document.getElementById('rj-tpl-picker-cancel')?.addEventListener('click', () => pickerDialog?.close());
    document.getElementById('rj-tpl-picker-confirm')?.addEventListener('click', () => {
      const checkedKeys = new Set([...(pickerList?.querySelectorAll('input:checked') || [])].map(el => el.value));
      document.querySelectorAll('#rongjing-templates input[name="templateKeys"]').forEach(cb => {
        cb.checked = checkedKeys.has(cb.value);
      });
      syncBatchStage();
      pickerDialog?.close();
    });
    const templatesContainer = document.getElementById('rongjing-templates');
    if (templatesContainer) new MutationObserver(syncBatchStage).observe(templatesContainer, { childList: true, subtree: true });
    if (sourcesEl) new MutationObserver(syncBatchStage).observe(sourcesEl, { childList: true, characterData: true, subtree: true });
    syncBatchStage();
    // 4. 资料导出：PPT/Word/PDF 分段按钮双向同步 & 状态徽标
    const docSeg = document.getElementById('rj-doc-format-seg');
    const docSelect = document.querySelector('#rongjing-document-export select[name="format"]');
    docSeg?.addEventListener('click', event => {
      const btn = event.target.closest('button[data-doc-format]');
      if (!btn) return;
      if (docSelect) {
        docSelect.value = btn.dataset.docFormat;
        docSelect.dispatchEvent(new Event('change', { bubbles: true }));
      }
      for (const item of docSeg.querySelectorAll('button[data-doc-format]')) {
        item.setAttribute('aria-pressed', String(item === btn));
      }
    });
    // 5. 拼图：快捷预设 2x1 ~ 4x2 / 自动适配
    document.getElementById('rj-collage-presets')?.addEventListener('click', event => {
      const btn = event.target.closest('button[data-preset]');
      if (!btn) return;
      const preset = btn.dataset.preset;
      const rowsInput = rjForm.elements.namedItem('collageRows');
      const colsInput = rjForm.elements.namedItem('collageCols');
      const layoutSel = rjForm.elements.namedItem('collageLayout');
      if (preset === 'auto') {
        if (layoutSel) layoutSel.value = 'grid';
        if (rowsInput) rowsInput.value = '2';
        if (colsInput) colsInput.value = '2';
      } else {
        const [c, r] = preset.split('x');
        if (layoutSel) layoutSel.value = 'grid';
        if (rowsInput) rowsInput.value = r;
        if (colsInput) colsInput.value = c;
      }
      for (const item of document.querySelectorAll('#rj-collage-presets button[data-preset]')) {
        item.setAttribute('aria-pressed', String(item === btn));
      }
      rowsInput?.dispatchEvent(new Event('change', { bubbles: true }));
    });
    // 6. 去水印：轻 / 中 / 强分段同步
    const cleanSeg = document.getElementById('rj-clean-strength-seg');
    const cleanSel = rjForm.elements.namedItem('cleanStrength');
    cleanSeg?.addEventListener('click', event => {
      const btn = event.target.closest('button[data-clean-strength]');
      if (!btn) return;
      if (cleanSel) {
        cleanSel.value = btn.dataset.cleanStrength;
        cleanSel.dispatchEvent(new Event('change', { bubbles: true }));
      }
      for (const item of cleanSeg.querySelectorAll('button[data-clean-strength]')) {
        item.setAttribute('aria-pressed', String(item === btn));
      }
    });
    // 7. AI 背景生成结果显隐空态提示
    const rjOut = document.getElementById('rongjing-output');
    const aiEmpty = document.getElementById('rj-ai-empty-hint');
    if (rjOut && aiEmpty) {
      new MutationObserver(() => {
        aiEmpty.hidden = rjOut.innerHTML.trim().length > 0;
      }).observe(rjOut, { childList: true, subtree: true });
    }
    // 8. 模板配置：输出尺寸下拉 & 预览文件名中文回显
    const sizeMode = document.getElementById('rj-output-size-mode');
    const sizeCustom = document.getElementById('rj-output-size-custom');
    const tplForm = document.getElementById('rongjing-template-form');
    sizeMode?.addEventListener('change', () => {
      const custom = sizeMode.value === 'custom';
      if (sizeCustom) sizeCustom.hidden = !custom;
      if (!custom && tplForm) {
        const w = tplForm.querySelector('[name="outputWidth"]');
        const h = tplForm.querySelector('[name="outputHeight"]');
        if (w) w.value = '';
        if (h) h.value = '';
      }
    });
    const previewFileInput = tplForm?.querySelector('input[name="previewSource"]');
    const previewFilename = document.getElementById('rj-preview-filename');
    previewFileInput?.addEventListener('change', () => {
      const name = previewFileInput.files?.[0]?.name || '选择一张预览图';
      if (previewFilename) {
        previewFilename.textContent = name;
        previewFilename.classList.toggle('is-set', Boolean(previewFileInput.files?.[0]));
      }
    });

    // 9. 内容雷达：点击账号查看笔记数据与分析 + 动态监控联动 + 底部内嵌 AI 聊天栏
    let researchProjectId = '';
    let selectedResearchAccount = null;
    void fetch('/api/bootstrap', { credentials: 'same-origin', cache: 'no-store' })
      .then(r => r.ok ? r.json() : null)
      .then(d => { researchProjectId = d?.businessWorkspaces?.research?.id || ''; })
      .catch(() => {});
    const analyticsBody = document.getElementById('research-account-analytics-body');
    const monitorSelect = document.getElementById('research-monitor-account');
    const researchListEl = document.getElementById('research-list');
    const chatContextLabel = document.getElementById('research-chat-context-label');
    const syncMonitorAccounts = () => {
      if (!monitorSelect || !researchListEl) return;
      const items = [...researchListEl.querySelectorAll('.research-account')];
      if (!items.length) return;
      const cur = monitorSelect.value;
      monitorSelect.replaceChildren(...items.map(li => {
        const opt = document.createElement('option');
        opt.value = li.dataset.researchAccountId || li.dataset.accountName || '';
        opt.textContent = `${li.dataset.accountName || '未命名账号'} · ${li.dataset.accountPlatform || ''}`;
        return opt;
      }));
      if (cur) monitorSelect.value = cur;
    };
    const renderAccountAnalytics = async account => {
      if (!analyticsBody) return;
      selectedResearchAccount = account;
      if (chatContextLabel) chatContextLabel.textContent = `内容雷达 · ${account.name}（${account.platform}）`;
      analyticsBody.innerHTML = `<div class="research-analytics-head"><div><h3>${account.name}</h3><p class="rj-muted-hint">${account.platform}${account.url ? ` · ${account.url}` : ''}</p></div><div class="research-analytics-actions"><button type="button" data-ra-collect>采集作品链接</button><button type="button" class="btn-primary" data-ra-ask>让 AI 分析该账号</button></div></div><p class="rj-muted-hint">正在读取已采集的笔记与互动数据…</p>`;
      let jobs = [];
      if (researchProjectId) {
        try {
          const res = await fetch(`/api/research/projects/${encodeURIComponent(researchProjectId)}/jobs`, { credentials: 'same-origin' });
          if (res.ok) jobs = await res.json();
        } catch {}
      }
      const rows = Array.isArray(jobs) ? jobs : [];
      const matched = rows.filter(j => {
        const hay = `${j.title || ''} ${j.input || ''} ${j.message || ''}`.toLowerCase();
        return hay.includes((account.name || '').toLowerCase()) || (account.url && hay.includes(account.url.toLowerCase()));
      });
      const listToShow = matched.length ? matched : rows.slice(0, 12);
      const heading = matched.length ? `已关联该账号的采集记录（${matched.length} 条）` : `内容雷达近期作品分析记录（${listToShow.length} 条）`;
      const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
      const totalItems = listToShow.reduce((acc, j) => acc + (Array.isArray(j.items) ? j.items.length : (j.itemCount || 0)), 0);
      const tableRows = listToShow.map(j => {
        const date = String(j.createdAt || '').split('T')[0] || '—';
        const statusMap = { complete: '已完成', running: '采集中', partial: '部分完成', failed: '未完成', blocked: '待处理', cancelled: '已停止' };
        const st = statusMap[j.status] || '已记录';
        return `<tr data-ra-job-id="${esc(j.id || '')}"><td><strong>${esc(j.title || '采集作品')}</strong></td><td>${esc(date)}</td><td><span class="research-status-pill">${esc(st)}</span></td><td><button type="button" class="rj-link-btn" data-ra-open-job="${esc(j.id || '')}">查看笔记明细</button></td></tr>`;
      }).join('');
      analyticsBody.innerHTML = `<div class="research-analytics-head"><div><h3>${esc(account.name)}</h3><p class="rj-muted-hint">${esc(account.platform)}${account.url ? ` · ${esc(account.url)}` : ''}</p></div><div class="research-analytics-actions"><button type="button" data-ra-collect>单条采集 / 下载</button><button type="button" class="btn-primary" data-ra-ask>带入 AI 分析</button></div></div>
        <div class="research-kpi-grid"><div class="research-kpi"><span>相关采集任务</span><strong>${matched.length}</strong></div><div class="research-kpi"><span>可分析作品</span><strong>${totalItems || listToShow.length}</strong></div><div class="research-kpi"><span>平台</span><strong>${esc(account.platform)}</strong></div></div>
        <div class="research-analytics-section"><h4>${heading}</h4>${listToShow.length ? `<div class="research-table-wrap"><table class="research-data-table"><thead><tr><th>作品 / 采集记录</th><th>日期</th><th>状态</th><th>操作</th></tr></thead><tbody>${tableRows}</tbody></table></div>` : `<p class="rj-muted-hint">还没有该账号的作品采集记录。点击右上角「单条采集 / 下载」粘贴作品分享链接，或在下方聊天框直接让 AI 帮你采集与分析。</p>`}</div>`;
    };
    researchListEl?.addEventListener('click', event => {
      const btn = event.target.closest('[data-research-account-pick]');
      if (!btn) return;
      const li = btn.closest('.research-account');
      if (!li) return;
      for (const row of researchListEl.querySelectorAll('.research-account')) {
        row.classList.toggle('is-selected', row === li);
      }
      void renderAccountAnalytics({
        id: li.dataset.researchAccountId || '',
        name: li.dataset.accountName || '未命名账号',
        platform: li.dataset.accountPlatform || '小红书',
        url: li.dataset.accountUrl || '',
      });
    });
    analyticsBody?.addEventListener('click', async event => {
      if (event.target.closest('[data-ra-collect]')) {
        document.getElementById('research-quick-collect')?.click();
        return;
      }
      if (event.target.closest('[data-ra-ask]')) {
        const input = document.getElementById('research-chat-input');
        if (input && selectedResearchAccount) {
          input.value = `请结合内容雷达数据，帮我分析「${selectedResearchAccount.name}」（${selectedResearchAccount.platform}）的近期笔记表现、爆款共性与可借鉴选题。`;
          input.focus();
        }
        return;
      }
      const openJob = event.target.closest('[data-ra-open-job]');
      if (openJob && researchProjectId) {
        const jid = openJob.dataset.raOpenJob;
        const detailEl = document.getElementById('research-detail');
        if (!jid || !detailEl) return;
        detailEl.hidden = false;
        detailEl.innerHTML = '<p class="rj-muted-hint">正在读取笔记明细与互动指标…</p>';
        try {
          const res = await fetch(`/api/research/projects/${encodeURIComponent(researchProjectId)}/jobs/${encodeURIComponent(jid)}`, { credentials: 'same-origin' });
          const data = await res.json();
          const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
          const items = Array.isArray(data.items) ? data.items : [];
          if (!items.length) {
            detailEl.innerHTML = `<div class="research-detail-card"><h4>${esc(data.title || '采集详情')}</h4><p class="rj-muted-hint">${esc(data.message || '暂无结构化笔记明细。')}</p></div>`;
          } else {
            detailEl.innerHTML = `<div class="research-detail-card"><h4>${esc(data.title || '作品数据明细')}</h4><table class="research-data-table"><thead><tr><th>笔记标题</th><th>点赞</th><th>收藏</th><th>评论</th></tr></thead><tbody>${items.map(it => `<tr><td>${esc(it.title || '未命名笔记')}</td><td>${esc(it.likesRaw ?? '—')}</td><td>${esc(it.savesRaw ?? '—')}</td><td>${esc(it.commentsRaw ?? '—')}</td></tr>`).join('')}</tbody></table></div>`;
          }
        } catch {
          detailEl.innerHTML = '<p class="rj-muted-hint">作品明细读取失败。</p>';
        }
      }
    });
    if (researchListEl) new MutationObserver(syncMonitorAccounts).observe(researchListEl, { childList: true, subtree: true });
    document.getElementById('research-monitor-check')?.addEventListener('click', () => {
      wasm.select_research_tab(1);
    });
    const sendResearchChat = () => {
      const input = document.getElementById('research-chat-input');
      const prompt = (input?.value || '').trim();
      if (!prompt) return;
      const prefix = selectedResearchAccount
        ? `【内容雷达 · 关注账号：${selectedResearchAccount.name}（${selectedResearchAccount.platform}）】\n`
        : '【内容雷达】\n';
      input.value = '';
      activateModule('conversation');
      const draftEl = document.getElementById('composer-draft');
      if (draftEl) {
        draftEl.value = prefix + prompt;
        draftEl.dispatchEvent(new Event('input', { bubbles: true }));
        draftEl.focus();
      }
    };
    document.getElementById('research-chat-send')?.addEventListener('click', sendResearchChat);
    document.getElementById('research-chat-input')?.addEventListener('keydown', event => {
      if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
        event.preventDefault();
        sendResearchChat();
      }
    });
    document.getElementById('research-new-chat')?.addEventListener('click', () => {
      activateModule('conversation');
      document.getElementById('new-thread-button')?.click();
    });
    document.getElementById('research-chat-history')?.addEventListener('click', () => activateModule('conversation'));
  })();

  window.addEventListener('focus', () => wasm.refresh_auto_review_requirements());
  wasm.start();
} catch {
  accountNotice.textContent = '工作台启动失败，请重新打开。';
}
