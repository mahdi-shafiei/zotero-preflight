const test = require('node:test');
const assert = require('node:assert/strict');

const { enrichMetadataFromResolvers, publishedDoiFromRegistries } = require('../plugin/core/arxiv');

// An open item: tier 2 had no supplier. The classifier would propose converting a preprint to
// its published type only with a registry's confirmation, and nothing ever supplied one, so all
// 1,111 preprint-beside-published groups reported instead.
//
// The confirmation exists in two places this plugin already talks to:
//
//   arXiv    the Atom entry's `arxiv:doi`, which is arXiv's own statement of where the paper was
//            published. core/arxiv.js:72 already parses it.
//   OpenAlex a work queried by the preprint's DOI comes back carrying the PUBLISHED doi, because
//            OpenAlex groups a preprint and its published version as one work.
//
// Neither is an inference, which is what makes them tier 2 rather than tier 3.
//
// The trap this has to avoid is the one the existing enrichment falls into by design: the
// enrichment fills blanks and never overrules the library, so a preprint that already carries
// `10.48550/arXiv…` KEEPS it and arXiv's published DOI is discarded -- exactly the case class A is
// made of. So the published DOI has to travel as its own value, never merged into the metadata.

const atom = (doi) => ({ title: 'A paper', year: '2016', abstractNote: '', arxivId: '1512.03385', DOI: doi });

// ------------------------------------------------------------------ the resolver

test('arXiv stating a published DOI is a confirmed linkage', async () => {
  const doi = await publishedDoiFromRegistries(
    { url: 'https://arxiv.org/abs/1512.03385', DOI: '10.48550/arXiv.1512.03385', extra: '' },
    { fetchArxiv: async () => atom('10.1109/CVPR.2016.90'), fetchOpenAlex: async () => null }
  );
  assert.equal(doi, '10.1109/cvpr.2016.90');
});

// The case the existing enrichment cannot serve, stated as its own test: the preprint already has
// a DOI, so mergeNonBlank would keep it and arXiv's answer would vanish.
test('the preprint keeping its own DOI does not hide the published one', async () => {
  const base = { url: 'https://arxiv.org/abs/1512.03385', DOI: '10.48550/arXiv.1512.03385', extra: '' };
  const resolvers = { fetchArxiv: async () => atom('10.1109/CVPR.2016.90'), fetchCrossref: async () => null, fetchOpenAlex: async () => null };

  const merged = await enrichMetadataFromResolvers(base, resolvers);
  // mergeNonBlank OVERWRITES with any non-blank incoming value rather than filling blanks
  // (core/common.js:6), so the merged metadata carries arXiv's DOI here. That is safe and was
  // measured rather than assumed: the enrichment is detection-only input, and the comparable
  // builder's own withEnrichment fills blanks only (core/openalex.js), so the library's DOI is
  // what actually decides a match. Nothing is ever written from this object.
  assert.equal(merged.DOI, '10.1109/CVPR.2016.90', 'the registry value wins in the merged metadata');
  assert.equal(
    merged.publishedDoi,
    '10.1109/cvpr.2016.90',
    'and the linkage travels as its own value, which is the point: a preprint that KEEPS its own '
    + 'DOI in the comparable would otherwise lose arXiv’s answer entirely'
  );
});

test('a preprint with no DOI at all still yields the published one', async () => {
  const doi = await publishedDoiFromRegistries(
    { url: 'https://arxiv.org/abs/1512.03385', DOI: '', extra: '' },
    { fetchArxiv: async () => atom('10.1109/CVPR.2016.90'), fetchOpenAlex: async () => null }
  );
  assert.equal(doi, '10.1109/cvpr.2016.90');
});

