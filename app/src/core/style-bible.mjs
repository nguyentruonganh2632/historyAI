import path from 'node:path';
import { atomicWriteJson, readJson, sha256Object } from './fs.mjs';

export const STYLE_BIBLE_SCHEMA_VERSION = 2;

const STYLE_PROFILES = Object.freeze({
  '2d-animation': {
    render: 'hand-drawn flat 2D cel animation with clean outlines, simplified illustrated anatomy, painted backgrounds and controlled two-tone cel shading',
    lock: 'STRICT 2D ANIMATION ONLY IN EVERY FRAME. All people, faces, skin, clothing, aircraft, buildings, smoke and lighting must be visibly drawn illustrations with consistent outlines and flat cel shading.',
    forbidden: 'live action, real actors, photography, photorealism, realistic skin pores, photographic faces, documentary footage, CGI realism, 3D rendering, ray-traced materials',
    qa: true,
  },
  '3d-animation': {
    render: 'stylized 3D animated feature-film rendering with deliberately simplified characters, sculpted shapes and coherent non-photographic materials',
    lock: 'STRICT STYLIZED 3D ANIMATION ONLY IN EVERY FRAME. Characters and environments must remain unmistakably animated and non-photographic.',
    forbidden: 'live action, real actors, photography, photorealistic humans, realistic skin pores, documentary footage, flat 2D drawing',
    qa: true,
  },
  anime: {
    render: 'hand-drawn Japanese anime with clean line art, graphic facial construction, cel shading and painted backgrounds',
    lock: 'STRICT HAND-DRAWN ANIME ONLY IN EVERY FRAME. Preserve anime line art, facial design and cel shading throughout the shot.',
    forbidden: 'live action, photography, photorealistic humans, realistic skin pores, documentary footage, 3D CGI realism',
    qa: true,
  },
  'watercolor-illustration': {
    render: 'hand-painted watercolor illustration with visible paper texture, translucent pigment edges and simplified illustrated people',
    lock: 'STRICT WATERCOLOR ILLUSTRATION ONLY IN EVERY FRAME. Every subject must retain visible watercolor pigment and paper texture.',
    forbidden: 'live action, photography, photorealism, real actors, 3D rendering, glossy CGI materials',
    qa: true,
  },
  'storybook-illustration': {
    render: 'hand-drawn historical storybook illustration with consistent ink shapes, painted texture and simplified illustrated anatomy',
    lock: 'STRICT STORYBOOK ILLUSTRATION ONLY IN EVERY FRAME. All people and environments must remain visibly illustrated.',
    forbidden: 'live action, photography, photorealistic people, documentary footage, 3D CGI realism',
    qa: true,
  },
  'cinematic-documentary': {
    render: 'cinematic historical documentary realism with natural human proportions, physically plausible materials and restrained film lighting',
    lock: 'CINEMATIC HISTORICAL DOCUMENTARY REALISM. Keep the visual medium consistent across every frame.',
    forbidden: 'cartoon style, anime, flat cel shading, plastic toy-like characters, fantasy costumes',
    qa: false,
  },
});

function styleProfile(visualStyle) {
  return STYLE_PROFILES[visualStyle] || (/animation|anime|illustration|watercolor|storybook/i.test(visualStyle)
    ? STYLE_PROFILES['2d-animation'] : STYLE_PROFILES['cinematic-documentary']);
}

export function defaultStyleBible(project = {}) {
  const visualStyle = project.metadata?.visualStyle || 'cinematic-documentary';
  const profile = styleProfile(visualStyle);
  const bible = {
    schemaVersion: STYLE_BIBLE_SCHEMA_VERSION,
    visual_style: visualStyle,
    render_style: profile.render,
    style_lock: profile.lock,
    forbidden_visual_media: profile.forbidden,
    style_qa_required: profile.qa,
    palette: 'muted warm historical palette with restrained natural colors',
    lighting: 'soft cinematic daylight with historically plausible practical light',
    line_quality: 'clean consistent shapes and controlled detail',
    texture: 'subtle handcrafted historical texture',
    historical_period: project.metadata?.era || 'follow the documented period of each narrated scene',
    camera_language: 'clean documentary compositions, varied medium and wide shots, subtle cinematic depth',
    aspect_ratio: '16:9',
    text_policy: 'no generated text, captions, logos, signatures, or watermarks inside media',
    violence_level: 'documentary restraint; no gratuitous gore',
    environment_style: 'historically plausible architecture, materials, vegetation, weather, and geography',
  };
  return { ...bible, version: sha256Object(bible).slice(0, 16) };
}

export function styleBiblePath(paths) {
  return path.join(paths.input, 'style-bible.json');
}

export async function loadStyleBible(paths, project) {
  const fallback = defaultStyleBible(project);
  const stored = await readJson(styleBiblePath(paths), null);
  const bible = stored ? {
    ...fallback, ...stored,
    schemaVersion: STYLE_BIBLE_SCHEMA_VERSION,
    visual_style: fallback.visual_style,
    render_style: fallback.render_style,
    style_lock: fallback.style_lock,
    forbidden_visual_media: fallback.forbidden_visual_media,
    style_qa_required: fallback.style_qa_required,
  } : fallback;
  const identity = { ...bible }; delete identity.version;
  bible.version = sha256Object(identity).slice(0, 16);
  if (!stored || stored.version !== bible.version) await atomicWriteJson(styleBiblePath(paths), bible);
  return bible;
}

export function stylePromptPrefix(bible) {
  return [
    `[PROJECT STYLE · ${bible.version}]`,
    `[NON-NEGOTIABLE VISUAL MEDIUM] ${bible.style_lock}`,
    `FORBIDDEN VISUAL MEDIA: ${bible.forbidden_visual_media}.`,
    `Visual style: ${bible.visual_style}; render style: ${bible.render_style}.`,
    `Palette: ${bible.palette}. Lighting: ${bible.lighting}.`,
    `Line and texture: ${bible.line_quality}; ${bible.texture}.`,
    `Camera language: ${bible.camera_language}. Environment: ${bible.environment_style}.`,
    `Aspect ratio: ${bible.aspect_ratio}. Text policy: ${bible.text_policy}. Violence: ${bible.violence_level}.`,
  ].join(' ');
}
