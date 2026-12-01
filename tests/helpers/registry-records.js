// A registrar's record of one public paper, and scan snapshots of it, shared by the tests of what a
// merge does with a registrar's answer. Public metadata only.

const DOI = '10.1038/s41586-021-03819-2';
const TITLE = 'Highly accurate protein structure prediction with AlphaFold';
const CLEAN_AUTHORS = [
  { creatorType: 'author', firstName: 'John', lastName: 'Jumper' },
  { creatorType: 'author', firstName: 'Richard', lastName: 'Evans' },
  { creatorType: 'author', firstName: 'Alexander', lastName: 'Pritzel' }
];
// The garbled shape a PDF import leaves: the first surname alone, then each surname with the NEXT
// person's initial, then a trailing initial.
const GARBLED_AUTHORS = [
  { creatorType: 'author', name: 'Jumper' },
  { creatorType: 'author', firstName: 'R.', lastName: 'Evans' },
  { creatorType: 'author', firstName: 'A.', lastName: 'Pritzel' },
  { creatorType: 'author', name: 'J.' }
];

const REGISTERED = Object.freeze({
  source: 'Crossref', type: 'journal-article', DOI, title: TITLE, creators: CLEAN_AUTHORS,
  date: '2021-07-15', publicationTitle: 'Nature', volume: '596', issue: '7873', pages: '583-589'
});

function snapshot(key, fields) {
  return {
    key, id: key.charCodeAt(0) * 100 + key.charCodeAt(1), libraryID: 1, itemType: 'journalArticle', deleted: false,
    title: TITLE, url: '', DOI, date: '2021', publicationTitle: '', venueField: 'publicationTitle', abstractNote: '',
    extra: '', citationKey: '', tags: [], collections: [], attachments: [], arxivId: '', creators: CLEAN_AUTHORS,
    dateAdded: '2024-05-01 10:00:00', ...fields
  };
}

function resolver(records = [REGISTERED], { unchecked = [] } = {}) {
  const asked = [];
  const resolve = async (dois) => {
    asked.push([...dois]);
    return { records: new Map(records.map((record) => [record.DOI, record])), unchecked: new Set(unchecked) };
  };
  return { asked, resolve };
}

module.exports = { DOI, TITLE, CLEAN_AUTHORS, GARBLED_AUTHORS, REGISTERED, snapshot, resolver };
