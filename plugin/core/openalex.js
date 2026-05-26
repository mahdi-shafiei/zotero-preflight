function normalizeOpenAlexDoi(doiUrl = '') {
  return (doiUrl || '').replace(/^https?:\/\/doi.org\//i, '').trim().toLowerCase();
}

function reconstructAbstract(abstractInvertedIndex = {}) {
  const tuples = [];
  for (const [word, positions] of Object.entries(abstractInvertedIndex || {})) {
    for (const p of positions || []) tuples.push([p, word]);
  }
  tuples.sort((a, b) => a[0] - b[0]);
  return tuples.map((x) => x[1]).join(' ').trim();
}

function hydrateCreatorsFromAuthorships(authorships = []) {
  return (authorships || [])
    .map((a) => a?.author?.display_name)
    .filter(Boolean);
}

function hydrateFromOpenAlexWork(work = {}) {
  const doi = normalizeOpenAlexDoi(work?.ids?.doi || work?.doi || '');
  const out = {
    title: work.display_name || '',
    year: work.publication_year ? String(work.publication_year) : '',
    DOI: doi || '',
    url: work?.primary_location?.landing_page_url || ''
  };
  const abstractNote = reconstructAbstract(work?.abstract_inverted_index || {});
  const creators = hydrateCreatorsFromAuthorships(work?.authorships || []);
  if (abstractNote) out.abstractNote = abstractNote;
  if (creators.length) out.creators = creators;
  return out;
}

async function fetchOpenAlexMetadata(doi, { fetchImpl = fetch, mailto } = {}) {
  const encodedDoi = encodeURIComponent(`https://doi.org/${doi}`);
  const mail = mailto ? `&mailto=${encodeURIComponent(mailto)}` : '';
  const res = await fetchImpl(`https://api.openalex.org/works?filter=doi:${encodedDoi}&per-page=1${mail}`);
  if (!res.ok) return null;
  const data = await res.json();
  const work = data?.results?.[0];
  if (!work) return null;
  const md = hydrateFromOpenAlexWork(work);
  if (!md.DOI) md.DOI = (doi || '').toLowerCase();
  return md;
}

module.exports = { normalizeOpenAlexDoi, reconstructAbstract, hydrateCreatorsFromAuthorships, hydrateFromOpenAlexWork, fetchOpenAlexMetadata };
