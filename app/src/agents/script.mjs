import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { atomicWriteFile, atomicWriteJson, readJson } from '../core/fs.mjs';
import { cleanNarration, tokenizeWithOffsets } from '../core/text.mjs';
import { ValidationError } from '../core/errors.mjs';
import { isInvalidAiOutput } from '../providers/intelligence.mjs';

export class ScriptAgent {
  constructor() {
    this.id = 'script';
    this.version = '2.0.0';
  }

  async run(context) {
    const input = cleanNarration(await readFile(path.join(context.paths.input, 'script.txt'), 'utf8'));
    const words = tokenizeWithOffsets(input);
    if (words.length < 12) {
      throw new ValidationError('Kịch bản quá ngắn để tạo video. Hãy nhập ít nhất 12 từ.', {
        code: 'SCRIPT_TOO_SHORT', details: { wordCount: words.length },
      });
    }
    const factCheck = await readJson(path.join(context.paths.artifacts, 'research', 'fact-check.json'));
    const narrationPath = path.join(context.paths.artifacts, 'scripts', 'narration.txt');
    const packagePath = path.join(context.paths.artifacts, 'scripts', 'script-package.json');
    let editorialReview = null;
    if (context.providers?.ai) {
      try {
        editorialReview = await context.providers.ai.json('Act as Script worker. Review the supplied narration for clarity, pacing, chronology and conflicts in fact-check results. Return {summary:string,suggestions:[{original:string,suggested:string,reason:string}]}. Do not introduce new historical claims. Suggestions require user review; the input narration remains authoritative.', { narration: input, facts: factCheck }, { validate: v => typeof v.summary === 'string' && Array.isArray(v.suggestions) && v.suggestions.every(s => ['original','suggested','reason'].every(k => typeof s[k] === 'string')) });
      } catch (error) {
        if (!isInvalidAiOutput(error)) throw error;
        editorialReview = { summary: 'AI biên tập trả sai cấu trúc; lời đọc gốc được giữ nguyên.', suggestions: [], fallback: true, errorCode: error.code };
      }
    }
    await atomicWriteFile(narrationPath, `${input}\n`);
    await atomicWriteJson(packagePath, {
      schemaVersion: 1,
      text: input,
      language: context.config.language,
      wordCount: words.length,
      estimatedDurationMs: Math.round((words.length / 142) * 60_000),
      factCheckStatus: factCheck.productionReady ? 'ready' : 'contains-unverified-claims',
      editorialReview,
      claimIds: factCheck.claims.map((claim) => claim.id),
      revisionLog: [{ revision: 1, action: 'Normalized whitespace from user-supplied narration.' }],
    });
    return {
      artifacts: [
        { id: 'script.narration', kind: 'narration-text', path: narrationPath },
        { id: 'script.package', kind: 'script-package', path: packagePath },
      ],
    };
  }
}
