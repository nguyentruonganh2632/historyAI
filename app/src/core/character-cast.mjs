import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { readJson } from './fs.mjs';
import { MAX_REFERENCE_IMAGES, referenceManifest } from './references.mjs';

export { MAX_REFERENCE_IMAGES };
import { characterName, createCharacterSheet, installCharacterSheet } from './character-sheet.mjs';
import { isInvalidAiOutput } from '../providers/intelligence.mjs';

// A generated sheet costs Flow credits and installs two reference images (face + body), so the
// number of characters a project can carry is bounded by the host ceiling rather than by the cast.
// Three is what fits beside a single style reference; the planner reports the real arithmetic and
// this is only the cap on how many it will even propose.
export const MAX_AUTO_CHARACTERS = 3;

// A name has to recur to be worth a sheet: a character generated from one passing mention would
// bind its face to scenes it has nothing to do with.
export const MIN_CHARACTER_MENTIONS = 3;

// Vietnamese capitalises every syllable of a proper name ("Ngô Quyền"), so a run of capitalised
// tokens is a strong name signal in both Vietnamese and English. The noise is sentence-initial
// capitalisation, which the mid-sentence filter removes.
//
// A period is deliberately NOT part of a token: including it lets a run swallow the sentence
// boundary and merge into the next sentence ("Bạch Đằng. Ngô Quyền"), which both invents a name
// nobody wrote and hides the real one's mid-sentence occurrence. Sentences are split first so the
// boundary is never in play.
const CAPITALISED_RUN = /[\p{Lu}][\p{L}\p{M}'’-]*(?:\s+[\p{Lu}][\p{L}\p{M}'’-]*)*/gu;
const SENTENCE = /[^.!?…]+[.!?…]*/gu;

function sentencesOf(text) {
  return [...String(text || '').matchAll(SENTENCE)].map(match => match[0]);
}

// True when the run appears anywhere other than the opening position of its sentence. A name that
// only ever opens a sentence is indistinguishable from ordinary prose by position alone.
function occursMidSentence(sentence, run) {
  const trimmed = sentence.trimStart();
  if (!trimmed.startsWith(run)) return true;
  return trimmed.slice(run.length).includes(run);
}

// A candidate is a name when it is either multi-token or, if single, also occurs away from a
// sentence opening.
//
// Position alone is not enough in either direction. Vietnamese narration routinely opens
// consecutive sentences with the same subject ("Ngô Quyền dựng trận địa. Ngô Quyền tiến ra sông."),
// so requiring a mid-sentence occurrence would drop the most important character in the script.
// Conversely, a single capitalised token at a sentence opening is usually a connective ("Sau đó",
// "Quân địch"), and Vietnamese personal names are overwhelmingly two or more capitalised syllables,
// so a lone token has to earn its place by appearing mid-sentence as well.
function looksLikeName(run, sentence) {
  const tokens = characterName(run).split(/\s+/);
  if (tokens.length >= 2) return true;
  return tokens.length === 1 && occursMidSentence(sentence, run);
}

/**
 * Deterministic cast detection over the narration.
 *
 * Runs without an AI provider so `character plan` is free and reproducible. It over-collects on
 * purpose: the planner trims to the reference ceiling and the operator sees the whole candidate
 * list, which is cheaper to reason about than a silently narrowed one.
 */
export function detectRecurringCharacters(text, { minMentions = MIN_CHARACTER_MENTIONS, limit = MAX_AUTO_CHARACTERS } = {}) {
  const counts = new Map();
  for (const sentence of sentencesOf(text)) {
    for (const match of sentence.matchAll(CAPITALISED_RUN)) {
      const name = characterName(match[0]);
      if (!name || name.split(/\s+/).length > 5) continue;
      const qualified = looksLikeName(match[0], sentence);
      if (!counts.has(name)) counts.set(name, { name, mentions: 0, qualified: false });
      const entry = counts.get(name);
      entry.mentions += 1;
      entry.qualified ||= qualified;
    }
  }
  return [...counts.values()]
    .filter(entry => entry.mentions >= minMentions && entry.qualified)
    .toSorted((a, b) => b.mentions - a.mentions || a.name.localeCompare(b.name))
    .slice(0, limit)
    .map(({ name, mentions }) => ({ name, aliases: [], mentions }));
}

/**
 * Ask the text model which candidates are actually people.
 *
 * The deterministic pass cannot tell a person from a place, a dynasty or an army — measured on a
 * real project it ranks "Bạch Đằng" and "Nam Hán" alongside "Ngô Quyền" — and generating a sheet
 * for a river mouth would spend Flow credits and bind a face to unrelated scenes. So the detector
 * is a CANDIDATE list and only the model may promote one to a character. When no model is
 * available this returns no characters at all rather than guessing; the candidates are still
 * returned so `character plan` can show the operator what was found.
 *
 * The model may not introduce a name the detector did not find, so a hallucinated protagonist
 * cannot cost credits.
 */
