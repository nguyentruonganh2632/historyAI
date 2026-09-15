const stageLabels = {
  research: ['Research', 'Source notes and candidate claims'],
  fact_check: ['Fact check', 'Evidence status and contradiction flags'],
  script: ['Script', 'Normalized narration package'],
  tts: ['Narration', 'Voice audio becomes the master timeline'],
  timing: ['Timing', 'Word-level alignment against real audio'],
  storyboard: ['Visual direction', 'Variable-duration semantic scenes'],
  prompting: ['Prompts', 'Historically grounded visual specifications'],
  visuals: ['Flow generation', 'Per-scene resumable image jobs'],
  qa: ['Visual QA', 'Decode, dimensions, aspect, blankness, duplicates'],
  subtitles: ['Subtitles', 'Independent cues from word timing'],
  render: ['FFmpeg render', '16:9 H.264 with narration and captions'],
  validation: ['Validation', 'Streams, duration, aspect, and full decode'],
};

const state = { projects: [], selectedId: null, poll: null };
const list = document.querySelector('#project-list');
const detail = document.querySelector('#detail-panel');
const dialog = document.querySelector('#new-dialog');

async function request(url, options = {}) {
  const response = await fetch(url, {
    ...options,
    headers: { 'content-type': 'application/json', ...(options.headers || {}) },
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || `Request failed (${response.status})`);
  return data;
}

function statusLabel(value) {
  return value.replaceAll('_', ' ');
}

function renderList() {
  list.replaceChildren();
  if (!state.projects.length) {
    const empty = document.createElement('p');
    empty.className = 'muted';
    empty.textContent = 'No productions yet.';
    list.append(empty);
    return;
  }
  for (const project of state.projects) {
    const button = document.createElement('button');
    button.className = `project-item${project.id === state.selectedId ? ' active' : ''}`;
    const title = document.createElement('strong');
    title.textContent = project.title;
    const meta = document.createElement('span');
    const status = document.createElement('span');
    status.textContent = statusLabel(project.status);
    const stage = document.createElement('span');
    stage.textContent = project.currentStage || 'not started';
    meta.append(status, stage);
    button.append(title, meta);
    button.addEventListener('click', () => selectProject(project.id));
    list.append(button);
  }
}

async function refreshProjects({ preserve = true } = {}) {
  const data = await request('/api/projects');
  state.projects = data.projects;
  if (!preserve || !state.projects.some((project) => project.id === state.selectedId)) {
    state.selectedId = state.projects[0]?.id || null;
  }
  renderList();
  if (state.selectedId) await renderDetail();
}

async function selectProject(projectId) {
  state.selectedId = projectId;
  renderList();
  await renderDetail();
}

function setPolling(active) {
  if (state.poll) clearTimeout(state.poll);
  state.poll = active ? setTimeout(async () => {
    try { await refreshProjects(); } finally { setPolling(true); }
  }, 1800) : null;
}

async function renderDetail() {
  const data = await request(`/api/projects/${state.selectedId}`);
  const fragment = document.querySelector('#detail-template').content.cloneNode(true);
  fragment.querySelector('.project-id').textContent = data.project.id;
  fragment.querySelector('.project-title').textContent = data.project.title;
  fragment.querySelector('.project-meta').textContent = `Status: ${statusLabel(data.state.status)} · run ${data.state.runCount}`;
  const provider = fragment.querySelector('.visual-provider');
  provider.value = data.state.lastProviders?.visual || data.config.providers.visual;
  const runButton = fragment.querySelector('.run-button');
  runButton.disabled = data.running;
  runButton.textContent = data.running ? 'Director running…' : data.state.status === 'completed' ? 'Run unchanged check' : 'Run / resume';
  runButton.addEventListener('click', async () => {
    runButton.disabled = true;
    runButton.textContent = 'Starting…';
    try {
      await request(`/api/projects/${state.selectedId}/run`, {
        method: 'POST',
        body: JSON.stringify({ visualProvider: provider.value }),
      });
      setPolling(true);
      await refreshProjects();
    } catch (error) {
      alert(error.message);
      runButton.disabled = false;
    }
  });
  const alertBox = fragment.querySelector('.alert');
  if (data.state.blocked) {
    alertBox.classList.remove('hidden');
    alertBox.textContent = `${data.state.blocked.message} ${data.state.blocked.action || ''}`;
  }
  const timeline = fragment.querySelector('.timeline');
  Object.values(data.state.stages).forEach((stage, index) => {
    const row = document.createElement('div');
    row.className = 'stage';
    const number = document.createElement('span');
    number.className = 'stage-index';
    number.textContent = String(index + 1).padStart(2, '0');
    const name = document.createElement('span');
    name.className = 'stage-name';
    name.textContent = stageLabels[stage.id]?.[0] || stage.id;
    const note = document.createElement('span');
    note.className = 'stage-note';
    note.textContent = stage.error?.message || stageLabels[stage.id]?.[1] || '';
    const badge = document.createElement('span');
    badge.className = `badge ${stage.status}`;
    badge.textContent = statusLabel(stage.status);
    row.append(number, name, note, badge);
    timeline.append(row);
  });
  const outputCard = fragment.querySelector('.output-card');
  if (data.state.artifacts['render.video']) {
    outputCard.classList.remove('hidden');
    outputCard.querySelector('.output-link').href = `/api/projects/${data.project.id}/artifact/output/test.mp4`;
  }
  detail.replaceChildren(fragment);
  document.querySelector('#system-label').textContent = data.running ? `Director running · ${data.state.currentStage || 'starting'}` : 'Local director ready';
  setPolling(data.running);
}

document.querySelector('#refresh-button').addEventListener('click', () => refreshProjects());
document.querySelector('#new-button').addEventListener('click', () => dialog.showModal());
document.querySelector('#close-dialog').addEventListener('click', () => dialog.close());
document.querySelector('#cancel-dialog').addEventListener('click', () => dialog.close());
document.querySelector('#new-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  // DOM Event.currentTarget is only guaranteed during the synchronous listener
  // dispatch. Keep the element itself before the first await.
  const formElement = event.currentTarget;
  const form = new FormData(formElement);
  try {
    const data = await request('/api/projects', {
      method: 'POST',
      body: JSON.stringify({ title: form.get('title'), script: form.get('script') }),
    });
    state.selectedId = data.project.id;
    dialog.close();
    formElement.reset();
    await refreshProjects();
  } catch (error) { alert(error.message); }
});
document.querySelector('#demo-button').addEventListener('click', async (event) => {
  const demoButton = event.currentTarget;
  demoButton.disabled = true;
  try {
    const data = await request('/api/demo', { method: 'POST', body: '{}' });
    state.selectedId = data.projectId;
    setPolling(true);
    await refreshProjects();
  } catch (error) { alert(error.message); }
  finally { demoButton.disabled = false; }
});

refreshProjects({ preserve: false }).catch((error) => {
  list.innerHTML = `<p class="muted">${error.message}</p>`;
});
