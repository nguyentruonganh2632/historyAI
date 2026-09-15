const labels = { research: 'Nghiên cứu', fact_check: 'Đối chiếu lịch sử', script: 'Kịch bản', tts: 'Giọng đọc', timing: 'Căn thời gian', beats: 'Chia nhịp nội dung', storyboard: 'Đạo diễn hình ảnh', prompting: 'Viết câu lệnh tạo hình', visuals: 'Tạo hình ảnh/video Flow', qa: 'Kiểm tra hình ảnh/video', subtitles: 'Phụ đề', render: 'Dựng video', validation: 'Kiểm tra bản xuất' };
const statuses = { ready: 'Sẵn sàng', pending: 'Chưa chạy', stale: 'Cần cập nhật', running: 'Đang chạy', paused: 'Tạm dừng', blocked: 'Cần thao tác', failed: 'Có lỗi', succeeded: 'Xong', completed: 'Hoàn tất' };
const mediaLabels = { IMAGE: 'Ảnh tĩnh', IMAGE_MOTION: 'Ảnh chuyển động', VIDEO: 'Video', MAP: 'Bản đồ', GRAPHIC: 'Đồ họa' };
const motionLabels = { slow_zoom_in: 'Phóng vào chậm', slow_zoom_out: 'Thu ra chậm', pan_left: 'Lướt sang trái', pan_right: 'Lướt sang phải', pan_up: 'Lướt lên trên', pan_down: 'Lướt xuống dưới', pan_and_zoom: 'Vừa lướt vừa phóng', hold: 'Giữ nguyên' };
const profileLabels = { ECONOMY: 'Tiết kiệm', BALANCED: 'Cân bằng', CINEMATIC: 'Điện ảnh', CUSTOM: 'Tùy chỉnh' };
const entityLabels = { STYLE: 'Phong cách', CHARACTER: 'Nhân vật', ARMY: 'Đội quân', VEHICLE: 'Phương tiện', LOCATION: 'Địa điểm', ARCHITECTURE: 'Kiến trúc', OBJECT: 'Đồ vật' };
const claimLabels = { VERIFIED: 'Đã kiểm chứng', SUPPORTED: 'Có nguồn hỗ trợ', UNVERIFIED: 'Chưa đủ nguồn', DISPUTED: 'Nguồn mâu thuẫn', INCORRECT: 'Bị nguồn bác bỏ', CONTEXT_NEEDED: 'Cần bổ sung ngữ cảnh' };
const flowStatusLabels = { planned: 'Đã lên kế hoạch', pending: 'Đang chờ', running: 'Đang tạo', recovering: 'Đang lấy video từ Flow', recovery_pending: 'Video đã tạo · chờ tải', awaiting_manual: 'Chờ tệp cá nhân', succeeded: 'Đã tạo', failed: 'Tạo lỗi', blocked: 'Cần thao tác', generated: 'Đã tạo', approved: 'Đã duyệt', rejected: 'Đã từ chối', prompt_ready: 'Đã có câu lệnh', rendered: 'Đã dựng' };
const qaLabels = { PENDING: 'Chưa kiểm tra', PASS: 'Đạt', PASSED: 'Đạt', WARN: 'Cần xem lại', FAIL: 'Không đạt', FAILED: 'Không đạt' };
const state = { projects: [], selected: null, selectedScene: null, timer: null, data: null, review: null, editing: null, tab: 'script', services: null, loading: 0, viewRestoreToken: 0, referenceFiles: [], referenceUrls: [], sourceDrafts: [], voicePreviewUrl: null };
const $ = (selector, root = document) => root.querySelector(selector);
function node(tag, text, className) { const e = document.createElement(tag); if (text !== undefined) e.textContent = text; if (className) e.className = className; return e; }
function button(text, action, primary = false) { const b = node('button', text, `button ${primary ? 'primary' : 'secondary'}`); b.type = 'button'; b.addEventListener('click', () => safely(action, b)); return b; }
function tell(text) { $('#notice').textContent = text; }
async function request(url, method = 'GET', payload) { const r = await fetch(url, { method, headers: { 'content-type': 'application/json' }, ...(payload === undefined ? {} : { body: JSON.stringify(payload) }) }); const data = await r.json(); if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`); return data; }
async function safely(action, b) { if (b) b.disabled = true; try { await action(); } catch (e) { tell(e.message); } finally { if (b?.isConnected) b.disabled = false; } }
const api = (suffix = '', id = state.selected) => `/api/projects/${id}${suffix}`;
function artifactLink(artifact, text = 'Mở tệp') { const a = node('a', text, 'button secondary'); a.href = api('/artifact/' + artifact.path); a.target = '_blank'; a.rel = 'noopener'; return a; }
function artifactVersion(artifact) { return artifact ? `${artifact.path}|${artifact.sha256 || artifact.createdAt || artifact.bytes || ''}` : ''; }
function artifactUrl(artifact) { const version = encodeURIComponent(artifact.sha256 || artifact.createdAt || artifact.bytes || 'current'); return `${api('/artifact/' + artifact.path)}?v=${version}`; }
function download(name, value) { const url = URL.createObjectURL(new Blob([typeof value === 'string' ? value : JSON.stringify(value, null, 2)], { type: 'text/plain;charset=utf-8' })); const a = node('a'); a.href = url; a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(url), 1000); }
async function base64(file) { if (file.size > 120_000_000) throw new Error('Tệp quá lớn (tối đa 120 MB).'); return new Promise((resolve, reject) => { const r = new FileReader(); r.onload = () => resolve(r.result.split(',')[1]); r.onerror = reject; r.readAsDataURL(file); }); }

function captureViewState(root) {
  return {
    projectId: root.dataset.projectId || '', tab: root.dataset.tab || '', windowScrollY: window.scrollY,
    sceneListScrollTop: $('.scene-list', root)?.scrollTop ?? null,
    details: [...root.querySelectorAll('details')].map((details, index) => ({ index, open: details.open })),
  };
}

function restoreViewState(snapshot, root) {
  if (!snapshot || snapshot.projectId !== state.selected || snapshot.tab !== state.tab) return;
  const details = [...root.querySelectorAll('details')];
  for (const saved of snapshot.details) if (details[saved.index]) details[saved.index].open = saved.open;
  const token = ++state.viewRestoreToken;
  requestAnimationFrame(() => requestAnimationFrame(() => {
    if (token !== state.viewRestoreToken || snapshot.projectId !== state.selected || snapshot.tab !== state.tab) return;
    const sceneList = $('.scene-list', root);
    if (sceneList && snapshot.sceneListScrollTop !== null) sceneList.scrollTop = snapshot.sceneListScrollTop;
    window.scrollTo({ top: snapshot.windowScrollY, left: window.scrollX, behavior: 'auto' });
  }));
}

async function refresh() {
  clearTimeout(state.timer);
  const generation = ++state.loading;
  const listing = await request('/api/projects');
  if (generation !== state.loading) return;
  state.projects = listing.projects;
  if (!state.projects.some(p => p.id === state.selected)) state.selected = state.projects[0]?.id || null;
  const list = $('#project-list'); list.replaceChildren();
  for (const p of state.projects) {
    const row = node('div', undefined, `project-row${p.id === state.selected ? ' active' : ''}`);
    const open = button('', async () => { state.selected = p.id; state.tab = 'script'; await refresh(); });
    open.className = 'project-item';
    open.append(node('strong', p.title), node('span', `${statuses[p.status] || p.status} · ${labels[p.currentStage] || 'Chưa bắt đầu'}`));
    const remove = button('🗑', async () => {
      if (!window.confirm(`Xóa dự án “${p.title}”?\n\nDự án sẽ được chuyển vào thùng rác nội bộ và không còn xuất hiện trong danh sách.`)) return;
      try {
        await request(api('', p.id), 'DELETE', { confirmTitle: p.title });
      } catch (error) {
        if (/API route not found|HTTP 404/i.test(error.message)) throw new Error('Máy chủ HistoryAI đang chạy bản cũ. Hãy tắt và mở lại HistoryAI, sau đó bấm xóa lần nữa.');
        throw error;
      }
      if (state.selected === p.id) { state.selected = null; state.selectedScene = null; state.data = null; state.review = null; }
      tell(`Đã xóa dự án “${p.title}”.`);
      await refresh();
    });
    remove.className = 'project-delete'; remove.title = `Xóa dự án ${p.title}`; remove.setAttribute('aria-label', `Xóa dự án ${p.title}`);
    remove.disabled = p.status === 'running';
    row.append(open, remove); list.append(row);
  }
  if (!state.selected) {
    state.data = null; state.review = null;
    const empty = node('div', undefined, 'empty-state');
    empty.append(node('h2', 'Chưa có dự án'), node('p', 'Tạo một dự án mới để bắt đầu.'));
    $('#detail-panel').replaceChildren(empty);
    return;
  }
  const id = state.selected;
  const [data, review] = await Promise.all([request(api('', id)), request(api('/review', id))]);
  if (generation !== state.loading || id !== state.selected) return;
  state.data = data; state.review = review; renderDetail();
  schedulePoll(data.running ? 1800 : 5000);
}

function schedulePoll(delay = 2200) {
  clearTimeout(state.timer);
  if (!state.selected) return;
  state.timer = setTimeout(() => {
    pollRunning().catch(error => {
      tell(`Mất kết nối cập nhật tạm thời: ${error.message}. HistoryAI sẽ tự thử lại.`);
      schedulePoll(3000);
    });
  }, delay);
}

async function pollRunning() {
  clearTimeout(state.timer);
  const id = state.selected;
  if (!id) return refresh();
  const wasRunning = Boolean(state.data?.running);
  const generation = ++state.loading;
  const [data, review] = await Promise.all([request(api('', id)), request(api('/review', id))]);
  if (generation !== state.loading || id !== state.selected) return;
  state.data = data;
  state.review = review;
  if (data.running) {
    updateLiveView();
    // Patch only the changing labels and newly available media. Replacing the
    // whole DOM here would reset playback, forms and scroll positions.
    schedulePoll(1800);
    return;
  }
  if (wasRunning) return refresh();
  updateLiveView();
  schedulePoll(5000);
}

async function run(until = 'validation') {
  const provider = $('#visual-provider').value;
  await request(api('/run'), 'POST', { until, visualProvider: provider });
  tell('Đã bắt đầu. Bạn có thể theo dõi từng bước bên dưới.');
  await refresh();
}

async function runStage(stageId, disableAi = false) {
  const provider = $('#visual-provider')?.value || state.data.config.providers.visual;
  await request(api('/run'), 'POST', { from: stageId, until: stageId, visualProvider: provider, disableAi });
  tell(`${disableAi ? 'Đã chạy không dùng AI' : 'Đã khởi động'}: ${labels[stageId]}. Chỉ bước này được thực hiện.`);
  await refresh();
}

const pipelineSteps = [
  { id: 'prepare', stages: ['research','fact_check','script','tts','timing','beats','storyboard','prompting'], finish: 'prompting', label: '1. Chuẩn bị và duyệt cảnh' },
  { id: 'media', stages: ['visuals','qa'], finish: 'qa', label: '2. Tạo và kiểm tra hình ảnh/video' },
  { id: 'export', stages: ['subtitles','render','validation'], finish: 'validation', label: '3. Xuất video' },
];

function pipelineState(progress, running) {
  const completed = pipelineSteps.map(step => progress.stages?.[step.finish]?.status === 'succeeded');
  let current = completed.findIndex(value => !value);
  if (current < 0) current = pipelineSteps.length - 1;
  if (running) {
    const active = pipelineSteps.findIndex(step => step.stages.includes(progress.currentStage));
    if (active >= 0) current = active;
  }
  return { completed, current };
}

function updatePipelineControls(root, progress, running) {
  const { completed, current } = pipelineState(progress, running);
  pipelineSteps.forEach((step, index) => {
    const control = root.querySelector(`[data-pipeline-step="${step.id}"]`);
    if (!control) return;
    const unlocked = index === 0 || completed[index - 1];
    control.classList.toggle('is-current', index === current);
    control.classList.toggle('is-complete', completed[index]);
    control.classList.toggle('is-locked', !unlocked);
    control.disabled = running || !unlocked;
    control.textContent = completed[index] ? `✓ ${step.label}` : step.label;
    control.title = !unlocked ? 'Hoàn thành bước trước để mở bước này.' : index === current ? 'Bước cần thực hiện tiếp theo.' : 'Bước này đã hoàn thành; có thể chạy lại khi cần.';
  });
  const provider = $('#visual-provider', root);
  if (provider) provider.disabled = running;
}

function renderDetail() {
  const { project, state: progress, running } = state.data;
  const root = $('#detail-panel'); const previousView = captureViewState(root); root.replaceChildren();
  root.dataset.projectId = project.id; root.dataset.tab = state.tab;
  root.append(node('h2', project.title), node('p', `${statuses[progress.status] || progress.status} · Lần chạy ${progress.runCount}`, 'muted project-live-status'));
  const controls = node('div', undefined, 'run-controls pipeline-controls');
  const provider = node('select'); provider.id = 'visual-provider'; provider.setAttribute('aria-label', 'Chế độ Google Flow');
  for (const [value, text] of [['gflow-cli','gflow CLI — tự động, khuyên dùng'],['flow-browser','Flow tự động bằng trình duyệt'],['flow-manifest','Flow: xuất danh sách và nhập kết quả'],['flow-cli','Flow CLI tùy chỉnh (nâng cao)'],['local-card','Thẻ kiểm thử nội bộ — không phải hình ảnh AI']]) { const o = node('option', text); o.value = value; provider.append(o); }
  provider.value = progress.lastProviders?.visual || state.data.config.providers.visual;
  provider.className = 'pipeline-provider';
  const prepare = button(pipelineSteps[0].label, () => run('prompting')); prepare.dataset.pipelineStep = 'prepare'; prepare.classList.add('pipeline-step');
  const media = button(pipelineSteps[1].label, () => run('qa')); media.dataset.pipelineStep = 'media'; media.classList.add('pipeline-step');
  const output = button(pipelineSteps[2].label, () => run()); output.dataset.pipelineStep = 'export'; output.classList.add('pipeline-step');
  controls.append(provider, prepare, media, output);
  updatePipelineControls(controls, progress, running);
  if (running) controls.append(button('Tạm dừng sau bước này', async () => { const r = await request(api('/pause'), 'POST', {}); tell(r.message); }));
  root.append(controls);
  if (!state.data.config.ai?.enabled) root.append(node('p', 'Chế độ cơ bản: chưa bật AI nghiên cứu/đạo diễn. Bật trong Sửa kịch bản sau khi kết nối Vilao.', 'muted'));
  const error = progress.blocked || state.data.lastRun?.error;
  if (error) root.append(node('p', `${error.message} ${error.action || ''}`, 'alert'));
  const timeline = node('div', undefined, 'timeline');
  const reasoningStages = new Set(['research','fact_check','script','storyboard','prompting','qa']);
  Object.values(progress.stages).forEach((s, i) => {
    const row = node('div', undefined, 'stage');
    row.dataset.stageId = s.id;
    const stageActions = node('div', undefined, 'stage-actions');
    const runButton = button(s.status === 'succeeded' ? 'Chạy lại' : 'Chạy bước này', () => runStage(s.id));
    runButton.disabled = running; stageActions.append(runButton);
    if (reasoningStages.has(s.id)) { const localButton = button('Không AI', () => runStage(s.id, true)); localButton.disabled = running; stageActions.append(localButton); }
    if (s.id === 'qa') {
      const manualEnabled = state.data.config.qa?.manualReviewMode === true;
      const manualButton = button(manualEnabled ? 'Tắt duyệt tay' : 'Duyệt thủ công', async () => {
        await request(api('/manual-qa'), 'POST', { enabled: !manualEnabled });
        tell(manualEnabled ? 'Đã tắt duyệt thủ công.' : 'Đã bật duyệt thủ công. Hãy xem và bấm Duyệt ở từng cảnh.');
        await refresh();
      });
      manualButton.disabled = running; if (manualEnabled) manualButton.classList.add('active'); stageActions.append(manualButton);
    }
    row.append(node('span', String(i + 1).padStart(2,'0'), 'stage-index'), node('span', labels[s.id], 'stage-name'), node('span', s.error?.message || '', 'stage-note'), node('span', statuses[s.status] || s.status, `badge stage-live-status ${s.status}`), stageActions);
    timeline.append(row);
  });
  root.append(timeline);
  root.append(node('p', 'Mỗi bước có thể chạy riêng. “Không AI” dùng bộ xử lý cục bộ/quy tắc của HistoryAI. Prompt Guard khóa chặt phong cách, chủ thể, hành động và bối cảnh trước khi gửi Flow; duyệt thủ công vẫn có sẵn khi bạn muốn tự kiểm tra đầu ra.', 'muted'));
  const tabs = node('div', undefined, 'tabs');
  for (const [key, name] of [['script','Kịch bản & giọng'],['scenes','Cảnh & câu lệnh'],['facts','Nguồn & kiểm chứng'],['flow','Hình ảnh/video Flow'],['output','Video & tệp'],['logs','Nhật ký']]) { const b = button(name, () => { state.tab = key; renderDetail(); }); if (state.tab === key) b.classList.add('active'); tabs.append(b); }
  root.append(tabs);
  const panel = node('section', undefined, 'review-panel'); root.append(panel);
  ({ script: renderScript, scenes: renderScenes, facts: renderFacts, flow: renderFlow, output: renderOutput, logs: renderLogs })[state.tab](panel);
  restoreViewState(previousView, root);
}

function renderScript(panel) {
  const edit = button('Sửa kịch bản / giọng đọc', () => openProject(state.data)); edit.disabled = state.data.running; panel.append(edit);
  const references = state.review.references?.images || [];
  if (references.length) {
    panel.append(node('h3', 'Ảnh tham chiếu đang dùng'));
    const strip = node('div', undefined, 'reference-preview');
    for (const reference of references) { const item = node('div', undefined, 'reference-item'); const img = node('img'); img.src = api('/artifact/' + reference.path); img.alt = reference.originalName; item.append(img, node('span', reference.originalName)); strip.append(item); }
    panel.append(strip);
    // Flow drops references past its ingredient ceiling silently, which surfaces later as
    // unexplained identity drift. Say which scenes were trimmed so the operator can delete or
    // merge the least important images instead of debugging a mystery.
    const overflow = state.review.prompts?.referenceOverflow || [];
    if (overflow.length) {
      const limit = state.review.prompts?.maxSceneReferences;
      panel.append(node('p', `${overflow.length} cảnh khớp nhiều ảnh tham chiếu hơn mức Flow nhận (${limit} ảnh). Chỉ ${limit} ảnh đầu danh sách được gắn: ${overflow.map(item => `${item.sceneId} (${item.attached}/${item.matched})`).join(', ')}. Hãy xoá hoặc gộp bớt ảnh ít quan trọng rồi chạy lại.`, 'error'));
    }
    const manager = node('details'); manager.append(node('summary', 'Quản lý thực thể tham chiếu'));
    for (const reference of references) {
      const row = node('div', undefined, 'entity-reference-row');
      const type = node('select'); for (const value of ['STYLE','CHARACTER','ARMY','VEHICLE','LOCATION','ARCHITECTURE','OBJECT']) { const option = node('option', entityLabels[value]); option.value = value; type.append(option); } type.value = reference.entity_type || 'STYLE';
      const entity = node('input'); entity.value = reference.entity_id || ''; entity.placeholder = 'Ví dụ: ngo_quyen';
      const description = node('input'); description.value = reference.description || ''; description.placeholder = 'Đặc điểm nhận diện';
      const fragment = node('input'); fragment.value = reference.prompt_fragment || ''; fragment.placeholder = 'Ràng buộc cho câu lệnh tạo hình';
      row.append(node('strong', reference.originalName), field('Loại', type), field('Mã/tên thực thể', entity), field('Mô tả', description), field('Ràng buộc cho câu lệnh', fragment), button('Lưu tham chiếu', async () => { await request(api(`/reference/${reference.id}`), 'PATCH', { entity_type: type.value, entity_id: entity.value, description: description.value, prompt_fragment: fragment.value }); tell(`Đã lưu ${reference.originalName}.`); await refresh(); }));
      manager.append(row);
    }
    panel.append(manager);
  }
  panel.append(node('p', state.review.script, 'script-preview'));
  const editorial = state.review.scriptPackage?.editorialReview;
  if (editorial) {
    panel.append(node('h3', 'Gợi ý của biên tập viên AI'), node('p', editorial.summary));
    for (const suggestion of editorial.suggestions) { const d = node('details'); d.append(node('summary', suggestion.reason), node('p', `Câu gốc: ${suggestion.original}`), node('p', `Gợi ý: ${suggestion.suggested}`)); panel.append(d); }
    panel.append(node('p', 'Gợi ý chưa thay đổi lời đọc. Bạn có thể áp dụng trong Sửa kịch bản.', 'muted'));
  }
  const audio = state.data.state.artifacts['tts.audio'];
  if (audio) { const player = node('audio'); player.controls = true; player.src = api('/artifact/' + audio.path); panel.append(player); }
  if (state.review.audio) panel.append(node('p', `Giọng: ${state.review.audio.voice || state.review.audio.provider}. Thời lượng thực: ${(state.review.audio.durationMs / 1000).toFixed(1)} giây.`, 'muted'));
}

function renderScenes(panel) {
  const scenes = state.review.storyboard?.scenes || [];
  if (!scenes.length) { panel.append(node('p', 'Bấm “Chuẩn bị và duyệt cảnh” để có danh sách cảnh và câu lệnh tạo hình.')); return; }
  renderBudgetControls(panel);
  if (!scenes.some(scene => scene.id === state.selectedScene)) state.selectedScene = scenes[0].id;
  const semanticBeatCount = scenes.reduce((sum, scene) => sum + Math.max(1, scene.video_span_scene_ids?.length || 0), 0);
  panel.append(node('p', `${semanticBeatCount} nhịp nội dung đã gom thành ${scenes.length} cảnh · ${(state.review.storyboard.audioDurationMs / 60000).toFixed(1)} phút · mốc thời gian theo giọng đọc`, 'muted'));
  const workspace = node('div', undefined, 'scene-workspace');
  const list = node('div', undefined, 'scene-list');
  for (const scene of scenes) {
    const job = state.review.jobs?.jobs?.[scene.id];
    const item = node('button', undefined, `scene-list-item${scene.id === state.selectedScene ? ' active' : ''}`); item.type = 'button';
    item.dataset.sceneId = scene.id;
    const thumbArtifact = state.data.state.artifacts[`visual.raw.${scene.id}`];
    const thumb = node('div', undefined, 'scene-thumb');
    thumb.dataset.artifactPath = artifactVersion(thumbArtifact);
    if (thumbArtifact) {
      if (thumbArtifact.mime === 'video/mp4' || thumbArtifact.path.endsWith('.mp4')) { const video = node('video'); video.src = artifactUrl(thumbArtifact); video.muted = true; video.preload = 'auto'; video.playsInline = true; video.addEventListener('loadedmetadata', () => { if (video.duration > 0.2) video.currentTime = Math.min(0.2, video.duration / 3); }, { once: true }); thumb.append(video); }
      else { const img = node('img'); img.src = artifactUrl(thumbArtifact); img.loading = 'lazy'; thumb.append(img); }
    }
    const copy = node('div', undefined, 'scene-list-copy');
    copy.append(node('strong', sceneDisplayName(scene)), node('span', `${formatTime(scene.startMs)} → ${formatTime(scene.endMs)} · ${((scene.endMs - scene.startMs) / 1000).toFixed(2)} giây`, 'scene-time'), node('span', scene.narration, 'scene-excerpt'));
    const badges = sceneBadges(scene, job);
    copy.append(badges); item.append(thumb, copy);
    item.addEventListener('click', () => { state.selectedScene = scene.id; renderDetail(); }); list.append(item);
  }
  const detail = node('div', undefined, 'scene-detail');
  renderSceneDetail(detail, scenes.find(scene => scene.id === state.selectedScene));
  workspace.append(list, detail); panel.append(workspace);
}

function renderBudgetControls(panel) {
  const report = state.review.budget; const current = state.data.config.budget || {};
  const box = node('details', undefined, 'budget-panel'); box.open = Boolean(report?.warnings?.length);
  const summary = report ? `${profileLabels[report.profile] || report.profile} · ${report.scenes} cảnh · Video ${report.counts.VIDEO} (${report.videoSeconds.toFixed(1)} giây) · Ảnh chuyển động ${report.counts.IMAGE_MOTION} · Bản đồ/đồ họa ${report.counts.MAP + report.counts.GRAPHIC} · Ước tính ${report.estimated_total_cost} đơn vị` : 'Ngân sách Flow';
  box.append(node('summary', summary));
  const controls = node('div', undefined, 'budget-controls');
  const profile = node('select'); for (const value of ['ECONOMY','BALANCED','CINEMATIC','CUSTOM']) { const option = node('option', profileLabels[value]); option.value = value; profile.append(option); } profile.value = current.profile || 'BALANCED';
  const input = (value, placeholder) => { const element = node('input'); element.type = 'number'; element.min = '0'; element.step = '0.01'; element.value = value ?? ''; element.placeholder = placeholder; return element; };
  const ratio = input(current.preferredVideoRatio ?? 0.28, '0.28'); ratio.max = '1';
  profile.addEventListener('change', () => { ratio.value = ({ ECONOMY: 0.15, BALANCED: 0.28, CINEMATIC: 0.50 })[profile.value] ?? ratio.value; });
  const maxScenes = input(current.maxVideoScenes, 'Không giới hạn'); maxScenes.step = '1';
  const maxSeconds = input(current.maxVideoSeconds, 'Không giới hạn');
  const maxCredits = input(current.maxFlowCredits, 'Không giới hạn');
  controls.append(field('Chế độ ngân sách', profile), field('Tỷ lệ video 0–1', ratio), field('Tối đa cảnh video', maxScenes), field('Tối đa giây video', maxSeconds), field('Tối đa đơn vị Flow', maxCredits));
  const apply = button('Áp dụng và lập kế hoạch lại', async () => { const numberOrNull = element => element.value === '' ? null : Number(element.value); await request(api('/budget'), 'POST', { profile: profile.value, preferredVideoRatio: Number(ratio.value), maxVideoScenes: numberOrNull(maxScenes), maxVideoSeconds: numberOrNull(maxSeconds), maxFlowCredits: numberOrNull(maxCredits) }); tell('Đã cập nhật ngân sách; cảnh khóa và cảnh chỉnh tay được giữ nguyên. Hình ảnh/video cũ không bị xóa.'); await refresh(); }, true);
  box.append(controls, node('p', `Đã dùng: ${report?.budget_used ?? 0} · Còn lại: ${report?.budget_remaining ?? 0} · Chi phí còn ước tính: ${report?.estimated_remaining_cost ?? 0}. Đây là đơn vị tùy chỉnh, không phải giá trực tiếp của Google Flow.`, 'muted'));
  if (report?.openingVideoEnabled) box.append(node('p', `Mở đầu bằng video đang bật mặc định: tối thiểu ${report.openingVideoMinSeconds}s, tối đa ${report.openingVideoMaxSeconds}s; Director đã lập ${report.openingVideoCoverageSeconds || 0}s video mở đầu liên tục.`, 'muted'));
  for (const warning of report?.warnings || []) box.append(node('p', warning, 'alert'));
  apply.disabled = state.data.running; box.append(apply); panel.append(box);
}

function formatTime(milliseconds) {
  const minutes = Math.floor(milliseconds / 60000);
  const seconds = (milliseconds % 60000) / 1000;
  return `${String(minutes).padStart(2, '0')}:${seconds.toFixed(2).padStart(5, '0')}`;
}

function field(label, control, readOnly = false) {
  const wrapper = node('label', undefined, readOnly ? 'readonly-field' : ''); wrapper.append(node('span', label), control); return wrapper;
}

function sceneArtifact(pathValue) {
  if (!pathValue) return null;
  return Object.values(state.data.state.artifacts).find(artifact => artifact.path === pathValue) || null;
}

function mediaPlayer(artifact, autoplay = false) {
  if (!artifact) return node('p', 'Chưa có hình ảnh hoặc video cho cảnh này.', 'muted');
  if (artifact.mime === 'video/mp4' || artifact.path.endsWith('.mp4')) {
    const video = node('video'); video.controls = true; video.muted = true; video.preload = 'metadata'; video.src = artifactUrl(artifact); if (autoplay) video.autoplay = true; return video;
  }
  const image = node('img'); image.src = artifactUrl(artifact); image.alt = 'Xem trước cảnh'; return image;
}

function sceneBadges(scene, job) {
  const generationStatus = job?.error?.code === 'FLOW_RESULT_PENDING_DOWNLOAD' ? 'recovery_pending' : job?.flowGenerationStatus || scene.generation_status || 'planned';
  const sceneStatus = scene.scene_status || 'PLANNED';
  const badges = node('span', undefined, 'scene-badges');
  badges.append(
    node('span', mediaLabels[scene.media_type] || scene.media_type, 'badge media'),
    node('span', flowStatusLabels[String(generationStatus).toLowerCase()] || generationStatus, `badge ${String(generationStatus).toLowerCase()}`),
    node('span', qaLabels[scene.qa_status || 'PENDING'] || scene.qa_status, `badge ${scene.qa_status === 'PASSED' ? 'succeeded' : scene.qa_status === 'WARN' ? 'warn' : scene.qa_status === 'FAILED' ? 'failed' : ''}`),
    node('span', flowStatusLabels[String(sceneStatus).toLowerCase()] || sceneStatus, `badge ${String(sceneStatus).toLowerCase()}`),
  );
  if (scene.manual_override) badges.append(node('span', 'Đã chỉnh tay', 'badge override'));
  if (scene.flow_generation_disabled && !['PERSONAL_VIDEO', 'PERSONAL_IMAGE'].includes(scene.generation_mode)) badges.append(node('span', 'Flow bỏ qua', 'badge override'));
  return badges;
}

function replaceMediaWithoutPageFlash(container, artifact, thumbnail = false) {
  if (!container || !artifact || container.dataset.artifactPath === artifactVersion(artifact)) return;
  container.dataset.artifactPath = artifactVersion(artifact);
  if (!thumbnail) {
    container.replaceChildren(mediaPlayer(artifact));
    return;
  }
  if (artifact.mime === 'video/mp4' || artifact.path.endsWith('.mp4')) {
    const video = node('video'); video.src = artifactUrl(artifact); video.muted = true; video.preload = 'metadata'; video.playsInline = true;
    video.addEventListener('loadedmetadata', () => { if (video.duration > 0.2) video.currentTime = Math.min(0.2, video.duration / 3); }, { once: true });
    container.replaceChildren(video);
  } else {
    const image = node('img'); image.src = artifactUrl(artifact); image.loading = 'lazy'; container.replaceChildren(image);
  }
}

function updateLiveView() {
  const root = $('#detail-panel');
  if (!root || root.dataset.projectId !== state.selected) return;
  const progress = state.data.state;
  const projectStatus = $('.project-live-status', root);
  if (projectStatus) projectStatus.textContent = `${statuses[progress.status] || progress.status} · Lần chạy ${progress.runCount}`;
  updatePipelineControls(root, progress, Boolean(state.data.running));
  for (const stage of Object.values(progress.stages || {})) {
    const row = root.querySelector(`.stage[data-stage-id="${stage.id}"]`);
    if (!row) continue;
    const badge = $('.stage-live-status', row);
    if (badge) { badge.textContent = statuses[stage.status] || stage.status; badge.className = `badge stage-live-status ${stage.status}`; }
    const note = $('.stage-note', row); if (note) note.textContent = stage.error?.message || '';
  }
  if (state.tab !== 'scenes') return;
  const scenes = state.review.storyboard?.scenes || [];
  for (const scene of scenes) {
    const item = root.querySelector(`.scene-list-item[data-scene-id="${scene.id}"]`);
    if (!item) continue;
    const currentBadges = $('.scene-badges', item);
    if (currentBadges) currentBadges.replaceWith(sceneBadges(scene, state.review.jobs?.jobs?.[scene.id]));
    replaceMediaWithoutPageFlash($('.scene-thumb', item), state.data.state.artifacts[`visual.raw.${scene.id}`], true);
  }
  const selected = scenes.find(scene => scene.id === state.selectedScene);
  if (selected) {
    const artifact = sceneArtifact(selected.asset_timeline) || state.data.state.artifacts[`render.video-fit.${selected.id}`] || state.data.state.artifacts[`render.motion.${selected.id}`] || state.data.state.artifacts[`visual.approved.${selected.id}`] || state.data.state.artifacts[`visual.raw.${selected.id}`];
    replaceMediaWithoutPageFlash($('.scene-preview', root), artifact);
  }
}

function sceneDisplayName(scene) {
  const ids = scene.video_span_scene_ids?.length ? scene.video_span_scene_ids : [scene.id];
  const first = ids[0].replace('scene-', '');
  const last = ids.at(-1).replace('scene-', '');
  return ids.length > 1 ? `Cảnh ${first}–${last}` : `Cảnh ${first}`;
}

function renderSceneDetail(root, scene) {
  const promptRecord = state.review.prompts?.prompts.find(item => item.sceneId === scene.id);
  const job = state.review.jobs?.jobs?.[scene.id];
  root.append(node('h3', `${sceneDisplayName(scene)}${scene.manual_override ? ' · Đã chỉnh tay' : ''}`));
  if (promptRecord?.referenceImageIds?.length) {
    const attached = promptRecord.referenceImageIds.length;
    const trimmed = (state.review.prompts?.referenceOverflow || []).some(item => item.sceneId === scene.id);
    root.append(node('p', `Ảnh tham chiếu gắn cho cảnh này: ${attached}${trimmed ? ' · đã bị cắt bớt theo mức Flow nhận' : ''}`, trimmed ? 'error' : 'muted'));
  }
  const previewArtifact = sceneArtifact(scene.asset_timeline) || state.data.state.artifacts[`render.video-fit.${scene.id}`] || state.data.state.artifacts[`render.motion.${scene.id}`] || state.data.state.artifacts[`visual.approved.${scene.id}`] || state.data.state.artifacts[`visual.raw.${scene.id}`];
  const preview = node('div', undefined, 'scene-preview'); preview.dataset.artifactPath = artifactVersion(previewArtifact); preview.append(mediaPlayer(previewArtifact)); root.append(preview);
  if (scene.media_type === 'VIDEO') {
    const original = state.data.state.artifacts[`visual.approved.${scene.id}`] || state.data.state.artifacts[`visual.raw.${scene.id}`];
    const fitted = state.data.state.artifacts[`render.video-fit.${scene.id}`];
    const nativeDuration = scene.flow_video_duration_seconds ? `${scene.flow_video_duration_seconds}s` : 'tự chọn';
    const span = (scene.video_span_scene_ids || [scene.id]).join(' → ');
    root.append(node('p', `Flow sẽ tạo: ${nativeDuration} · Cửa sổ lời đọc: ${((scene.endMs - scene.startMs) / 1000).toFixed(2)}s · Nhịp đã gom: ${span}`, 'muted'));
    if (scene.video_window_invalid) root.append(node('p', 'Cửa sổ lời đọc chưa khớp với video Flow 4/6/8/10 giây. HistoryAI sẽ không tạo hoặc cắt mất nội dung video này; hãy cho AI lập lại cảnh hoặc đổi sang ảnh chuyển động.', 'error'));
    root.append(node('p', `Bản gốc Flow: ${scene.source_duration_ms ? (scene.source_duration_ms / 1000).toFixed(2) + 's' : 'xem metadata trong trình phát'} · Timeline: ${fitted ? ((scene.endMs - scene.startMs) / 1000).toFixed(2) + 's, dùng toàn bộ khung hình khi mức co/giãn an toàn' : 'chưa dựng'}`, 'muted'));
    if (original) { const details = node('details'); details.append(node('summary', 'Xem video Flow gốc'), mediaPlayer(original)); root.append(details); }
  }
  const form = node('div', undefined, 'scene-form');
  const narration = node('textarea'); narration.value = scene.narration; narration.rows = 4; narration.readOnly = true;
  const start = node('input'); start.value = formatTime(scene.startMs); start.readOnly = true;
  const end = node('input'); end.value = formatTime(scene.endMs); end.readOnly = true;
  const duration = node('input'); duration.value = `${((scene.endMs - scene.startMs) / 1000).toFixed(3)} giây`; duration.readOnly = true;
  const media = node('select'); for (const value of ['IMAGE','IMAGE_MOTION','VIDEO','MAP','GRAPHIC']) { const option = node('option', mediaLabels[value]); option.value = value; media.append(option); } media.value = scene.media_type;
  const prompt = node('textarea'); prompt.value = promptRecord?.text || scene.prompt || ''; prompt.rows = 10;
  const motion = node('select'); for (const value of ['slow_zoom_in','slow_zoom_out','pan_left','pan_right','pan_up','pan_down','pan_and_zoom','hold']) { const option = node('option', motionLabels[value]); option.value = value; motion.append(option); } motion.value = scene.motion || scene.suggested_motion || 'hold';
  const zoom = node('input'); zoom.type = 'range'; zoom.min = '2'; zoom.max = '6'; zoom.step = '0.5'; zoom.value = String(scene.zoom_strength || 4); const zoomValue = node('span', `${zoom.value}%`, 'zoom-value'); zoom.addEventListener('input', () => { zoomValue.textContent = `${zoom.value}%`; });
  const focus = node('input'); focus.value = scene.focus_target || '';
  const subject = node('input'); subject.value = scene.visual_subject || '';
  const shot = node('input'); shot.value = scene.shot_type || '';
  const camera = node('input'); camera.value = scene.camera_direction || '';
  const references = node('div', undefined, 'reference-options');
  const locked = node('input'); locked.type = 'checkbox'; locked.checked = Boolean(scene.locked);
  const skipFlow = node('input'); skipFlow.type = 'checkbox'; skipFlow.checked = Boolean(scene.flow_generation_disabled);
  const effectiveSelected = scene.manual_reference_override ? scene.reference_selection : (state.review.references?.images || []).map(image => image.id);
  for (const reference of state.review.references?.images || []) { const check = node('input'); check.type = 'checkbox'; check.value = reference.id; check.checked = effectiveSelected.includes(reference.id); const label = node('label', undefined, 'check'); label.append(check, node('span', reference.originalName)); references.append(label); }
  const initialReferences = JSON.stringify(effectiveSelected);
  const motionRow = node('div', undefined, 'motion-row'); motionRow.append(field('Chuyển động', motion), field('Mức phóng/thu', node('span', undefined, 'zoom-control'))); motionRow.lastElementChild.lastElementChild.append(zoom, zoomValue);
  const syncSafety = () => {
    const allowed = media.value === 'VIDEO' || media.value === 'IMAGE' ? ['hold'] : media.value === 'GRAPHIC' ? ['hold','slow_zoom_in','slow_zoom_out'] : ['slow_zoom_in','slow_zoom_out','pan_left','pan_right','pan_up','pan_down','pan_and_zoom','hold'];
    for (const option of motion.options) option.disabled = !allowed.includes(option.value);
    if (!allowed.includes(motion.value)) motion.value = media.value === 'IMAGE_MOTION' || media.value === 'MAP' ? 'slow_zoom_in' : 'hold';
    motion.disabled = media.value === 'VIDEO' || media.value === 'IMAGE'; zoom.disabled = motion.value === 'hold' || media.value === 'VIDEO' || media.value === 'IMAGE'; focus.disabled = media.value === 'VIDEO' || media.value === 'IMAGE';
  };
  media.addEventListener('change', syncSafety); motion.addEventListener('change', syncSafety); syncSafety();
  const lockLabel = node('label', undefined, 'check scene-lock'); lockLabel.append(locked, node('span', 'Khóa cảnh — không cho AI, ngân sách hoặc bộ tạo đa dạng tự đổi'));
  const skipFlowLabel = node('label', undefined, 'check scene-lock'); skipFlowLabel.append(skipFlow, node('span', 'Không tạo cảnh này trên Flow — chờ tôi thêm ảnh hoặc video cá nhân'));
  form.append(field('Lời thuyết minh · chỉ đọc', narration, true), field('Bắt đầu · chỉ đọc', start, true), field('Kết thúc · chỉ đọc', end, true), field('Thời lượng · chỉ đọc', duration, true), field(`Loại hình ảnh · AI chọn: ${mediaLabels[scene.original_media_type || scene.media_type]}`, media), field('Câu lệnh tạo hình', prompt), motionRow, field('Điểm cần tập trung', focus), field('Chủ thể hình ảnh', subject), field('Cỡ cảnh/góc cảnh', shot), field('Hướng chuyển động máy quay', camera), lockLabel, skipFlowLabel);
  if (references.childElementCount) form.append(field('Ảnh tham chiếu cho cảnh', references));
  for (const control of form.querySelectorAll('input,select,textarea')) if (!control.readOnly) control.disabled ||= state.data.running;
  root.append(form);
  const actions = node('div', undefined, 'scene-actions primary-actions');
  const save = button('Lưu thay đổi', async () => {
    const selectedReferences = [...references.querySelectorAll('input:checked')].map(input => input.value);
    const payload = { media_type: media.value, prompt: prompt.value, motion: motion.value, zoom_strength: Number(zoom.value), focus_target: focus.value, visual_subject: subject.value, shot_type: shot.value, camera_direction: camera.value, locked: locked.checked, flow_generation_disabled: skipFlow.checked };
    if (JSON.stringify(selectedReferences) !== initialReferences) payload.reference_selection = selectedReferences;
    await request(api(`/scene/${scene.id}`), 'PATCH', payload); tell(`Đã lưu ${scene.id}; mốc lời đọc không thay đổi.`); await refresh();
  }, true);
  const sceneAction = (label, action, payload) => button(label, async () => { await request(api(`/scene/${scene.id}/${action}`), 'POST', payload); tell(`${label}: ${scene.id}`); await refresh(); });
  const generateButton = sceneAction('Tạo cảnh', 'generate');
  const recoveryPending = job?.error?.code === 'FLOW_RESULT_PENDING_DOWNLOAD';
  if (recoveryPending) {
    generateButton.textContent = 'Lấy video đã tạo từ Flow';
    root.insertBefore(node('p', 'Flow đã tạo xong. Bấm “Lấy video đã tạo từ Flow” để tải đúng kết quả cũ; thao tác này không gửi lệnh tạo mới.', 'notice'), form);
  }
  const regenerateButton = sceneAction('Tạo lại hình ảnh/video', 'regenerate');
  generateButton.disabled = scene.flow_generation_disabled;
  regenerateButton.disabled = scene.flow_generation_disabled;
  const usesPersonalFile = ['PERSONAL_VIDEO', 'PERSONAL_IMAGE'].includes(scene.generation_mode);
  const flowToggle = button(
    usesPersonalFile ? 'Đang dùng tệp cá nhân · Flow bỏ qua' : scene.flow_generation_disabled ? 'Cho phép Flow tạo cảnh này' : 'Không tạo cảnh này trên Flow',
    async () => {
      await request(api(`/scene/${scene.id}`), 'PATCH', { flow_generation_disabled: !scene.flow_generation_disabled });
      tell(scene.flow_generation_disabled ? `Đã cho phép Flow tạo ${sceneDisplayName(scene)}.` : `${sceneDisplayName(scene)} sẽ chờ bạn thêm ảnh hoặc video cá nhân; Flow sẽ bỏ qua.`);
      await refresh();
    },
  );
  flowToggle.classList.add('flow-skip-toggle');
  flowToggle.disabled = usesPersonalFile;
  actions.append(save, flowToggle, generateButton, regenerateButton, sceneAction('Viết lại câu lệnh', 'rewrite'));
  const personalImageInput = node('input'); personalImageInput.type = 'file'; personalImageInput.accept = 'image/png,image/jpeg,image/webp,.jpg,.jpeg'; personalImageInput.className = 'hidden';
  const personalImageButton = button('Dùng ảnh cá nhân', async () => personalImageInput.click());
  personalImageInput.addEventListener('change', () => safely(async () => {
    const file = personalImageInput.files?.[0]; if (!file) return;
    tell(`Đang thêm ảnh cá nhân “${file.name}” vào ${sceneDisplayName(scene)}…`);
    await request(api(`/scene/${scene.id}/personal-image`), 'POST', { name: file.name, data: await base64(file) });
    tell(`Đã thêm ảnh cá nhân vào ${sceneDisplayName(scene)}. Flow sẽ bỏ qua cảnh này; chuyển động nhẹ sẽ được áp dụng khi xuất nếu cảnh dùng Ảnh chuyển động.`);
    await refresh();
  }, personalImageButton));
  const personalVideoInput = node('input'); personalVideoInput.type = 'file'; personalVideoInput.accept = 'video/mp4,video/webm,video/quicktime,.mov,.mkv'; personalVideoInput.className = 'hidden';
  const personalVideoButton = button('Dùng video cá nhân', async () => personalVideoInput.click());
  personalVideoInput.addEventListener('change', () => safely(async () => {
    const file = personalVideoInput.files?.[0]; if (!file) return;
    tell(`Đang thêm video cá nhân “${file.name}” vào ${sceneDisplayName(scene)}…`);
    await request(api(`/scene/${scene.id}/personal-video`), 'POST', { name: file.name, data: await base64(file) });
    tell(`Đã thêm video cá nhân vào ${sceneDisplayName(scene)}. Flow sẽ bỏ qua cảnh này; HistoryAI sẽ tự căn video theo lời đọc khi xuất.`);
    await refresh();
  }, personalVideoButton));
  actions.append(personalImageButton, personalImageInput, personalVideoButton, personalVideoInput);
  const previewButton = button('Xem thử', async () => { const player = preview.querySelector('video'); if (player) await player.play(); else preview.scrollIntoView({ behavior: 'smooth', block: 'center' }); }); actions.append(previewButton);
  actions.append(sceneAction('Duyệt', 'approve'), sceneAction('Từ chối', 'reject'), sceneAction('Khôi phục quyết định AI', 'reset-ai'));
  const compatibleHistory = (scene.generation_history || []).filter(entry => entry.asset_type === (scene.media_type === 'VIDEO' ? 'VIDEO' : 'IMAGE'));
  if (compatibleHistory.length) { const history = node('select'); for (const entry of compatibleHistory) { const option = node('option', `${entry.id} · ${new Date(entry.created_at).toLocaleString('vi-VN')}`); option.value = entry.id; history.append(option); } actions.append(history, button('Khôi phục phiên bản trước', async () => { await request(api(`/scene/${scene.id}/restore`), 'POST', { historyId: history.value }); tell(`Đã khôi phục ${history.value} mà không gọi Flow.`); await refresh(); })); }
  for (const control of actions.querySelectorAll('button,select,input')) control.disabled ||= state.data.running;
  root.insertBefore(actions, preview);
}

function renderFacts(panel) {
  const research = state.review.research;
  if (!research) { panel.append(node('p', 'Chưa có kết quả nghiên cứu.')); return; }
  const facts = state.review.facts;
  const rerun = button('Tìm và kiểm chứng lại nguồn', async () => { await request(api('/run'), 'POST', { from: 'research', until: 'fact_check' }); tell('Đã bắt đầu tìm và kiểm chứng lại nguồn theo từng mệnh đề.'); await refresh(); }, true); rerun.disabled = state.data.running; panel.append(rerun);
  if (research.directorPlan) { panel.append(node('h3', 'Kế hoạch nghiên cứu'), node('p', research.directorPlan.summary), node('p', research.directorPlan.risks.join(' · '), 'notice')); }
  if (facts?.counts) panel.append(node('p', `Tổng ${facts.counts.total} mệnh đề · Đã kiểm chứng ${facts.counts.verified || 0} · Có nguồn hỗ trợ ${facts.counts.supported || 0} · Chưa đủ nguồn ${facts.counts.unverified || 0} · Mâu thuẫn ${facts.counts.disputed || 0} · Bị bác bỏ ${facts.counts.incorrect || 0}`, facts.productionReady ? 'muted' : 'notice'));
  panel.append(node('p', state.review.facts?.warning || research.note, 'muted'));
  const tierText = { A: 'A · nguồn tư liệu gốc', B: 'B · học thuật/chính thống', C: 'C · bách khoa', D: 'D · chưa xếp hạng' };
  panel.append(node('h3', `Nguồn đã thu thập (${research.sources.length})`));
  for (const source of research.sources) {
    const details = node('details'); const summary = node('summary'); const a = node('a', source.title); if (/^https?:\/\//.test(source.url || '')) { a.href = source.url; a.target = '_blank'; a.rel = 'noopener'; a.addEventListener('click', event => event.stopPropagation()); } summary.append(a, node('small', ` · ${tierText[String(source.trustTier || 'D').toUpperCase()] || tierText.D} · ${source.publisher || source.sourceType}`)); details.append(summary); if (source.excerpt) details.append(node('p', source.excerpt, 'source-excerpt')); panel.append(details);
  }
  panel.append(node('h3', 'Kết quả theo từng mệnh đề'));
  const sourceById = new Map(research.sources.map(source => [source.id, source]));
  for (const claim of facts?.claims || []) {
    const status = String(claim.status || 'UNVERIFIED').toUpperCase();
    const item = node('details'); item.append(node('summary', `[${claimLabels[status] || status}] ${claim.statement}`), node('p', claim.rationale));
    for (const evidence of claim.evidence || []) { const source = sourceById.get(evidence.sourceId); const stance = evidence.stance === 'CONTRADICTS' ? 'Phản bác' : 'Hỗ trợ'; item.append(node('blockquote', `${stance} · ${source?.title || evidence.sourceId}: “${evidence.quote}”`)); }
    panel.append(item);
  }
}

function renderFlow(panel) {
  panel.append(node('p', 'Chọn “Flow tự động bằng trình duyệt” để bộ điều phối gửi lần lượt từng câu lệnh cho bộ điều khiển. Mã hình ảnh/video của Flow được lưu theo từng cảnh để có thể tiếp tục sau khi gián đoạn. Nếu Flow thay đổi giao diện hoặc yêu cầu xác minh, dùng chế độ xuất danh sách bên dưới.'));
  panel.append(button('Chạy Flow và kiểm tra hình ảnh/video', () => run('qa'), true));
  const batch = state.review.batch;
  if (!batch) { panel.append(node('p', 'Chưa có lô Flow. Hãy chuẩn bị cảnh, chọn chế độ xuất lô và chạy tiếp.')); return; }
  panel.append(button('Tải flow-batch.json', () => download('flow-batch.json', batch)), button('Tải toàn bộ câu lệnh', () => download('flow-prompts.txt', batch.jobs.map(j => `${j.expectedFilename}\n${j.prompt}`).join('\n\n'))));
  const manifest = node('input'); manifest.type = 'file'; manifest.accept = '.json'; manifest.setAttribute('aria-label','Tệp kê khai của danh sách hình ảnh/video');
  const files = node('input'); files.type = 'file'; files.multiple = true; files.accept = '.png,.jpg,.jpeg,.webp,.mp4'; files.setAttribute('aria-label','Media Flow đã tải');
  panel.append(node('label','Chọn đúng flow-batch.json đi cùng danh sách'), manifest, node('label','Chọn ảnh/video Flow (scene-001.png hoặc scene-001.mp4…)'), files);
  const upload = button('Nhập hình ảnh/video vào dự án', async () => {
    if (!manifest.files[0] || !files.files.length) throw new Error('Chọn manifest và ít nhất một ảnh/video.');
    const manifestData = JSON.parse(await manifest.files[0].text());
    let result;
    const projectId = state.selected;
    for (const file of files.files) { if (file.size > 120_000_000) throw new Error('Mỗi tệp hình ảnh/video tối đa 120 MB.'); tell(`Đang nhập ${file.name}…`); result = await request(api('/flow-import', projectId), 'POST', { manifest: manifestData, name: file.name, data: await base64(file) }); }
    tell(result.missing.length ? `Đã nhập ${result.imported} tệp. Còn thiếu: ${result.missing.join(', ')}` : 'Đã nhập đủ ảnh/video. Bấm tiếp tục để kiểm tra và dựng phim.'); await refresh();
  }); upload.disabled = state.data.running; panel.append(upload);
}

function renderOutput(panel) {
  const artifacts = state.data.state.artifacts;
  const finalArtifact = artifacts['render.final'] || artifacts['render.video'];
  if (finalArtifact) {
    if (state.data.state.status !== 'completed') panel.append(node('p', 'Đây là bản xuất thành công trước đó; các thay đổi mới chưa được xuất.', 'notice'));
    const video = node('video'); video.controls = true; video.preload = 'metadata'; video.src = api('/artifact/' + finalArtifact.path); panel.append(video);
  }
  const report = state.review.finalReport;
  if (report) {
    const card = node('div', undefined, `final-report ${String(report.overall).toLowerCase()}`);
    card.append(node('h3', `Kiểm tra cuối · ${report.overall === 'PASS' ? 'Đạt' : report.overall === 'FAILED' ? 'Không đạt' : 'Cần xem lại'}`), node('p', `${report.durationSeconds.toFixed(2)} giây · ${report.scenes} cảnh · ${report.output.width}×${report.output.height} · ${report.output.fps} khung hình/giây · ${report.output.videoCodec}/${report.output.audioCodec}`), node('p', `Hình ảnh/video: ${report.assetQa?.passed ?? 0} đạt · ${report.assetQa?.warned ?? 0} cần xem lại · ${report.assetQa?.failed ?? 0} không đạt · Khung đen: ${report.blackFrames} · Đứng hình: ${report.freezeWarnings}`, 'muted'));
    panel.append(card);
  }
  const settings = node('details', undefined, 'production-settings'); settings.append(node('summary', 'Âm thanh, nhạc nền và phụ đề'));
  const form = node('div', undefined, 'production-grid'); const audio = state.data.config.audio || {}; const subtitles = state.data.config.subtitles || {};
  const musicEnabled = node('input'); musicEnabled.type = 'checkbox'; musicEnabled.checked = Boolean(audio.musicEnabled);
  const music = node('input'); music.type = 'file'; music.accept = '.wav,.mp3,.m4a,.aac,.ogg,.flac,audio/*';
  const ducking = node('input'); ducking.type = 'checkbox'; ducking.checked = audio.duckingEnabled !== false;
  const subtitlesEnabled = node('input'); subtitlesEnabled.type = 'checkbox'; subtitlesEnabled.checked = subtitles.enabled !== false;
  const strict = node('input'); strict.type = 'checkbox'; strict.checked = Boolean(state.data.config.qa?.strictWarnings);
  const numeric = (value, min, max, step = 1) => { const input = node('input'); input.type = 'number'; input.value = value; input.min = min; input.max = max; input.step = step; return input; };
  const target = numeric(audio.targetLufs ?? -16, -24, -10, .5); const peak = numeric(audio.peakLimitDb ?? -1.5, -6, -.1, .1); const gain = numeric(audio.musicGainDb ?? -15, -40, 0, .5); const strength = numeric(audio.duckingStrength ?? 8, 1, 20, 1); const fadeIn = numeric(audio.fadeInSeconds ?? 2, 0, 30, .5); const fadeOut = numeric(audio.fadeOutSeconds ?? 3, 0, 30, .5); const chars = numeric(subtitles.maxCharactersPerLine ?? 42, 20, 60, 1);
  const checkField = (text, control) => { const label = node('label', undefined, 'check'); label.append(control, node('span', text)); return label; };
  form.append(checkField('Bật nhạc nền', musicEnabled), field('Chọn/thay tệp nhạc', music), field('Độ lớn lời đọc mục tiêu (LUFS)', target), field('Giới hạn đỉnh âm thanh (dB)', peak), field('Nhạc thấp hơn lời đọc (dB)', gain), checkField('Tự động hạ nhạc khi có lời đọc', ducking), field('Mức hạ nhạc', strength), field('Âm thanh vào dần (giây)', fadeIn), field('Âm thanh tắt dần (giây)', fadeOut), checkField('Bật phụ đề', subtitlesEnabled), field('Ký tự tối đa mỗi dòng', chars), checkField('Kiểm tra nghiêm ngặt — cảnh báo sẽ chặn xuất', strict));
  const save = button('Lưu thiết lập hoàn thiện', async () => { const file = music.files[0]; if (file?.size > 100_000_000) throw new Error('Nhạc nền tối đa 100 MB.'); await request(api('/production'), 'POST', { targetLufs: Number(target.value), peakLimitDb: Number(peak.value), musicEnabled: musicEnabled.checked, musicGainDb: Number(gain.value), duckingEnabled: ducking.checked, duckingStrength: Number(strength.value), fadeInSeconds: Number(fadeIn.value), fadeOutSeconds: Number(fadeOut.value), subtitlesEnabled: subtitlesEnabled.checked, maxCharactersPerLine: Number(chars.value), maxLines: 2, minimumCueMs: subtitles.minimumCueMs ?? 700, safeMarginPercent: subtitles.safeMarginPercent ?? 5, strictWarnings: strict.checked, ...(file ? { music: { name: file.name, data: await base64(file) } } : {}) }); tell('Đã lưu. Chỉ phụ đề, âm thanh và bước ghép cuối cần dựng lại; hình ảnh/video Flow được giữ nguyên.'); await refresh(); }, true);
  save.disabled = state.data.running; settings.append(form, save); panel.append(settings);
  if (finalArtifact) panel.append(button('Tạo bản xem thử nhanh 720p', async () => { await request(api('/preview'), 'POST', {}); tell('Đã tạo bản xem thử 720p; danh sách cảnh không thay đổi.'); await refresh(); }));
  if (artifacts['render.preview']) { const preview = node('video'); preview.controls = true; preview.src = api('/artifact/' + artifacts['render.preview'].path); panel.append(node('h3', 'Bản xem thử 720p'), preview); }
  for (const artifact of Object.values(artifacts).filter(a => ['render.final','render.preview','tts.audio','audio.mastered','subtitles.srt','subtitles.vtt','validation.final-report','validation.report','qa.visual_report','qa.video','qa.timeline','audio.mastering-report'].includes(a.id))) panel.append(artifactLink(artifact, artifact.path.split('/').at(-1)));
  if (!finalArtifact) panel.append(node('p', 'Video sẽ xuất hiện sau khi tất cả bước hoàn tất.'));
}
function renderLogs(panel) { for (const event of [...state.review.events].reverse()) panel.append(node('p', `${event.at} · ${event.type} ${event.stageId ? '· ' + (labels[event.stageId] || event.stageId) : ''}${event.error ? ' · ' + event.error.message : ''}`, 'log-line')); }

async function loadServices() {
  state.services = await request('/api/services');
  populateVoices($('#new-form').elements.namedItem('ttsProvider').value);
}
function syncAudioUpload(provider) { $('#audio-upload-row').classList.toggle('hidden', provider !== 'imported-audio'); }
function clearReferenceUrls() { for (const url of state.referenceUrls) URL.revokeObjectURL(url); state.referenceUrls = []; }
function renderReferencePreview() {
  clearReferenceUrls();
  const root = $('#reference-preview'); root.replaceChildren();
  const existing = state.editing && state.review?.references?.images || [];
  for (const reference of existing) {
    const item = node('div', undefined, 'reference-item'); const img = node('img'); img.src = api('/artifact/' + reference.path, state.editing); img.alt = reference.originalName;
    const remove = node('button', '×'); remove.type = 'button'; remove.title = 'Xóa ảnh tham chiếu'; remove.addEventListener('click', () => safely(async () => { const manifest = await request(api(`/reference/${reference.id}`, state.editing), 'DELETE'); state.review.references = manifest; renderReferencePreview(); tell('Đã xóa ảnh tham chiếu. Các cảnh sẽ được cập nhật ở lần chạy tiếp theo.'); }, remove));
    item.append(img, node('span', reference.originalName), remove); root.append(item);
  }
  for (const file of state.referenceFiles) {
    const item = node('div', undefined, 'reference-item'); const img = node('img'); const url = URL.createObjectURL(file); state.referenceUrls.push(url); img.src = url; img.alt = file.name;
    item.append(img, node('span', `${file.name} · sẽ thêm`)); root.append(item);
  }
}
function renderSourceEditor() {
  const root = $('#source-list'); root.replaceChildren();
  state.sourceDrafts.forEach((source, index) => {
    const row = node('div', undefined, 'source-row');
    const title = node('input'); title.placeholder = 'Tên sách, bài nghiên cứu hoặc cơ quan'; title.value = source.title || '';
    const url = node('input'); url.type = 'url'; url.placeholder = 'https://…'; url.value = source.url || '';
    const trust = node('span', 'Nguồn do người dùng cung cấp · hệ thống xếp tầng D', 'muted source-tier');
    const excerpt = node('textarea'); excerpt.placeholder = 'Dán đoạn trích nguyên văn có liên quan đến kịch bản'; excerpt.value = source.excerpt || '';
    const remove = button('Xóa nguồn', () => { state.sourceDrafts.splice(index, 1); renderSourceEditor(); });
    for (const [control, key] of [[title,'title'],[url,'url'],[excerpt,'excerpt']]) control.addEventListener('input', () => { state.sourceDrafts[index][key] = control.value; });
    row.append(title, url, trust, excerpt, remove); root.append(row);
  });
}
function populateVoices(provider, preferred = '') {
  const voices = $('#voice-list'); voices.replaceChildren(); const auto = node('option', provider === 'vieneu-turbo' ? 'Minh Quân — mặc định' : 'Tự chọn theo ngôn ngữ'); auto.value = ''; voices.append(auto);
  for (const v of (state.services?.voices || []).filter(v => v.enabled && v.provider === provider)) { const o = node('option', v.description ? `${v.name} — ${v.description}` : `${v.name} (${v.culture})`); o.value = v.name; voices.append(o); }
  voices.disabled = provider === 'imported-audio';
  voices.value = [...voices.options].some(option => option.value === preferred) ? preferred : '';
  syncVoicePreview(provider);
}
function clearVoicePreview() {
  const audio = $('#voice-preview-audio');
  audio.pause(); audio.removeAttribute('src'); audio.load(); audio.classList.add('hidden');
  if (state.voicePreviewUrl) URL.revokeObjectURL(state.voicePreviewUrl);
  state.voicePreviewUrl = null;
  $('#voice-preview-status').textContent = '';
}
function syncVoicePreview(provider) {
  const unavailable = provider === 'imported-audio';
  $('#voice-preview-row').classList.toggle('hidden', unavailable);
  $('#preview-voice').disabled = unavailable;
  clearVoicePreview();
}
async function openProject(data = null) {
  await loadServices();
  state.editing = data?.project.id || null;
  const form = $('#new-form'); form.reset(); $('.form-error', form).textContent = '';
  state.referenceFiles = [];
  state.sourceDrafts = (data?.project.metadata?.sources || []).map(source => ({ ...source }));
  renderReferencePreview(); renderSourceEditor();
  populateVoices(form.elements.namedItem('ttsProvider').value);
  $('#form-heading').textContent = data ? 'Sửa kịch bản & cấu hình video' : 'Nhập kịch bản';
  if (data) {
    const values = { title: data.project.title, script: state.review.script, language: data.config.language, ttsProvider: data.config.providers.tts, voice: data.config.tts.voice, visualStyle: data.project.metadata?.visualStyle || 'cinematic-documentary', resolution: String(data.config.render?.height || 1080) };
    for (const [key, value] of Object.entries(values)) form.elements.namedItem(key).value = value || '';
    populateVoices(data.config.providers.tts, data.config.tts.voice);
  }
  syncAudioUpload(form.elements.namedItem('ttsProvider').value); renderReferencePreview();
  wordCount(); $('#new-dialog').showModal();
}
function wordCount() { const words = $('#new-form').elements.namedItem('script').value.trim().split(/\s+/).filter(Boolean).length; $('#word-count').textContent = `${words} từ · Ước tính ${(words / 142).toFixed(1)} phút (thời lượng thật theo giọng đọc)`; }
$('#new-form').elements.namedItem('script').addEventListener('input', wordCount);
$('#new-form').elements.namedItem('ttsProvider').addEventListener('change', event => { populateVoices(event.currentTarget.value); syncAudioUpload(event.currentTarget.value); });
$('#voice-list').addEventListener('change', clearVoicePreview);
$('#preview-voice').addEventListener('click', async event => {
  const b = event.currentTarget; b.disabled = true;
  const form = $('#new-form'); const status = $('#voice-preview-status');
  clearVoicePreview(); status.textContent = 'Đang tạo đoạn nghe thử… Lần đầu có thể mất một lúc.';
  try {
    const result = await request('/api/tts-preview', 'POST', {
      provider: form.elements.namedItem('ttsProvider').value,
      voice: form.elements.namedItem('voice').value,
      language: form.elements.namedItem('language').value,
      rate: state.editing && state.data?.config.tts?.rate || 0,
    });
    const binary = atob(result.data); const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    state.voicePreviewUrl = URL.createObjectURL(new Blob([bytes], { type: result.mime || 'audio/wav' }));
    const audio = $('#voice-preview-audio'); audio.src = state.voicePreviewUrl; audio.classList.remove('hidden');
    status.textContent = 'Đã tạo xong đoạn nghe thử.';
    await audio.play().catch(() => {});
  } catch (error) { status.textContent = error.message; }
  finally { b.disabled = false; }
});
$('#script-file').addEventListener('change', () => safely(async () => { const file = $('#script-file').files[0]; if (file) { if (file.size > 400000) throw new Error('Kịch bản tối đa 400 KB.'); $('#new-form').elements.namedItem('script').value = await file.text(); wordCount(); } }));
$('#reference-files').addEventListener('change', event => safely(async () => {
  const files = [...event.currentTarget.files];
  if (files.length > 6) throw new Error('Mỗi dự án tối đa 6 ảnh tham chiếu.');
  for (const file of files) if (file.size > 12_000_000 || !/^image\/(png|jpeg|webp)$/.test(file.type)) throw new Error('Ảnh tham chiếu phải là PNG/JPG/WebP và tối đa 12 MB.');
  const existing = state.editing && state.review?.references?.images?.length || 0;
  if (existing + files.length > 6) throw new Error(`Dự án đã có ${existing} ảnh; tổng cộng chỉ được tối đa 6.`);
  state.referenceFiles = files; renderReferencePreview();
}));
document.querySelectorAll('[data-close]').forEach(b => b.addEventListener('click', () => b.closest('dialog').close()));
$('#add-source').addEventListener('click', () => {
  if (state.sourceDrafts.length >= 20) return tell('Mỗi dự án tối đa 20 nguồn tự cung cấp.');
  state.sourceDrafts.push({ title: '', url: '', excerpt: '', trustTier: 'D' }); renderSourceEditor();
});
$('#new-button').addEventListener('click', () => safely(() => openProject()));
$('#refresh-button').addEventListener('click', () => safely(refresh));
$('#new-form').addEventListener('submit', async event => {
  event.preventDefault(); const form = event.currentTarget; const submit = $('button[type=submit]', form); submit.disabled = true;
  try {
    const f = new FormData(form); const audio = $('#audio-file').files[0];
    if (audio && audio.size > 30000000) throw new Error('Tệp âm thanh tối đa 30 MB.');
    const current = state.editing && state.data?.project.id === state.editing ? state.data : null;
    const payload = {
      title: f.get('title'), script: f.get('script'),
      metadata: {
        era: current?.project.metadata?.era || '', location: current?.project.metadata?.location || '',
        sources: state.sourceDrafts.filter(source => source.title?.trim() || source.excerpt?.trim()).map((source, index) => {
          if (!source.title?.trim() || !source.excerpt?.trim()) throw new Error(`Nguồn ${index + 1} cần có tên và đoạn trích nguyên văn.`);
          if (source.url && !/^https?:\/\//i.test(source.url)) throw new Error(`Đường dẫn của nguồn ${index + 1} không hợp lệ.`);
          return { title: source.title.trim(), url: source.url?.trim() || null, excerpt: source.excerpt.trim(), trustTier: 'D', sourceType: 'user-supplied' };
        }),
        visualStyle: f.get('visualStyle'),
      },
      options: {
        language: f.get('language'), ttsProvider: audio ? 'imported-audio' : f.get('ttsProvider'), voice: f.get('voice'),
        rate: current?.config.tts?.rate ?? 0, resolution: String(f.get('resolution') || current?.config.render?.height || 1080),
        ai: current ? Boolean(current.config.ai?.enabled) : Boolean(state.services?.hasKey && state.services?.model),
        semanticQa: current ? Boolean(current.config.ai?.semanticQa) : Boolean(state.services?.hasKey && state.services?.visionModel),
      },
    };
    if (state.editing) await request(api('', state.editing), 'PUT', payload);
    else { const created = await request('/api/projects', 'POST', payload); state.editing = created.project.id; }
    state.selected = state.editing;
    if (audio) await request(api('/audio'), 'POST', { data: await base64(audio) });
    for (const file of state.referenceFiles) { tell(`Đang lưu ảnh tham chiếu ${file.name}…`); await request(api('/reference'), 'POST', { files: [{ name: file.name, data: await base64(file) }] }); }
    $('#new-dialog').close(); form.reset(); tell('Đã lưu kịch bản. Bấm “Chuẩn bị và duyệt cảnh” để bắt đầu.'); state.tab = 'script'; await refresh();
  } catch (e) { $('.form-error', form).textContent = e.message; } finally { submit.disabled = false; }
});
$('#settings-button').addEventListener('click', () => safely(async () => {
  await loadServices(); const form = $('#settings-form'); form.reset();
  for (const key of ['kind','endpoint','model','visionModel']) form.elements.namedItem(key).value = state.services[key];
  $('#service-status').textContent = state.services.hasKey ? 'Đã có API key được lưu trên máy.' : 'Chưa lưu API key.';
  $('.form-error', form).textContent = ''; $('#settings-dialog').showModal();
}));
$('#flow-settings-button').addEventListener('click', () => safely(async () => {
  const settings = await request('/api/flow-settings'); const form = $('#flow-settings-form'); form.reset();
  form.elements.namedItem('projectUrl').value = settings.projectUrl || '';
  if (settings.browserPath) form.elements.namedItem('browserPath').value = settings.browserPath;
  $('#flow-status').textContent = settings.configured ? 'Đã lưu kết nối. Bấm kiểm tra để xác nhận phiên đăng nhập.' : 'Chưa cấu hình Flow.';
  $('.form-error', form).textContent = ''; $('#flow-settings-dialog').showModal();
}));
$('#flow-settings-form').addEventListener('submit', async event => {
  event.preventDefault(); const form = event.currentTarget; const b = $('button[type=submit]', form); b.disabled = true;
  try { await request('/api/flow-settings', 'POST', Object.fromEntries(new FormData(form))); $('#flow-status').textContent = 'Đã lưu kết nối Flow.'; $('.form-error', form).textContent = ''; } catch (e) { $('.form-error', form).textContent = e.message; } finally { b.disabled = false; }
});
$('#test-flow').addEventListener('click', async event => {
  const b = event.currentTarget; b.disabled = true; $('#flow-status').textContent = 'Đang mở Brave. Nếu được hỏi, hãy đăng nhập hoặc xác minh trong cửa sổ đó…';
  try { const form = $('#flow-settings-form'); await request('/api/flow-settings', 'POST', Object.fromEntries(new FormData(form))); await request('/api/flow-check', 'POST', {}); $('#flow-status').textContent = 'Đã kết nối đúng dự án Flow và phiên đăng nhập hoạt động.'; } catch (e) { $('#flow-status').textContent = e.message; } finally { b.disabled = false; }
});
$('#test-gflow').addEventListener('click', async event => {
  const b = event.currentTarget; b.disabled = true; $('#gflow-status').textContent = 'Đang kiểm tra phiên gflow…';
  try {
    const form = $('#flow-settings-form');
    await request('/api/flow-settings', 'POST', Object.fromEntries(new FormData(form)));
    const result = await request('/api/gflow-check', 'POST', {});
    $('#gflow-status').textContent = result.message;
  } catch (e) { $('#gflow-status').textContent = e.message; } finally { b.disabled = false; }
});
$('#login-gflow').addEventListener('click', async event => {
  const b = event.currentTarget; b.disabled = true;
  try {
    const form = $('#flow-settings-form');
    await request('/api/flow-settings', 'POST', Object.fromEntries(new FormData(form)));
    const result = await request('/api/gflow-login', 'POST', {});
    $('#gflow-status').textContent = `${result.message} Nếu được hỏi, hãy đăng nhập Google; chờ tới khi thấy ô nhập câu lệnh trong dự án rồi đóng cửa sổ Chrome và bấm “2. Kiểm tra gflow”.`;
  } catch (e) { $('#gflow-status').textContent = e.message; } finally { b.disabled = false; }
});
$('#login-flow').addEventListener('click', async event => {
  const b = event.currentTarget; b.disabled = true;
  try { const form = $('#flow-settings-form'); await request('/api/flow-settings', 'POST', Object.fromEntries(new FormData(form))); await request('/api/flow-login', 'POST', {}); $('#flow-status').textContent = 'Brave đã mở bình thường. Đăng nhập Google, vào đúng dự án Flow, rồi đóng cửa sổ Brave trước khi bấm “2. Kiểm tra bộ điều khiển”.'; } catch (e) { $('#flow-status').textContent = e.message; } finally { b.disabled = false; }
});
$('#settings-form').addEventListener('submit', async event => {
  event.preventDefault(); const form = event.currentTarget; const b = $('button[type=submit]', form); b.disabled = true;
  try { await request('/api/services', 'POST', Object.fromEntries(new FormData(form))); form.elements.namedItem('apiKey').value = ''; $('#service-status').textContent = 'Đã lưu. Bấm kiểm tra kết nối để xác nhận mô hình và khóa.'; $('.form-error', form).textContent = ''; } catch (e) { $('.form-error', form).textContent = e.message; } finally { b.disabled = false; }
});
$('#test-ai').addEventListener('click', async event => {
  const b = event.currentTarget; b.disabled = true; $('#service-status').textContent = 'Đang kiểm tra mô hình văn bản…';
  try { await request('/api/services', 'POST', { test: true }); $('#service-status').textContent = 'Mô hình văn bản kết nối thành công. Kiểm tra ảnh cần mô hình có hỗ trợ đọc ảnh.'; } catch (e) { $('#service-status').textContent = e.message; } finally { b.disabled = false; }
});
$('#load-models').addEventListener('click', async event => {
  const b = event.currentTarget; b.disabled = true; $('#service-status').textContent = 'Đang lấy danh sách mô hình…';
  try {
    const result = await request('/api/models');
    const names = result.models;
    const list = $('#ai-models'); list.replaceChildren();
    for (const name of names) { const option = node('option'); option.value = name; list.append(option); }
    if (names.length === 1) $('#settings-form').elements.namedItem('model').value = names[0];
    $('#service-status').textContent = names.length ? `Mô hình có sẵn: ${names.join(', ')}. Chọn DeepSeek cho văn bản; ô kiểm tra ảnh chỉ được chọn mô hình thật sự hỗ trợ đọc ảnh.` : 'Dịch vụ không trả về mô hình nào. Nhập mã chính xác do Vilao cung cấp.';
  } catch (e) { $('#service-status').textContent = e.message; } finally { b.disabled = false; }
});
$('#demo-button').addEventListener('click', event => safely(async () => { const r = await request('/api/demo', 'POST', {}); state.selected = r.projectId; tell('Bản mẫu dùng VieNeu Turbo và ảnh thẻ thử nghiệm, không dùng ảnh Flow.'); await refresh(); }, event.currentTarget));
safely(refresh);