export async function suggestCharacterCast(text, { ai, styleBible, project, minMentions = MIN_CHARACTER_MENTIONS, limit = MAX_AUTO_CHARACTERS } = {}) {
  const candidates = detectRecurringCharacters(text, { minMentions, limit: Math.max(limit * 3, 6) });
  if (!candidates.length) return { characters: [], candidates: [], source: 'none' };
  if (!ai) return { characters: [], candidates, source: 'candidates-only', reason: 'AI_OFF' };
  const names = candidates.map(entry => entry.name);
  try {
    const result = await ai.json(
      'Select the recurring HISTORICAL PEOPLE in this narration and describe each as a Flow character reference. Return {characters:[{name:string,aliases:string[],facePrompt:string,bodyPrompt:string}]}. Use ONLY names from the supplied candidate list, copied exactly; never invent a person and never add a name that is absent from the list. A candidate that is a place, a dynasty, an army, a people, an object or an abstract idea is NOT a person: omit it. Return an empty array if no candidate is a person. facePrompt must describe only the face: age, build, facial hair, expression, and the visible effects of the period, in English, 40-400 characters. bodyPrompt must describe only the body, clothing and equipment for the documented period, in English, 40-400 characters, and must not repeat the face description. Where the historical record does not establish a detail, describe a plausible period-correct choice rather than asserting a fact. No text, logos, or modern items.',
      { candidates: names, narration: text.slice(0, 24000), era: project?.metadata?.era || '', renderStyle: styleBible?.render_style || '' },
      { validate: v => Array.isArray(v.characters) && v.characters.length <= limit && v.characters.every(c => c && typeof c === 'object' && typeof c.name === 'string' && names.includes(characterName(c.name)) && typeof c.facePrompt === 'string' && c.facePrompt.trim().length >= 40 && c.facePrompt.length <= 400 && typeof c.bodyPrompt === 'string' && c.bodyPrompt.trim().length >= 40 && c.bodyPrompt.length <= 400 && (!c.aliases || Array.isArray(c.aliases) && c.aliases.every(a => typeof a === 'string'))) },
    );
    const byName = new Map(candidates.map(entry => [entry.name, entry]));
    const characters = result.characters.map(entry => {
      const known = byName.get(characterName(entry.name));
      return {
        name: known.name,
        mentions: known.mentions,
        aliases: (entry.aliases || []).map(value => characterName(value)).filter(Boolean).slice(0, 12),
        facePrompt: entry.facePrompt.trim(),
        bodyPrompt: entry.bodyPrompt.trim(),
      };
    });
    return { characters, candidates, source: 'ai' };
  } catch (error) {
    if (!isInvalidAiOutput(error)) throw error;
    return { characters: [], candidates, source: 'candidates-only', warning: { code: error.code, message: 'AI trả về danh sách nhân vật sai cấu trúc; không character sheet nào được tạo.' } };
  }
}

/**
 * How many sheets actually fit, given what the manifest already holds.
 *
 * Each sheet installs a face and a body image, so the arithmetic is in images, not characters.
 * Reported rather than enforced here: `installCharacterSheet` owns the ceiling check, and the
 * planner exists so the operator learns the number before any credits are spent.
 */
export async function planCharacterCast(paths, characters) {
  const manifest = await referenceManifest(paths);
  const used = manifest.images.length;
  const installedNames = new Set(manifest.images.filter(image => image.entity_type === 'CHARACTER' && image.entity_id).map(image => image.entity_id));
  let remaining = MAX_REFERENCE_IMAGES - used;
  return characters.map(entry => {
    // Regenerating a character replaces its two images, so it consumes no new budget.
    const already = installedNames.has(entry.name);
    const slots = already ? 0 : 2;
    const fits = already || slots <= remaining;
    if (fits) remaining -= slots;
    return { ...entry, alreadyInstalled: already, slots, fits };
  });
}

/**
 * Generate and install a sheet per planned character.
 *
 * Sequential and stop-on-first-failure: each sheet spends credits, and a ceiling rejection or a dead
 * session makes every later sheet fail the same way. Progress is reported per character so a
 * partial run is legible and resumable — a character already in the manifest is skipped, not paid
 * for twice.
 */
export async function generateCharacterCast(rootDir, paths, cast, { projectId, aliasesByName = {}, model = 'nano2', run, onProgress = () => {} } = {}) {
  const planned = await planCharacterCast(paths, cast);
  const generated = [];
  const skipped = [];
  for (const entry of planned) {
    if (entry.alreadyInstalled) { skipped.push({ name: entry.name, reason: 'ALREADY_INSTALLED' }); onProgress({ type: 'skipped', name: entry.name, reason: 'ALREADY_INSTALLED' }); continue; }
    if (!entry.fits) { skipped.push({ name: entry.name, reason: 'REFERENCE_LIMIT_EXCEEDED', slots: entry.slots }); onProgress({ type: 'skipped', name: entry.name, reason: 'REFERENCE_LIMIT_EXCEEDED' }); continue; }
    onProgress({ type: 'started', name: entry.name });
    const sheet = await createCharacterSheet(rootDir, {
      projectId, name: entry.name, facePrompt: entry.facePrompt, bodyPrompt: entry.bodyPrompt, model, run,
    });
    const installed = await installCharacterSheet(paths, sheet, { aliases: aliasesByName[entry.name] || entry.aliases || [] });
    generated.push({ name: entry.name, entityId: sheet.entityId, referenceIds: installed.map(image => image.id) });
    onProgress({ type: 'installed', name: entry.name, referenceIds: installed.map(image => image.id) });
  }
  return { generated, skipped };
}

/**
 * The narration a cast is drawn from: the authoritative script, falling back to the scene manifest
 * for a project whose script file has been replaced by an imported one.
 */
export async function narrationForCast(paths) {
  try {
    return await readFile(path.join(paths.input, 'script.txt'), 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    const manifest = await readJson(path.join(paths.artifacts, 'scenes', 'scene-manifest.json'), null);
    return (manifest?.scenes || []).map(scene => scene.narration).filter(Boolean).join('\n');
  }
}
