import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { atomicWriteJson, nowIso } from '../core/fs.mjs';
import { intelligencePlan, isInvalidAiOutput } from '../providers/intelligence.mjs';
import { MultiSourceResearchProvider } from '../providers/research-web.mjs';

function candidateClaims(text) {
  const sentences = text.match(/[^.!?…]+[.!?…]+|[^.!?…]+$/gu) || [];
  return sentences
    .map((sentence) => sentence.trim())
    .filter((sentence) => sentence.split(/\s+/u).length >= 4)
    .map((statement, index) => ({
      id: `claim-${String(index + 1).padStart(3, '0')}`,
      statement,
      sourceIds: [],
      conflictingSourceIds: [],
      confidence: null,
      status: 'UNVERIFIED',
      claimType: /\b\d{3,4}\b/u.test(statement) ? 'DATE_OR_CHRONOLOGY' : 'HISTORICAL_ASSERTION',
      importance: 'NORMAL',
    }));
}

export class ResearchAgent {
  constructor() {
    this.id = 'research';
    this.version = '3.0.0';
  }

  async run(context) {
    const inputPath = path.join(context.paths.input, 'script.txt');
    const text = await readFile(inputPath, 'utf8');
    const suppliedSources = Array.isArray(context.project.metadata?.sources)
      ? context.project.metadata.sources
      : [];
    const sources = suppliedSources.map((source, index) => ({
      id: source.id || `source-${String(index + 1).padStart(3, '0')}`,
      title: source.title || source.url || `User source ${index + 1}`,
      url: source.url || null,
      publisher: source.publisher || null,
      sourceType: source.sourceType || 'user-supplied',
      accessedAt: source.accessedAt || nowIso(),
      trustTier: 'D',
      claimedTrustTier: source.trustTier || null,
      independenceGroup: source.independenceGroup || source.publisher || source.url || `user-${index + 1}`,
      excerpt: source.excerpt || '',
      claimIds: Array.isArray(source.claimIds) ? source.claimIds : [],
    }));
    const output = {
      schemaVersion: 1,
      generatedAt: nowIso(),
      mode: 'local-evidence',
      note: sources.length
        ? 'Mỗi mệnh đề cần được gắn bằng chứng cụ thể trước khi có thể đánh dấu đã kiểm chứng.'
        : 'Chưa có nguồn nghiên cứu. Các mệnh đề lịch sử hiện được đánh dấu là chưa kiểm chứng.',
      sources,
      claims: candidateClaims(text),
    };
    if (context.providers?.ai) {
      try {
      const plan = await intelligencePlan({ ...context, script: text }, context.providers.ai);
      const extracted = await context.providers.ai.json('Extract atomic factual historical claims from the narration. Return {claims:[{statement:string,claimType?:"DATE_OR_CHRONOLOGY"|"PERSON"|"PLACE"|"CAUSE"|"EVENT"|"CONSEQUENCE"|"HISTORICAL_ASSERTION",importance?:"CRITICAL"|"HIGH"|"NORMAL",searchQueries?:string[]}]}. Split compound sentences into separately verifiable claims. Cover dates, identities, places, causes, chronology and consequences. Give at most two short search queries per claim, using Vietnamese and English when useful. Do not invent extra claims.', { narration: text }, { validate: v => Array.isArray(v.claims) && v.claims.length > 0 && v.claims.length <= 300 && v.claims.every(c => typeof c.statement === 'string' && c.statement.trim().length > 0 && (!c.searchQueries || Array.isArray(c.searchQueries) && c.searchQueries.length <= 2 && c.searchQueries.every(q => typeof q === 'string' && q.length <= 300))) });
      output.claims = extracted.claims.map((claim, index) => ({
        id: `claim-${String(index + 1).padStart(3, '0')}`, statement: claim.statement.trim(),
        sourceIds: [], conflictingSourceIds: [], claimType: claim.claimType || 'HISTORICAL_ASSERTION',
        importance: claim.importance || 'NORMAL', searchQueries: (claim.searchQueries || []).slice(0, 2), confidence: null, status: 'UNVERIFIED',
      }));
      const priority = { CRITICAL: 0, HIGH: 1, NORMAL: 2 };
      const searchItems = output.claims.toSorted((a, b) => (priority[a.importance] ?? 2) - (priority[b.importance] ?? 2)).flatMap(claim => (
        (claim.searchQueries.length ? claim.searchQueries : [claim.statement]).map(query => ({ claimId: claim.id, query: query.slice(0, 260) }))
      ));
      searchItems.push(...plan.researchQueries.slice(0, 5).map(query => ({ claimId: null, query })));
      searchItems.splice(36);
      const web = await new MultiSourceResearchProvider().search(searchItems.length ? searchItems : [{ query: context.project.title }], context.config.language);
      output.sources.push(...web.sources);
      output.mode = 'multi-source-evidence-and-ai';
      output.directorPlan = plan; output.researchProviders = web.providers; output.researchWarnings = web.warnings;
      output.note = 'Bằng chứng được thu thập theo từng mệnh đề từ nhiều tầng nguồn. Mọi kết luận đều phải vượt qua kiểm tra trích dẫn nguyên văn.';
      } catch (error) {
        if (!isInvalidAiOutput(error)) throw error;
        output.aiWarnings = [{ code: error.code, message: 'AI nghiên cứu trả sai cấu trúc; đã dùng bộ tách mệnh đề cục bộ.' }];
        output.note = 'AI nghiên cứu trả sai cấu trúc; các mệnh đề được tách cục bộ và giữ trạng thái chưa kiểm chứng.';
      }
    }
    const outputPath = path.join(context.paths.artifacts, 'research', 'research.json');
    await atomicWriteJson(outputPath, output);
    return { artifacts: [{ id: 'research.pack', kind: 'research-pack', path: outputPath }] };
  }
}
