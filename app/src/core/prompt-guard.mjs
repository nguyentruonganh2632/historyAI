import { sha256Object } from './fs.mjs';

export const PROMPT_GUARD_VERSION = '1.0.0';

const STRICT_MEDIA_CONFLICTS = [
  /\b(?:actual\s+)?photograph(?:ic|y)?\b/gi,
  /\bphoto-?realis(?:m|tic)\b/gi,
  /\blive[- ]action\b/gi,
  /\breal actors?\b/gi,
  /\bdocumentary footage\b/gi,
  /\brealistic skin(?: pores| texture)?\b/gi,
  /\bCGI realism\b/gi,
  /\bray[- ]traced materials?\b/gi,
];

function clean(value) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

function sanitizeSceneText(text, styleBible) {
  let value = clean(text);
  const removedConflicts = [];
  if (!styleBible.style_qa_required) return { text: value, removedConflicts };
  for (const pattern of STRICT_MEDIA_CONFLICTS) {
    value = value.replace(pattern, match => {
      removedConflicts.push(match);
      return styleBible.render_style;
    });
  }
  return { text: value, removedConflicts: [...new Set(removedConflicts.map(item => item.toLowerCase()))] };
}

export function guardVisualPrompt({ scene, draft, styleBible, referenceBlock = '', isVideo = false, sanitizeConflicts = false }) {
  const subject = clean(scene.primarySubject || scene.visual_subject || scene.visualIntent);
  const action = clean(scene.primaryAction || scene.visualIntent);
  const setting = clean(scene.setting || scene.location || styleBible.historical_period);
  const required = (scene.requiredElements || []).map(clean).filter(Boolean);
  const forbidden = [...new Set([
    ...(scene.forbiddenElements || []).map(clean),
    ...String(styleBible.forbidden_visual_media || '').split(',').map(clean),
  ].filter(Boolean))];
  const sanitized = sanitizeConflicts ? sanitizeSceneText(draft, styleBible) : { text: clean(draft), removedConflicts: [] };
  const mediumContract = styleBible.style_qa_required
    ? `Every visible pixel${isVideo ? ' in every frame' : ''} must use ${styleBible.render_style}. People, faces, skin, clothing, objects, architecture, sky, smoke, water, shadows and lighting must all share that same illustrated rendering technique.`
    : `Keep the complete scene in ${styleBible.render_style}.`;
  const text = [
    `[PROMPT GUARD ${PROMPT_GUARD_VERSION} · ${styleBible.style_qa_required ? 'STRICT' : 'STANDARD'}]`,
    `[PROJECT STYLE · ${styleBible.version}]`,
    `[IMMUTABLE MEDIUM] ${styleBible.style_lock}`,
    `[VISIBLE BEAT] SUBJECT: ${subject}. ACTION: ${action}. SETTING: ${setting}.`,
    required.length ? `[REQUIRED ON SCREEN] ${required.join('; ')}.` : '',
    referenceBlock,
    `[SCENE DESCRIPTION] ${sanitized.text}`,
    `[POSITIVE RENDER CONTRACT] ${mediumContract} Use one coherent palette, line treatment, character construction and material language. Keep the named subject and action clearly readable; do not replace them with a generic crowd, landscape, montage, symbol or mood shot.`,
    `[HARD EXCLUSIONS] ${forbidden.join('; ')}. No captions, logos, signatures, watermarks, interface elements or modern objects unless explicitly narrated.`,
    `[FINAL GATE] ${styleBible.style_lock} If any instruction conflicts with this medium, ignore the conflicting instruction and preserve the immutable medium, visible subject, visible action, setting and required on-screen elements.`,
  ].filter(Boolean).join(' ');
  const checks = {
    immutableMedium: text.includes(styleBible.style_lock),
    subjectLocked: Boolean(subject) && text.includes(subject),
    actionLocked: Boolean(action) && text.includes(action),
    settingLocked: Boolean(setting) && text.includes(setting),
    requiredElementsLocked: required.every(item => text.includes(item)),
    finalGatePresent: text.includes('[FINAL GATE]'),
  };
  const passed = Object.values(checks).every(Boolean);
  return {
    text,
    report: {
      version: PROMPT_GUARD_VERSION,
      mode: styleBible.style_qa_required ? 'STRICT_STYLE_AND_SEMANTIC' : 'SEMANTIC',
      passed,
      checks,
      removedConflicts: sanitized.removedConflicts,
      contractHash: sha256Object({ text, styleBibleVersion: styleBible.version, sceneId: scene.id }),
    },
  };
}
