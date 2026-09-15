import { chromium } from 'playwright-core';
import sharp from 'sharp';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { matchesRequestedMediaType } from './media-kind.mjs';

function args(argv) {
  const result = {};
  for (let i = 0; i < argv.length; i += 1) if (argv[i].startsWith('--')) {
    const next = argv[i + 1];
    result[argv[i].slice(2)] = next === undefined || next.startsWith('--') ? true : argv[++i];
  }
  return result;
}
function fail(code, message) { process.stderr.write(`${code}: ${message}\n`); process.exitCode = 2; }
async function onFlowProject(page, projectUrl) {
  return page.url().startsWith(projectUrl) && await page.getByText('What do you want to create?', { exact: true }).isVisible().catch(() => false);
}
async function waitForSession(page, projectUrl, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await onFlowProject(page, projectUrl)) return;
    if (/accounts\.google\.com\/.*signin\/rejected/i.test(page.url())) throw new Error('FLOW_AUTH_BROWSER_REJECTED: Google refused sign-in inside an automated browser. Use the normal-login button first, finish sign-in, close Brave, then retry the worker check.');
    await page.waitForTimeout(1000);
  }
  throw new Error('FLOW_AUTH_REQUIRED: Complete Google sign-in/2FA in the visible browser, then retry.');
}
async function configureMediaMode(page, mediaType = 'IMAGE', requestedDurationMs = 0) {
  const modeName = mediaType === 'VIDEO' ? 'Video' : 'Image';
  const mode = page.getByRole('radio', { name: modeName, exact: true }).last();
  let opened = false;
  for (let attempt = 0; attempt < 3 && !opened; attempt += 1) {
    // Close any Ingredients/detail overlay left open by Flow before opening the
    // generation settings. Flow can ignore the first click while an overlay is
    // being detached, so re-resolve and retry the active trigger.
    await page.keyboard.press('Escape').catch(() => {});
    await page.waitForTimeout(350);
    const trigger = page.getByRole('button', { name: 'Settings trigger' }).last();
    await trigger.click({ force: true, timeout: 5000 }).catch(() => {});
    opened = await mode.waitFor({ state: 'visible', timeout: 5000 }).then(() => true).catch(() => false);
  }
  if (!opened) throw new Error(`FLOW_GENERATION_UNAVAILABLE: Flow did not expose ${modeName} generation mode.`);
  if (!await radioSelected(mode)) await mode.click({ force: true });
  const ratio = page.getByRole('radio', { name: '16:9', exact: true }).last();
  if (await ratio.isVisible().catch(() => false) && !await radioSelected(ratio)) await ratio.click({ force: true });
  if (mediaType === 'VIDEO') {
    const supported = [4, 6, 8, 10];
    const requestedSeconds = Math.max(0, Number(requestedDurationMs || 0) / 1000);
    const seconds = supported.reduce((best, value) => Math.abs(value - requestedSeconds) < Math.abs(best - requestedSeconds) ? value : best);
    const duration = page.getByRole('radio', { name: `${seconds}s`, exact: true }).last();
    await duration.waitFor({ state: 'visible', timeout: 10000 }).catch(() => {
      throw new Error(`FLOW_VIDEO_DURATION_UNAVAILABLE: Flow did not expose its ${seconds}s video option.`);
    });
    if (!await radioSelected(duration)) await duration.click({ force: true });
    await page.waitForTimeout(250);
    if (!await radioSelected(duration)) throw new Error(`FLOW_VIDEO_DURATION_UNAVAILABLE: Flow did not confirm ${seconds}s.`);
  }
  const count = page.getByRole('radio', { name: 'x1', exact: true }).last();
  await count.waitFor({ state: 'visible', timeout: 10000 }).catch(() => {
    throw new Error('FLOW_OUTPUT_COUNT_UNSAFE: Flow did not expose the x1 output option. Generation was stopped before spending credits.');
  });
  if (!await radioSelected(count)) await count.click({ force: true });
  await page.waitForTimeout(350);
  if (!await radioSelected(count)) {
    throw new Error('FLOW_OUTPUT_COUNT_UNSAFE: Flow did not confirm x1. Generation was stopped before spending credits.');
  }
  await page.keyboard.press('Escape');
}
async function radioSelected(locator) {
  return locator.evaluate(node => Boolean(
    node.checked
    || node.getAttribute('aria-checked') === 'true'
    || node.classList.contains('mat-button-toggle-checked')
    || node.closest('.mat-button-toggle-checked, [aria-checked="true"]')
  )).catch(() => false);
}
function flowMediaMode(mediaType = 'IMAGE') {
  return mediaType === 'VIDEO' ? 'VIDEO' : 'IMAGE';
}
async function configurePromptPersistence(page) {
  const settings = page.getByRole('button', { name: /tile grid settings/i });
  await settings.waitFor({ state: 'visible', timeout: 15000 });
  if (await settings.getAttribute('aria-expanded') !== 'true') await settings.click();
  const clearPrompt = page.getByRole('switch', { name: /clear prompt on submit/i });
  await clearPrompt.waitFor({ state: 'visible', timeout: 15000 }).catch(() => {
    throw new Error('FLOW_REFERENCE_UNAVAILABLE: Flow did not expose the Clear prompt on submit setting.');
  });
  if (await clearPrompt.isChecked()) await clearPrompt.click();
  await page.keyboard.press('Escape');
}
async function promptHasReference(page, stem) {
  const editor = page.locator('.ProseMirror[contenteditable="true"]').last();
  return editor.evaluate((node, expected) => {
    // Ingredient chips are siblings of ProseMirror in the active composer, not
    // necessarily children of the editable text node. Inspect only nearby
    // composer ancestors so a matching gallery/detail-panel asset is not
    // mistaken for an attached prompt ingredient.
    let scope = node;
    for (let depth = 0; depth < 5 && scope.parentElement && scope.parentElement !== document.body; depth += 1) {
      scope = scope.parentElement;
    }
    const haystack = [scope.textContent, scope.innerHTML, ...scope.querySelectorAll('*')].flatMap(value => (
      typeof value === 'string'
        ? [value]
        : [value.getAttribute('aria-label'), value.getAttribute('alt'), value.getAttribute('title'), value.getAttribute('data-name')]
    )).filter(Boolean).join('\n').toLowerCase();
    return haystack.includes(expected.toLowerCase());
  }, stem).catch(() => false);
}
async function promptImageIngredientCount(page) {
  const editor = page.locator('.ProseMirror[contenteditable="true"]').last();
  return editor.evaluate(node => {
    const promptBox = node.closest('.base-prompt-box') || node.parentElement;
    return promptBox?.querySelectorAll('flow-image-ingredient-chip').length || 0;
  }).catch(() => 0);
}
async function promptReferenceDiagnostics(page, stem) {
  const editor = page.locator('.ProseMirror[contenteditable="true"]').last();
  return editor.evaluate((node, expected) => {
    const ancestors = [];
    let current = node;
    for (let depth = 0; depth < 9 && current; depth += 1, current = current.parentElement) {
      ancestors.push({ depth, tag: current.tagName, className: String(current.className || '').slice(0, 240), hasStem: current.innerHTML.toLowerCase().includes(expected.toLowerCase()), html: current.outerHTML.slice(0, 1800) });
    }
    return ancestors;
  }, stem).catch(error => [{ error: error.message }]);
}
async function addSelectedAssetToPrompt(page, stem, previousIngredientCount = 0) {
  const deadline = Date.now() + 45000;
  let sawButton = false;
  while (Date.now() < deadline) {
    if (await promptImageIngredientCount(page) > previousIngredientCount) return;
    const addToPrompt = page.getByRole('button', { name: /add to prompt/i }).last();
    const visible = await addToPrompt.isVisible().catch(() => false);
    if (!visible) {
      if (sawButton) return;
      await page.waitForTimeout(500);
      continue;
    }
    sawButton = true;
    if (!await addToPrompt.isEnabled().catch(() => false)) {
      await page.waitForTimeout(750);
      continue;
    }
    // Flow frequently replaces this detail-panel button while an uploaded asset
    // finishes hydrating. A DOM click avoids Playwright waiting on the old,
    // detached element; the loop safely re-resolves it if replacement wins.
    const clicked = await addToPrompt.evaluate(button => { button.click(); return true; }).catch(() => false);
    if (!clicked) {
      await page.waitForTimeout(400);
      continue;
    }
    // Flow intentionally keeps the asset detail panel open after adding an
    // ingredient. A successful native click is the reliable completion signal;
    // the prompt chip can hydrate only after the panel/session is closed.
    await page.waitForTimeout(1000);
    return;
  }
  const diagnostic = await promptReferenceDiagnostics(page, stem);
  throw new Error(`FLOW_REFERENCE_UNAVAILABLE: Flow did not keep a stable Add to prompt button long enough to attach the reference image. PROMPT_DIAGNOSTIC=${JSON.stringify(diagnostic)}`);
}
async function attachReferenceImages(page, files) {
  if (!files.length) return;
  let attachedIngredientCount = await promptImageIngredientCount(page);
  for (let index = 0; index < files.length; index += 1) {
    const file = files[index];
    const stem = path.parse(file).name;
    if (index < attachedIngredientCount || await promptHasReference(page, stem)) continue;
    const ingredientButton = page.getByRole('button', { name: /add ingredients to the prompt box/i }).last();
    if (!await ingredientButton.isVisible().catch(() => false)) throw new Error('FLOW_REFERENCE_UNAVAILABLE: Flow did not expose the Add ingredients button.');
    if (await ingredientButton.getAttribute('aria-expanded') !== 'true') await ingredientButton.click();
    const search = page.getByRole('textbox', { name: /search assets/i }).last();
    await search.waitFor({ state: 'visible', timeout: 15000 }).catch(() => { throw new Error('FLOW_REFERENCE_UNAVAILABLE: Flow did not open the Ingredients asset browser.'); });
    await search.fill(stem);
    let asset = page.getByText(new RegExp(stem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i')).last();
    const alreadyUploaded = await asset.waitFor({ state: 'visible', timeout: 2500 }).then(() => true).catch(() => false);
    if (!alreadyUploaded) {
      await search.fill('');
      const upload = page.getByRole('button', { name: /upload media/i }).last();
      await upload.waitFor({ state: 'visible', timeout: 15000 }).catch(() => { throw new Error('FLOW_REFERENCE_UNAVAILABLE: Flow did not expose Upload media inside Ingredients.'); });
      const chooserPromise = page.waitForEvent('filechooser', { timeout: 15000 });
      await upload.click();
      const chooser = await chooserPromise.catch(() => { throw new Error('FLOW_REFERENCE_UNAVAILABLE: Flow did not open its image picker.'); });
      await chooser.setFiles(file);
      await search.waitFor({ state: 'visible', timeout: 120000 }).catch(() => { throw new Error('FLOW_REFERENCE_UNAVAILABLE: Flow did not finish uploading the reference image.'); });
      await search.fill(stem);
      asset = page.getByText(new RegExp(stem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i')).last();
      await asset.waitFor({ state: 'visible', timeout: 120000 }).catch(() => { throw new Error(`FLOW_REFERENCE_UNAVAILABLE: Uploaded reference ${path.basename(file)} was not found in Flow assets.`); });
    }
    await asset.click();
    await addSelectedAssetToPrompt(page, stem, attachedIngredientCount);
    attachedIngredientCount = await promptImageIngredientCount(page);
    await page.keyboard.press('Escape').catch(() => {});
    await page.waitForTimeout(900);
  }
}
async function generationControlDiagnostics(page) {
  const roleButton = page.getByRole('button', { name: 'Start generation' }).last();
  return roleButton.evaluate(button => ({
    tag: button.tagName,
    disabled: button.disabled,
    ariaDisabled: button.getAttribute('aria-disabled'),
    ariaLabel: button.getAttribute('aria-label'),
    title: button.getAttribute('title'),
    text: button.textContent?.trim() || '',
    html: button.outerHTML.slice(0, 1200),
  })).catch(error => ({ unavailable: true, error: error.message }));
}
async function generationModeDiagnostics(page) {
  await page.keyboard.press('Escape').catch(() => {});
  const trigger = page.getByRole('button', { name: 'Settings trigger' }).last();
  await trigger.click({ force: true });
  await page.waitForTimeout(500);
  const controls = await page.locator('[role="radio"], input[type="radio"], mat-radio-button, button').evaluateAll(nodes => nodes.map(node => ({
    tag: node.tagName,
    role: node.getAttribute('role'),
    ariaLabel: node.getAttribute('aria-label'),
    ariaChecked: node.getAttribute('aria-checked'),
    text: node.textContent?.trim().replace(/\s+/g, ' ').slice(0, 180) || '',
    visible: Boolean(node.offsetWidth || node.offsetHeight || node.getClientRects().length),
  })).filter(item => item.visible && (/image|video|veo|banana|16:9|x1/i.test(`${item.ariaLabel} ${item.text}`))));
  const bodyText = await page.locator('body').innerText().catch(() => '');
  return { controls, bodyText: bodyText.slice(-5000) };
}
async function enterPrompt(page, prompt) {
  const editor = page.locator('.ProseMirror[contenteditable="true"]').last();
  await editor.click();
  await page.keyboard.press('Control+A');
  await page.keyboard.insertText(prompt);
  // Angular enables Submit asynchronously after its input/model validation.
  await page.waitForTimeout(500);
}
async function stableMediaInventory(page) {
  const deadline = Date.now() + 20000;
  let previous = '';
  let stableReads = 0;
  while (Date.now() < deadline) {
    const ids = (await mediaInventory(page)).map(item => item.id).sort();
    const signature = JSON.stringify(ids);
    if (signature === previous) stableReads += 1;
    else { previous = signature; stableReads = 0; }
    if (stableReads >= 4) return new Set(ids);
    await page.waitForTimeout(700);
  }
  return new Set(JSON.parse(previous || '[]'));
}
async function mediaInventory(page) {
  return page.locator('body').evaluate(() => {
    const assets = new Map();
    for (const node of document.querySelectorAll('[data-media-id]')) {
      const id = node.getAttribute('data-media-id');
      const media = node.matches('img,video') ? node : node.querySelector('img,video');
      if (id) assets.set(id, {
        id,
        src: media?.currentSrc || media?.src || media?.querySelector?.('source')?.src || '',
        tag: media?.tagName || node.tagName,
      });
    }
    // Flow's newer video tiles no longer expose data-media-id. Their generated
    // thumbnail URL is stable within the project and uniquely identifies the tile.
    for (const tile of document.querySelectorAll('flow-grid-tile-container')) {
      const thumbnail = tile.querySelector('img[alt="Generated video thumbnail"]');
      const src = thumbnail?.currentSrc || thumbnail?.src || '';
      if (!src) continue;
      const id = `video:${src}`;
      if (!assets.has(id)) assets.set(id, { id, src, tag: 'VIDEO_TILE', thumbnailSrc: src });
    }
    return [...assets.values()];
  }).catch(() => []);
}
async function mediaSource(page, asset, mediaType) {
  if (mediaType !== 'VIDEO') return asset.src;
  if (asset.tag === 'VIDEO' && asset.src) return asset.src;
  let tile;
  if (asset.thumbnailSrc) {
    const tiles = page.locator('flow-grid-tile-container');
    const index = await tiles.evaluateAll((nodes, expected) => nodes.findIndex(node => {
      const image = node.querySelector('img[alt="Generated video thumbnail"]');
      return (image?.currentSrc || image?.src || '') === expected;
    }), asset.thumbnailSrc);
    if (index < 0) throw new Error('FLOW_DOWNLOAD_FAILED: Flow video tile disappeared before download.');
    tile = tiles.nth(index);
  } else {
    tile = page.locator(`[data-media-id="${asset.id}"]`).last();
  }
  const networkSources = [];
  const observeMedia = async response => {
    const headers = await response.allHeaders().catch(() => ({}));
    const contentType = String(headers['content-type'] || '').toLowerCase();
    const resourceType = response.request().resourceType();
    const url = response.url();
    if ((contentType.startsWith('video/') || resourceType === 'media' || /\.(mp4|webm)(?:\?|$)/i.test(url)) && /^https:\/\//i.test(url)) networkSources.push(url);
  };
  page.on('response', observeMedia);
  try {
    const editHref = await tile.locator('a[href*="/edit/"]').first().getAttribute('href').catch(() => '');
    if (editHref) {
      await page.goto(new URL(editHref, page.url()).href, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
    } else {
      const play = tile.getByRole('button', { name: /play|open|view/i }).last();
      if (await play.isVisible().catch(() => false)) await play.click({ force: true }).catch(() => {});
      else await tile.evaluate(node => node.click()).catch(() => tile.click({ force: true }).catch(() => {}));
    }
    const deadline = Date.now() + 120000;
    while (Date.now() < deadline) {
      const video = page.locator('video').last();
      if (await video.count()) {
        const source = await video.evaluate(node => node.currentSrc || node.src || node.querySelector('source')?.src || '').catch(() => '');
        if (source) return source;
        await video.evaluate(node => node.play?.().catch?.(() => {})).catch(() => {});
      }
      if (networkSources.length) return networkSources.at(-1);
      await page.waitForTimeout(750);
    }
    throw new Error('FLOW_DOWNLOAD_FAILED: Flow created a video tile but did not expose the playable video.');
  } finally {
    page.off('response', observeMedia);
  }
}

async function readRecovery(file, requestKey) {
  if (!file) return null;
  try {
    const value = JSON.parse(await readFile(path.resolve(file), 'utf8'));
    return value.requestKey === requestKey ? value : null;
  } catch { return null; }
}

async function writeRecovery(file, value) {
  if (!file) return;
  const target = path.resolve(file);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, JSON.stringify(value, null, 2));
}

async function recoverSubmittedAsset(page, recovery, output, timeoutMs) {
  // The receipt already proves that Flow accepted this exact request. A long
  // gallery scan only makes the UI look stuck; try the hydrated gallery briefly
  // and then open the recorded tile directly without submitting anything new.
  const deadline = Date.now() + Math.min(timeoutMs, 30000);
  let asset = recovery.asset;
  while (Date.now() < deadline) {
    const inventory = await mediaInventory(page);
    const found = inventory.find(item => item.id === recovery.asset?.id || (recovery.asset?.thumbnailSrc && item.thumbnailSrc === recovery.asset.thumbnailSrc));
    if (found) { asset = found; break; }
    await page.waitForTimeout(1500);
  }
  if (!asset?.id) throw new Error('FLOW_RECOVERY_PENDING: The submitted Flow result is recorded but is not visible yet. No new generation was submitted.');
  const source = await mediaSource(page, asset, recovery.mediaType || 'VIDEO');
  const mediaBody = await readMediaBody(page, source);
  if (mediaBody.length < ((recovery.mediaType || 'VIDEO') === 'VIDEO' ? 50000 : 10000)) throw new Error('FLOW_RECOVERY_PENDING: The recorded Flow result is not downloadable yet. No new generation was submitted.');
  await mkdir(path.dirname(output), { recursive: true });
  if ((recovery.mediaType || 'VIDEO') === 'VIDEO') await writeFile(output, mediaBody);
  else await sharp(mediaBody).rotate().png().toFile(output);
  return asset;
}
async function readMediaBody(page, source) {
  if (source.startsWith('blob:')) {
    const encoded = await page.evaluate(async url => {
      const bytes = new Uint8Array(await (await fetch(url)).arrayBuffer());
      const chunks = [];
      for (let offset = 0; offset < bytes.length; offset += 32768) {
        chunks.push(String.fromCharCode(...bytes.subarray(offset, offset + 32768)));
      }
      return btoa(chunks.join(''));
    }, source);
    return Buffer.from(encoded, 'base64');
  }
  const response = await page.request.get(source);
  if (!response.ok()) throw new Error(`FLOW_DOWNLOAD_FAILED: HTTP ${response.status()}`);
  return response.body();
}
async function downloadExistingVideo(page, projectUrl, editUrl, output) {
  if (!editUrl.startsWith(`${projectUrl}/edit/`)) {
    throw new Error('FLOW_DOWNLOAD_FAILED: Existing video URL does not belong to the configured Flow project.');
  }
  await page.goto(editUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
  const video = page.locator('video').last();
  await video.waitFor({ state: 'visible', timeout: 120000 }).catch(() => {
    throw new Error('FLOW_DOWNLOAD_FAILED: Existing Flow video did not become playable.');
  });
  const deadline = Date.now() + 120000;
  let source = '';
  while (Date.now() < deadline && !source) {
    source = await video.evaluate(node => node.currentSrc || node.src || node.querySelector('source')?.src || '');
    if (!source) await page.waitForTimeout(1000);
  }
  if (!source) throw new Error('FLOW_DOWNLOAD_FAILED: Existing Flow video source was unavailable.');
  const body = await readMediaBody(page, source);
  if (body.length < 50000) throw new Error('FLOW_DOWNLOAD_FAILED: Existing Flow video is unexpectedly small.');
  await mkdir(path.dirname(output), { recursive: true });
  await writeFile(output, body);
  return { bytes: body.length, editUrl };
}

async function generate(page, prompt, output, timeoutMs, excludedMediaIds = [], mediaType = 'IMAGE', recoveryFile = '', requestKey = '') {
  // Flow virtualizes and lazily hydrates the project gallery. Treating a late old tile as
  // a newly generated result can cross-contaminate projects, so freeze a stable inventory first.
  const before = await stableMediaInventory(page);
  for (const mediaId of excludedMediaIds) before.add(mediaId);
  await enterPrompt(page, prompt);
  // Flow may keep an older composer in the DOM while the active bottom composer
  // is hydrated. Always resolve the last (active) generation button.
  const start = page.getByRole('button', { name: 'Start generation' }).last();
  await start.waitFor({ state: 'visible', timeout: 15000 });
  // Flow can leave the button disabled briefly while it validates the prompt,
  // switches generation mode, or finishes hydrating the project. Do not report
  // that transient UI state as a quota failure.
  const readyDeadline = Date.now() + 120000;
  while (Date.now() < readyDeadline && !await start.isEnabled().catch(() => false)) {
    const text = await page.locator('body').innerText().catch(() => '');
    if (/quota|rate limit|try again later|could not generate/i.test(text)) {
      throw new Error('FLOW_QUOTA_LIMIT: Flow reported a quota or generation limit.');
    }
    if (/captcha|verify it.?s you/i.test(text)) {
      throw new Error('FLOW_AUTH_REQUIRED: Flow requires verification before generation.');
    }
    await page.waitForTimeout(1000);
  }
  if (!await start.isEnabled().catch(() => false)) {
    throw new Error('FLOW_GENERATION_UNAVAILABLE: The Generate button stayed disabled after the project finished loading. Open Flow and verify the selected mode, prompt, and account state.');
  }
  const clickDeadline = Date.now() + 30000;
  let clicked = false;
  while (Date.now() < clickDeadline && !clicked) {
    const activeStart = page.locator('button[aria-label="Start generation"]:not([disabled])').last();
    clicked = await activeStart.dispatchEvent('click', undefined, { timeout: 1500 }).then(() => true).catch(() => false);
    if (!clicked) await page.waitForTimeout(350);
  }
  if (!clicked) throw new Error('FLOW_GENERATION_UNAVAILABLE: Flow repeatedly replaced the active Generate button before it could be clicked.');
  const deadline = Date.now() + timeoutMs;
  let asset;
  let verificationSeen = false;
  while (Date.now() < deadline) {
    const inventory = await mediaInventory(page);
    asset = inventory.find(item => (
      item.id
      && !before.has(item.id)
      && item.src
      && matchesRequestedMediaType(item, mediaType)
    ));
    if (asset) break;
    const text = await page.locator('body').innerText().catch(() => '');
    if (/quota|rate limit|try again later|could not generate/i.test(text)) throw new Error('FLOW_QUOTA_LIMIT: Flow reported a quota or generation limit.');
    if (/captcha|verify it.?s you/i.test(text)) verificationSeen = true;
    await page.waitForTimeout(1500);
  }
  if (!asset && verificationSeen) throw new Error('FLOW_AUTH_REQUIRED: The visible verification was not completed before timeout.');
  if (!asset) throw new Error(`FLOW_TIMEOUT: Timed out waiting for a generated ${mediaType === 'VIDEO' ? 'video' : 'image'}.`);
  await writeRecovery(recoveryFile, { schemaVersion: 1, requestKey, mediaType, asset, submittedAt: new Date().toISOString() });
  const source = await mediaSource(page, asset, mediaType);
  const body = await readMediaBody(page, source);
  if (body.length < (mediaType === 'VIDEO' ? 50000 : 10000)) throw new Error('FLOW_DOWNLOAD_FAILED: The downloaded media is unexpectedly small.');
  await mkdir(path.dirname(output), { recursive: true });
  if (mediaType === 'VIDEO') await writeFile(output, body);
  else await sharp(body).rotate().png().toFile(output);
  return asset;
}

const options = args(process.argv.slice(2));
if (!options['project-url'] || !options.browser || !options.profile) { fail('FLOW_CONFIGURATION_INVALID', 'project-url, browser and profile are required.'); }
else {
  let context;
  try {
    context = await chromium.launchPersistentContext(path.resolve(options.profile), {
      executablePath: path.resolve(options.browser), headless: false, viewport: { width: 1440, height: 900 },
    });
    const page = context.pages()[0] || await context.newPage();
    await page.goto(options['project-url'], { waitUntil: 'domcontentloaded', timeout: 60000 });
    await waitForSession(page, options['project-url'], Number(options['login-timeout'] || 600000));
    if (options['download-edit-url']) {
      if (!options.output) throw new Error('FLOW_DOWNLOAD_FAILED: output is required for existing video recovery.');
      const recovered = await downloadExistingVideo(page, options['project-url'], options['download-edit-url'], path.resolve(options.output));
      process.stdout.write(JSON.stringify({ ok: true, recovered }) + '\n');
    } else if (options.check) {
      process.stdout.write(JSON.stringify({ ok: true, projectUrl: options['project-url'], signedIn: true }) + '\n');
    } else {
      await configureMediaMode(page, 'IMAGE');
      await configurePromptPersistence(page);
      let referenceFiles = [];
      try { referenceFiles = JSON.parse(options['reference-files-json'] || '[]').map(file => path.resolve(file)); } catch { throw new Error('FLOW_REFERENCE_UNAVAILABLE: Invalid reference image list.'); }
      await attachReferenceImages(page, referenceFiles);
      if (options['attach-only']) {
        if (options['prompt-file']) await enterPrompt(page, await readFile(path.resolve(options['prompt-file']), 'utf8'));
        process.stdout.write(JSON.stringify({ ok: true, attachedReferences: referenceFiles.map(file => path.basename(file)), generationControl: await generationControlDiagnostics(page), ...(options['diagnose-modes'] ? { generationModes: await generationModeDiagnostics(page) } : {}) }) + '\n');
      } else if (options['batch-file']) {
        let batch;
        try { batch = JSON.parse(await readFile(path.resolve(options['batch-file']), 'utf8')); } catch { throw new Error('FLOW_BROWSER_FAILED: Invalid Flow batch manifest.'); }
        let excluded = [];
        try { excluded = options['excluded-media-file'] ? JSON.parse(await readFile(path.resolve(options['excluded-media-file']), 'utf8')) : []; } catch { throw new Error('FLOW_BROWSER_FAILED: Invalid excluded media list.'); }
        const usedMediaIds = new Set(excluded);
        const results = [];
        let currentMediaMode = 'IMAGE';
        for (const job of batch.jobs || []) {
          const requestedMode = flowMediaMode(job.mediaType);
          const requestedDurationMs = Number(job.flowVideoDurationMs || job.durationMs || 0);
          const requestedModeKey = `${requestedMode}:${requestedMode === 'VIDEO' ? requestedDurationMs : 0}`;
          if (requestedModeKey !== currentMediaMode) {
            await configureMediaMode(page, requestedMode, requestedDurationMs);
            currentMediaMode = requestedModeKey;
          }
          const prompt = await readFile(path.resolve(job.promptFile), 'utf8');
          const asset = await generate(page, prompt, path.resolve(job.output), Number(options.timeout || 420000), usedMediaIds, job.mediaType || 'IMAGE');
          usedMediaIds.add(asset.id);
          results.push({ sceneId: job.sceneId, mediaId: asset.id, output: path.resolve(job.output) });
          process.stdout.write(JSON.stringify({ progress: true, sceneId: job.sceneId, mediaId: asset.id }) + '\n');
        }
        process.stdout.write(JSON.stringify({ ok: true, results }) + '\n');
      } else {
        let excluded = [];
        try { excluded = options['excluded-media-file'] ? JSON.parse(await readFile(path.resolve(options['excluded-media-file']), 'utf8')) : []; } catch { throw new Error('FLOW_BROWSER_FAILED: Invalid excluded media list.'); }
        const prompt = await readFile(path.resolve(options['prompt-file']), 'utf8');
        const mediaType = options['media-type'] || 'IMAGE';
        if (flowMediaMode(mediaType) !== 'IMAGE') await configureMediaMode(page, mediaType, Number(options['duration-ms'] || 0));
        const requestKey = String(options['request-key'] || '');
        const recovery = await readRecovery(options['recovery-file'], requestKey);
        const asset = recovery
          ? await recoverSubmittedAsset(page, recovery, path.resolve(options.output), Number(options.timeout || 420000))
          : await generate(page, prompt, path.resolve(options.output), Number(options.timeout || 420000), excluded, mediaType, options['recovery-file'], requestKey);
        process.stdout.write(JSON.stringify({ ok: true, mediaId: asset.id, output: path.resolve(options.output) }) + '\n');
      }
    }
  } catch (error) {
    const match = /\b(FLOW_[A-Z_]+):\s*(.*)/s.exec(error.message || '');
    fail(match?.[1] || 'FLOW_BROWSER_FAILED', match?.[2] || error.message);
  } finally {
    await context?.close().catch(() => {});
  }
}
