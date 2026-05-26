function normalizeOpenAlexDoi(doiUrl = '') {
  return (doiUrl || '').replace(/^https?:\/\/doi.org\//i, '').trim().toLowerCase();
}

function hydrateFromOpenAlexWork(work = {}) {
  const doi = normalizeOpenAlexDoi(work?.ids?.doi || work?.doi || '');
  return {
    title: work.display_name || '',
    year: work.publication_year ? String(work.publication_year) : '',
    DOI: doi || '',
    url: work?.primary_location?.landing_page_url || ''
  };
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

module.exports = { normalizeOpenAlexDoi, hydrateFromOpenAlexWork, fetchOpenAlexMetadata };
