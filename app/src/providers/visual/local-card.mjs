import sharp from 'sharp';
import { ensureDir, nowIso } from '../../core/fs.mjs';
import { escapeXml, wrapText } from '../../core/text.mjs';
import path from 'node:path';

const PALETTES = [
  ['#151c2d', '#8b4a30', '#e6b86a'],
  ['#10252b', '#315b53', '#dbc48d'],
  ['#24182b', '#70405c', '#d9a56f'],
  ['#172033', '#3f587c', '#d7c39b'],
];

export class LocalCardVisualProvider {
  constructor(config = {}) {
    this.id = 'local-card';
    this.kind = 'immediate';
    this.config = config;
  }

  async generate({ scene, prompt, outputPath, attempt = 1 }) {
    await ensureDir(path.dirname(outputPath));
    const width = this.config.width || 1280;
    const height = this.config.height || 720;
    const palette = PALETTES[(scene.index + attempt - 1) % PALETTES.length];
    const lines = wrapText(scene.narrationExcerpt, 46, 5);
    const lineSvg = lines.map((line, index) => (
      `<text x="96" y="${290 + index * 62}" font-family="Segoe UI, Arial" font-size="38" fill="#f7efd9">${escapeXml(line)}</text>`
    )).join('');
    const svg = `
      <svg width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" xmlns="http://www.w3.org/2000/svg">
        <defs>
          <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
            <stop offset="0" stop-color="${palette[0]}"/>
            <stop offset="0.62" stop-color="${palette[1]}"/>
            <stop offset="1" stop-color="#080b12"/>
          </linearGradient>
          <radialGradient id="sun"><stop offset="0" stop-color="${palette[2]}" stop-opacity=".75"/><stop offset="1" stop-color="${palette[2]}" stop-opacity="0"/></radialGradient>
          <filter id="grain"><feTurbulence type="fractalNoise" baseFrequency=".55" numOctaves="3"/><feColorMatrix values="1 0 0 0 0  0 1 0 0 0  0 0 1 0 0  0 0 0 .09 0"/></filter>
        </defs>
        <rect width="${width}" height="${height}" fill="url(#bg)"/>
        <circle cx="${width - 210}" cy="160" r="260" fill="url(#sun)"/>
        <path d="M0 ${height - 150} Q 240 ${height - 260}, 480 ${height - 145} T 960 ${height - 170} T ${width} ${height - 130} V${height}H0Z" fill="#070a10" opacity=".66"/>
        <rect width="${width}" height="${height}" filter="url(#grain)" opacity=".55"/>
        <text x="96" y="92" font-family="Segoe UI, Arial" font-size="18" letter-spacing="4" fill="${palette[2]}">HISTORYAI · LOCAL TEST VISUAL</text>
        <text x="96" y="174" font-family="Georgia, serif" font-size="58" font-weight="700" fill="#fff8e8">SCENE ${String(scene.index + 1).padStart(2, '0')}</text>
        <line x1="96" y1="210" x2="540" y2="210" stroke="${palette[2]}" stroke-width="3"/>
        ${lineSvg}
        <text x="96" y="${height - 55}" font-family="Segoe UI, Arial" font-size="16" fill="#e8dcc4" opacity=".78">NOT GOOGLE FLOW OUTPUT · ${escapeXml(nowIso().slice(0, 10))}</text>
      </svg>`;
    await sharp(Buffer.from(svg)).png({ compressionLevel: 9 }).toFile(outputPath);
    return { outputPath, provider: this.id, remoteJobId: null, promptDigest: prompt.promptHash };
  }
}