// arXiv mints its own DOI for every deposit, so `arxiv:doi` can echo it back. That is arXiv saying
// "this is the preprint", not "this is where it was published".
test('CONTROL: a preprint-registrar DOI is not a published DOI', async () => {
  for (const echoed of ['10.48550/arXiv.1512.03385', '10.1101/2023.03.15.532863', '10.2139/ssrn.1']) {
    const doi = await publishedDoiFromRegistries(
      { url: 'https://arxiv.org/abs/1512.03385', DOI: '', extra: '' },
      { fetchArxiv: async () => atom(echoed), fetchOpenAlex: async () => null }
    );
    assert.equal(doi, '', echoed);
  }
});

// The absence rule, inherited from core/arxiv.js:62 -- "absence here is not evidence that there is
// no published version". An empty answer must stay empty and never be cached as a negative.
test('CONTROL: no answer from either registry yields no linkage, not a denial', async () => {
  const doi = await publishedDoiFromRegistries(
    { url: 'https://arxiv.org/abs/1512.03385', DOI: '10.48550/arXiv.1512.03385', extra: '' },
    { fetchArxiv: async () => atom(''), fetchOpenAlex: async () => null }
  );
  assert.equal(doi, '');
});

test('OpenAlex answers when arXiv does not, because it holds both versions as one work', async () => {
  let asked = null;
  const doi = await publishedDoiFromRegistries(
    { url: 'https://arxiv.org/abs/2009.04544', DOI: '10.48550/arXiv.2009.04544', extra: '' },
    {
      fetchArxiv: async () => atom(''),
      fetchOpenAlex: async (queried) => { asked = queried; return { DOI: '10.1016/j.jcp.2022.111722', title: 'A paper' }; }
    }
  );
  assert.equal(asked, '10.48550/arxiv.2009.04544', 'asked with the preprint DOI it has, normalized');
  assert.equal(doi, '10.1016/j.jcp.2022.111722');
});

// OpenAlex returns the work it was asked about, so a work whose DOI IS the queried one says only
// "I know this preprint" -- not that it was published anywhere.
test('CONTROL: OpenAlex echoing the queried DOI is not a linkage', async () => {
  const doi = await publishedDoiFromRegistries(
    { url: 'https://arxiv.org/abs/2009.04544', DOI: '10.48550/arXiv.2009.04544', extra: '' },
    { fetchArxiv: async () => atom(''), fetchOpenAlex: async () => ({ DOI: '10.48550/arxiv.2009.04544' }) }
  );
  assert.equal(doi, '');
});

test('CONTROL: arXiv is preferred over OpenAlex, and OpenAlex is not asked when arXiv answered', async () => {
  let openAlexCalls = 0;
  const doi = await publishedDoiFromRegistries(
    { url: 'https://arxiv.org/abs/1512.03385', DOI: '', extra: '' },
    {
      fetchArxiv: async () => atom('10.1109/CVPR.2016.90'),
      fetchOpenAlex: async () => { openAlexCalls += 1; return { DOI: '10.9999/other' }; }
    }
  );
  assert.equal(doi, '10.1109/cvpr.2016.90', "arXiv's own statement about its own deposit wins");
  assert.equal(openAlexCalls, 0, 'and a second registry is not asked for an answer already had');
});

// An item that is not a preprint at all must cost no request: the whole selection runs through
// this, and the library is mostly not preprints.
test('CONTROL: a record from no preprint server asks neither registry', async () => {
  let calls = 0;
  const doi = await publishedDoiFromRegistries(
    { url: 'https://www.nature.com/articles/s41586', DOI: '10.1038/s41586', extra: '' },
    { fetchArxiv: async () => { calls += 1; return null; }, fetchOpenAlex: async () => { calls += 1; return null; } }
  );
  assert.equal(doi, '');
  assert.equal(calls, 0, 'no preprint context, no lookup');
});

// A resolver that throws is unavailability, not absence -- reading it as absence is the trap. It must not become "there
// is no published version", and it must not fail the command either.
test('a registry that throws yields no linkage and does not propagate', async () => {
  const doi = await publishedDoiFromRegistries(
    { url: 'https://arxiv.org/abs/1512.03385', DOI: '', extra: '' },
    {
      fetchArxiv: async () => { throw new Error('export.arxiv.org unavailable: HTTP 429'); },
      fetchOpenAlex: async () => { throw new Error('api.openalex.org unavailable: HTTP 429'); }
    }
  );
  assert.equal(doi, '');
});

