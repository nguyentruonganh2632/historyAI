import { createHash } from 'node:crypto';
import { nowIso } from '../core/fs.mjs';

function compactText(value = '') {
  return String(value).replace(/<[^>]+>/gu, ' ').replace(/&(?:nbsp|#160);/giu, ' ')
    .replace(/&amp;/giu, '&').replace(/&lt;/giu, '<').replace(/&gt;/giu, '>')
    .replace(/&quot;/giu, '"').replace(/\s+/gu, ' ').trim();
}

function requestItems(items) {
  return items.slice(0, 36).map(item => typeof item === 'string'
    ? { query: item, claimId: null }
    : { query: String(item.query || ''), claimId: item.claimId || null }).filter(item => item.query);
}

function shortHash(value) { return createHash('sha256').update(String(value)).digest('hex').slice(0, 16); }

async function fetchJson(url) {
  const response = await fetch(url, { headers: { 'user-agent': 'HistoryAI/0.3 (local documentary evidence research)' }, signal: AbortSignal.timeout(25_000), redirect: 'error' });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

export class WikimediaResearchProvider {
  constructor({ project = 'wikipedia', trustTier = 'C', sourceType = 'encyclopedia-secondary' } = {}) {
    this.project = project; this.trustTier = trustTier; this.sourceType = sourceType; this.id = project;
  }

  async search(items, language = 'en-US') {
    const lang = language.startsWith('vi') ? 'vi' : 'en';
    const sources = []; const seen = new Map();
    for (const item of requestItems(items)) {
      const url = new URL(`https://${lang}.${this.project}.org/w/api.php`);
      url.search = new URLSearchParams({ action: 'query', format: 'json', generator: 'search', gsrsearch: item.query, gsrlimit: '1', prop: 'extracts|info|revisions', rvprop: 'ids', explaintext: '1', exchars: '8000', inprop: 'url', origin: '*' }).toString();
      const data = await fetchJson(url);
      for (const page of Object.values(data.query?.pages || {})) {
        if (!page.extract) continue;
        const id = `${this.project}-${lang}-${page.pageid}`;
        if (seen.has(id)) {
          const existing = seen.get(id);
          if (item.claimId && !existing.claimIds.includes(item.claimId)) existing.claimIds.push(item.claimId);
          continue;
        }
        const source = {
          id, title: page.title, url: `${page.fullurl}?oldid=${page.revisions?.[0]?.revid || ''}`,
          publisher: this.project === 'wikisource' ? 'Wikisource' : 'Wikipedia', sourceType: this.sourceType,
          trustTier: this.trustTier, independenceGroup: `${this.project}:${lang}:${page.pageid}`,
          excerpt: compactText(page.extract).slice(0, 8000), accessedAt: nowIso(),
          claimIds: item.claimId ? [item.claimId] : [], query: item.query,
        };
        seen.set(id, source); sources.push(source);
      }
    }
    return sources;
  }
}

export class WikipediaResearchProvider extends WikimediaResearchProvider {
  constructor() { super({ project: 'wikipedia', trustTier: 'C', sourceType: 'encyclopedia-secondary' }); }
}

export class WikisourceResearchProvider extends WikimediaResearchProvider {
  constructor() { super({ project: 'wikisource', trustTier: 'A', sourceType: 'primary-source-repository' }); }
}

export class CrossrefResearchProvider {
  constructor() { this.id = 'crossref'; }

  async search(items) {
    const sources = []; const seen = new Map();
    for (const item of requestItems(items)) {
      const url = new URL('https://api.crossref.org/works');
      url.search = new URLSearchParams({ 'query.bibliographic': item.query, rows: '2', select: 'DOI,title,author,published,container-title,publisher,URL,abstract,type,score' }).toString();
      const data = await fetchJson(url);
      for (const work of data.message?.items || []) {
        const excerpt = compactText(work.abstract || '');
        if (excerpt.length < 80) continue;
        const doi = String(work.DOI || '').toLowerCase();
        const id = `crossref-${shortHash(doi || work.URL || JSON.stringify(work.title))}`;
        if (seen.has(id)) {
          const existing = seen.get(id);
          if (item.claimId && !existing.claimIds.includes(item.claimId)) existing.claimIds.push(item.claimId);
          continue;
        }
        const source = {
          id, title: work.title?.[0] || doi, url: work.URL || (doi ? `https://doi.org/${doi}` : null),
          publisher: work.publisher || work['container-title']?.[0] || 'Crossref member',
          authors: (work.author || []).slice(0, 8).map(author => [author.given, author.family].filter(Boolean).join(' ')),
          publishedYear: work.published?.['date-parts']?.[0]?.[0] || null,
          sourceType: 'scholarly-metadata-abstract', trustTier: 'B',
          independenceGroup: doi ? `doi:${doi}` : `work:${id}`, excerpt: excerpt.slice(0, 8000),
          accessedAt: nowIso(), claimIds: item.claimId ? [item.claimId] : [], query: item.query,
        };
        seen.set(id, source); sources.push(source);
      }
    }
    return sources;
  }
}

export class MultiSourceResearchProvider {
  constructor(providers = [new WikipediaResearchProvider(), new WikisourceResearchProvider(), new CrossrefResearchProvider()]) { this.providers = providers; }

  async search(items, language) {
    const results = await Promise.allSettled(this.providers.map(provider => provider.search(items, language)));
    return {
      sources: results.flatMap(result => result.status === 'fulfilled' ? result.value : []),
      warnings: results.flatMap((result, index) => result.status === 'rejected' ? [`${this.providers[index].id}: ${result.reason?.message || 'unavailable'}`] : []),
      providers: this.providers.map(provider => provider.id),
    };
  }
}
