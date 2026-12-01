const test = require('node:test');
const assert = require('node:assert/strict');

const { lookupRegistryRecords, REGISTRY_BATCH_SIZE } = require('../plugin/modules/registry-lookup');

// A fake of the two services, answering as they answered on 2026-11-30: Crossref's
// works?filter=doi:a,doi:b with `message.items`, DataCite's dois?query=doi:"a" OR doi:"b" with
// `data`. Each answers only for the DOIs it holds, which is how a DOI reaches the second service.
function services({ crossref = new Set(), datacite = new Set(), failCrossref = false } = {}) {
  const requests = [];
  const fetchImpl = async (url) => {
    requests.push(url);
    const parsed = new URL(url);
    if (parsed.hostname === 'api.crossref.org') {
      if (failCrossref) return { ok: false, status: 503, json: async () => ({}), text: async () => '' };
      const asked = parsed.searchParams.get('filter').split(',').map((part) => part.replace(/^doi:/, ''));
      const items = asked.filter((doi) => crossref.has(doi)).map((doi) => ({ DOI: doi, title: [`Crossref ${doi}`], author: [] }));
      return { ok: true, status: 200, json: async () => ({ message: { items } }) };
    }
    const asked = [...parsed.searchParams.get('query').matchAll(/doi:"([^"]+)"/g)].map((match) => match[1]);
    const data = asked.filter((doi) => datacite.has(doi)).map((doi) => ({ id: doi, attributes: { doi, titles: [{ title: `DataCite ${doi}` }], creators: [] } }));
    return { ok: true, status: 200, json: async () => ({ data }) };
  };
  return { requests, fetchImpl };
}

const pauses = () => {
  const slept = [];
  return { slept, sleep: async (ms) => { slept.push(ms); } };
};

test('DOIs are asked of Crossref in batches, and only the rest of DataCite', async () => {
  const crossrefDois = Array.from({ length: REGISTRY_BATCH_SIZE + 5 }, (_, i) => `10.1000/c${i}`);
  const { requests, fetchImpl } = services({ crossref: new Set(crossrefDois), datacite: new Set(['10.48550/arxiv.2406.10391']) });
  const { sleep } = pauses();
  const { records, unchecked } = await lookupRegistryRecords([...crossrefDois, '10.48550/arxiv.2406.10391'], { fetchImpl, sleep });

  assert.equal(requests.filter((url) => url.includes('api.crossref.org')).length, 2);
  assert.equal(requests.filter((url) => url.includes('api.datacite.org')).length, 1);
  assert.ok(requests.find((url) => url.includes('api.datacite.org')).includes(encodeURIComponent('doi:"10.48550/arxiv.2406.10391"')));
  assert.equal(records.size, REGISTRY_BATCH_SIZE + 6);
  assert.equal(records.get('10.1000/c3').source, 'Crossref');
  assert.equal(records.get('10.48550/arxiv.2406.10391').source, 'DataCite');
  assert.deepEqual([...unchecked], []);
});

test('requests are spaced a second apart, one at a time', async () => {
  const { fetchImpl } = services({ crossref: new Set(['10.1000/a']) });
  const { slept, sleep } = pauses();
  await lookupRegistryRecords(['10.1000/a', '10.1000/b'], { fetchImpl, sleep });
  assert.deepEqual(slept, [1000]);
});

test('a DOI neither service holds is absent, not unchecked', async () => {
  const { fetchImpl } = services();
  const { records, unchecked } = await lookupRegistryRecords(['10.1000/nowhere'], { fetchImpl, sleep: async () => {} });
  assert.equal(records.size, 0);
  assert.deepEqual([...unchecked], []);
});

test('a service that cannot be reached leaves its DOIs unchecked, never absent', async () => {
  const { fetchImpl } = services({ failCrossref: true, datacite: new Set(['10.1000/a']) });
  const { records, unchecked } = await lookupRegistryRecords(['10.1000/a', '10.1000/b'], { fetchImpl, sleep: async () => {}, retries: 0 });
  // DataCite is not asked about a DOI whose Crossref answer never came: "not at Crossref" is
  // what sends a DOI to DataCite, and that was never established.
  assert.equal(records.size, 0);
  assert.deepEqual([...unchecked].sort(), ['10.1000/a', '10.1000/b']);
});

test('each DOI is asked once, however often and in whatever case it was given', async () => {
  const { requests, fetchImpl } = services({ crossref: new Set(['10.1000/a']) });
  await lookupRegistryRecords(['10.1000/A', '10.1000/a', ''], { fetchImpl, sleep: async () => {} });
  const filter = new URL(requests[0]).searchParams.get('filter');
  assert.equal(filter, 'doi:10.1000/a');
});