// ------------------------------------------------------------------ nothing existing may shift

test('CONTROL: the merged metadata is unchanged for every case the old tests cover', async () => {
  // The existing suite's own case: base and arXiv agree apart from case, so this is the same DOI
  // either way and says nothing about which side wins.
  const withOwnDoi = await enrichMetadataFromResolvers(
    { url: 'https://arxiv.org/abs/0704.0001', DOI: '10.1103/physrevd.76.013009', extra: '' },
    { fetchArxiv: async () => atom('10.1103/PhysRevD.76.013009'), fetchCrossref: async () => null, fetchOpenAlex: async () => null }
  );
  assert.equal(withOwnDoi.DOI.toLowerCase(), '10.1103/physrevd.76.013009');
  // And it IS a confirmed linkage, even though the item already holds that DOI: arXiv is stating
  // where its deposit was published, which is a fact about publication rather than a restatement
  // of what the library happens to contain.
  assert.equal(withOwnDoi.publishedDoi, '10.1103/physrevd.76.013009');

  const blank = await enrichMetadataFromResolvers(
    { url: 'https://arxiv.org/abs/0704.0001', DOI: '', extra: '' },
    { fetchArxiv: async () => atom('10.1103/PhysRevD.76.013009'), fetchCrossref: async () => null, fetchOpenAlex: async () => null }
  );
  assert.equal(blank.DOI.toLowerCase(), '10.1103/physrevd.76.013009', 'a blank is still filled');

  const nothing = await enrichMetadataFromResolvers(
    { url: 'https://arxiv.org/abs/1512.03385', DOI: '', extra: '' },
    { fetchArxiv: async () => atom(''), fetchCrossref: async () => null, fetchOpenAlex: async () => null }
  );
  assert.equal(nothing.DOI, '', 'and nothing may read this as "no published version exists"');
  assert.equal(nothing.publishedDoi, '', 'including the new field');
});

// ------------------------------------------------------------------ the shape the data takes

// An earlier measurement found that a class-A group only forms when the two records SHARE an identifier -- core,
// like Zotero, refuses to group a pair whose DOIs conflict. So the preprint in such a group is
// usually already carrying the published DOI, and that is exactly when arXiv's `arxiv:doi`
// confirms it. A rule that required the stated DOI to DIFFER from the item's own yielded nothing
// for the common case, which the fixtures above could not reveal.
test('a preprint already carrying the published DOI is still a confirmed linkage', async () => {
  const doi = await publishedDoiFromRegistries(
    { url: 'https://arxiv.org/abs/2009.04544', DOI: '10.1016/j.jcp.2022.111722', extra: '' },
    {
      fetchArxiv: async () => ({ title: 'A', year: '2022', arxivId: '2009.04544', DOI: '10.1016/j.jcp.2022.111722' }),
      fetchOpenAlex: async () => null
    }
  );
  assert.equal(doi, '10.1016/j.jcp.2022.111722', "arXiv is stating where it was published, not echoing a query");
});

// OpenAlex is different in kind: we hand it a DOI, so getting one back says nothing by itself.
// It is therefore only worth asking when what we would ask with is a preprint's own identifier.
test('CONTROL: OpenAlex is not asked when the DOI in hand is already a published one', async () => {
  let calls = 0;
  const doi = await publishedDoiFromRegistries(
    { url: 'https://arxiv.org/abs/2009.04544', DOI: '10.1016/j.jcp.2022.111722', extra: '' },
    {
      fetchArxiv: async () => ({ DOI: '' }),
      fetchOpenAlex: async () => { calls += 1; return { DOI: '10.9999/other' }; }
    }
  );
  assert.equal(calls, 0, 'there is no preprint identifier to link from');
  assert.equal(doi, '');
});
