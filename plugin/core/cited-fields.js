((root) => {

// The fields a reference or citation usually includes, per Zotero item type: what a merge keeps
// from a trashed record (core/duplicates.js droppedValues), filling the kept record's blanks and
// noting what it holds differently.
//
// The rule (scripts/cited-fields.js, which measures and derives this): a field or creator role is
// cited for a type when a majority of 17 citation styles print it, or when a majority of the
// citation standards that cover the type and could be read require it. The styles are Zotero's 15
// bundled ones (zotero/bundled-styles dff7452: APA, Chicago author-date, notes and shortened notes,
// MLA, Harvard Cite Them Right, Elsevier Harvard, IEEE, AMA, NLM, Nature, ACS, APSA, ASA, MHRA) and
// ISO 690 author-date and numeric (citation-style-language/styles aa3089d), rendered by Zotero
// 10.0.6's citeproc-js 1.4.61 over zotero-schema 70c3aa9, in the reference, its fallbacks and the
// first and later citation. The standards add a conference paper's conference name, software's
// version and a patent's assignee and country (the last two have no CSL mapping, so no style can
// print them). Not cited for any type: language, rights, library catalog, short title, ISSN, ISBN,
// call number.
//
// Fields are named as the type names them; baseFields gives the base field of those that have one,
// which is how a field the merge already carries under its base name (a book section's bookTitle is
// its publicationTitle) is told apart. tests/cited-fields.test.js derives this table again from
// tests/fixtures/cited-fields-measurement.json, so it cannot drift from its evidence.

const CITED_FIELDS = Object.freeze({
  artwork: Object.freeze({
    fields: Object.freeze(['title', 'artworkMedium', 'date', 'DOI', 'url', 'accessDate',
      'archive', 'archiveLocation']),
    baseFields: Object.freeze({ artworkMedium: 'medium' }),
    roles: Object.freeze(['artist'])
  }),
  audioRecording: Object.freeze({
    fields: Object.freeze(['title', 'audioRecordingFormat', 'seriesTitle', 'volume', 'label',
      'date', 'DOI', 'url', 'accessDate', 'archive', 'archiveLocation']),
    baseFields: Object.freeze({ audioRecordingFormat: 'medium', label: 'publisher' }),
    roles: Object.freeze(['performer'])
  }),
  bill: Object.freeze({
    fields: Object.freeze(['title', 'billNumber', 'code', 'codeVolume', 'codePages', 'date',
      'DOI', 'url', 'accessDate']),
    baseFields: Object.freeze({ billNumber: 'number', codeVolume: 'volume', codePages: 'pages' }),
    roles: Object.freeze(['sponsor'])
  }),
  blogPost: Object.freeze({
    fields: Object.freeze(['title', 'blogTitle', 'date', 'DOI', 'url', 'accessDate']),
    baseFields: Object.freeze({ blogTitle: 'publicationTitle' }),
    roles: Object.freeze(['author', 'translator'])
  }),
  book: Object.freeze({
    fields: Object.freeze(['title', 'series', 'seriesNumber', 'volume', 'edition', 'date',
      'publisher', 'place', 'DOI', 'url', 'accessDate', 'archive', 'archiveLocation']),
    baseFields: Object.freeze({ }),
    roles: Object.freeze(['author', 'editor'])
  }),
  bookSection: Object.freeze({
    fields: Object.freeze(['title', 'bookTitle', 'series', 'seriesNumber', 'volume', 'edition',
      'date', 'publisher', 'place', 'pages', 'DOI', 'url', 'accessDate', 'archive',
      'archiveLocation']),
    baseFields: Object.freeze({ bookTitle: 'publicationTitle' }),
    roles: Object.freeze(['author', 'editor', 'bookAuthor', 'translator'])
  }),
  case: Object.freeze({
    fields: Object.freeze(['caseName', 'dateDecided', 'reporter', 'reporterVolume', 'firstPage',
      'DOI', 'url', 'accessDate']),
    baseFields: Object.freeze({ caseName: 'title', dateDecided: 'date', reporterVolume: 'volume',
      firstPage: 'pages' }),
    roles: Object.freeze(['author'])
  }),
  computerProgram: Object.freeze({
    fields: Object.freeze(['title', 'seriesTitle', 'versionNumber', 'date', 'system', 'company',
      'place', 'programmingLanguage', 'url', 'accessDate', 'DOI', 'archive', 'archiveLocation']),
    baseFields: Object.freeze({ company: 'publisher' }),
    roles: Object.freeze(['programmer'])
  }),
  conferencePaper: Object.freeze({
    fields: Object.freeze(['title', 'proceedingsTitle', 'conferenceName', 'publisher', 'place',
      'date', 'volume', 'pages', 'series', 'DOI', 'url', 'accessDate', 'archive',
      'archiveLocation']),
    baseFields: Object.freeze({ proceedingsTitle: 'publicationTitle' }),
    roles: Object.freeze(['author', 'editor', 'translator'])
  }),
  dataset: Object.freeze({
    fields: Object.freeze(['title', 'identifier', 'type', 'date', 'repository',
      'repositoryLocation', 'format', 'DOI', 'url', 'accessDate', 'archive', 'archiveLocation']),
    baseFields: Object.freeze({ identifier: 'number', repository: 'publisher',
      repositoryLocation: 'place', format: 'medium' }),
    roles: Object.freeze(['author'])
  }),
  dictionaryEntry: Object.freeze({
    fields: Object.freeze(['title', 'dictionaryTitle', 'series', 'seriesNumber', 'volume',
      'edition', 'date', 'publisher', 'place', 'pages', 'DOI', 'url', 'accessDate', 'archive',
      'archiveLocation']),
    baseFields: Object.freeze({ dictionaryTitle: 'publicationTitle' }),
    roles: Object.freeze(['author', 'editor', 'translator'])
  }),
  document: Object.freeze({
    fields: Object.freeze(['title', 'type', 'date', 'publisher', 'place', 'DOI', 'url',
      'accessDate', 'archive', 'archiveLocation']),
    baseFields: Object.freeze({ }),
    roles: Object.freeze(['author', 'editor'])
  }),
  email: Object.freeze({
    fields: Object.freeze(['subject', 'date', 'DOI', 'url', 'accessDate']),
    baseFields: Object.freeze({ subject: 'title' }),
    roles: Object.freeze(['author'])
  }),
  encyclopediaArticle: Object.freeze({
    fields: Object.freeze(['title', 'encyclopediaTitle', 'series', 'seriesNumber', 'volume',
      'edition', 'date', 'publisher', 'place', 'pages', 'DOI', 'url', 'accessDate', 'archive',
      'archiveLocation']),
    baseFields: Object.freeze({ encyclopediaTitle: 'publicationTitle' }),
    roles: Object.freeze(['author', 'editor', 'translator'])
  }),
  film: Object.freeze({
    fields: Object.freeze(['title', 'distributor', 'place', 'date', 'videoRecordingFormat',
      'DOI', 'url', 'accessDate', 'archive', 'archiveLocation']),
    baseFields: Object.freeze({ distributor: 'publisher', videoRecordingFormat: 'medium' }),
    roles: Object.freeze(['director', 'translator'])
  }),
  forumPost: Object.freeze({
    fields: Object.freeze(['title', 'forumTitle', 'date', 'DOI', 'url', 'accessDate']),
    baseFields: Object.freeze({ forumTitle: 'publicationTitle' }),
    roles: Object.freeze(['author'])
  }),
  hearing: Object.freeze({
    fields: Object.freeze(['title', 'documentNumber', 'pages', 'date', 'DOI', 'url', 'accessDate']),
    baseFields: Object.freeze({ documentNumber: 'number' }),
    roles: Object.freeze([])
  }),
  instantMessage: Object.freeze({
    fields: Object.freeze(['title', 'date', 'DOI', 'url', 'accessDate']),
    baseFields: Object.freeze({ }),
    roles: Object.freeze(['author'])
  }),
  interview: Object.freeze({
    fields: Object.freeze(['title', 'interviewMedium', 'date', 'publisher', 'place', 'DOI',
      'url', 'accessDate', 'archive', 'archiveLocation']),
    baseFields: Object.freeze({ interviewMedium: 'medium' }),
    roles: Object.freeze(['interviewee'])
  }),
  journalArticle: Object.freeze({
    fields: Object.freeze(['title', 'publicationTitle', 'date', 'volume', 'issue', 'pages',
      'DOI', 'url', 'archive', 'archiveLocation']),
    baseFields: Object.freeze({ }),
    roles: Object.freeze(['author', 'translator'])
  }),
  letter: Object.freeze({
    fields: Object.freeze(['title', 'letterType', 'date', 'DOI', 'url', 'accessDate', 'archive',
      'archiveLocation']),
    baseFields: Object.freeze({ letterType: 'type' }),
    roles: Object.freeze(['author'])
  }),
  magazineArticle: Object.freeze({
    fields: Object.freeze(['title', 'publicationTitle', 'date', 'volume', 'issue', 'pages',
      'DOI', 'url', 'accessDate', 'archive', 'archiveLocation']),
    baseFields: Object.freeze({ }),
    roles: Object.freeze(['author', 'translator'])
  }),
  manuscript: Object.freeze({
    fields: Object.freeze(['title', 'manuscriptType', 'institution', 'place', 'date', 'DOI',
      'url', 'accessDate', 'archive', 'archiveLocation']),
    baseFields: Object.freeze({ manuscriptType: 'type', institution: 'publisher' }),
    roles: Object.freeze(['author'])
  }),
  map: Object.freeze({
    fields: Object.freeze(['title', 'mapType', 'seriesTitle', 'edition', 'publisher', 'place',
      'date', 'DOI', 'url', 'accessDate', 'archive', 'archiveLocation']),
    baseFields: Object.freeze({ mapType: 'type' }),
    roles: Object.freeze(['cartographer'])
  }),
  newspaperArticle: Object.freeze({
    fields: Object.freeze(['title', 'publicationTitle', 'place', 'date', 'edition', 'pages',
      'DOI', 'url', 'accessDate', 'archive', 'archiveLocation']),
    baseFields: Object.freeze({ }),
    roles: Object.freeze(['author', 'translator'])
  }),
  patent: Object.freeze({
    fields: Object.freeze(['title', 'country', 'assignee', 'patentNumber', 'issueDate', 'DOI',
      'url', 'accessDate']),
    baseFields: Object.freeze({ patentNumber: 'number', issueDate: 'date' }),
    roles: Object.freeze(['inventor'])
  }),
  podcast: Object.freeze({
    fields: Object.freeze(['title', 'seriesTitle', 'audioFileType', 'date', 'publisher', 'place',
      'DOI', 'url', 'accessDate']),
    baseFields: Object.freeze({ audioFileType: 'medium' }),
    roles: Object.freeze(['director', 'translator'])
  }),
  preprint: Object.freeze({
    fields: Object.freeze(['title', 'genre', 'repository', 'archiveID', 'place', 'date',
      'series', 'seriesNumber', 'DOI', 'url', 'accessDate', 'archive', 'archiveLocation']),
    baseFields: Object.freeze({ genre: 'type', repository: 'publisher', archiveID: 'number' }),
    roles: Object.freeze(['author', 'editor'])
  }),
  presentation: Object.freeze({
    fields: Object.freeze(['title', 'presentationType', 'date', 'meetingName', 'place', 'series',
      'sessionTitle', 'DOI', 'url', 'accessDate']),
    baseFields: Object.freeze({ presentationType: 'type', sessionTitle: 'publicationTitle' }),
    roles: Object.freeze(['presenter'])
  }),
  radioBroadcast: Object.freeze({
    fields: Object.freeze(['title', 'programTitle', 'audioRecordingFormat', 'network', 'place',
      'date', 'DOI', 'url', 'accessDate', 'archive', 'archiveLocation']),
    baseFields: Object.freeze({ programTitle: 'publicationTitle', audioRecordingFormat: 'medium',
      network: 'publisher' }),
    roles: Object.freeze(['creator', 'translator'])
  }),
  report: Object.freeze({
    fields: Object.freeze(['title', 'reportNumber', 'reportType', 'institution', 'place', 'date',
      'seriesTitle', 'seriesNumber', 'pages', 'DOI', 'url', 'accessDate', 'archive',
      'archiveLocation']),
    baseFields: Object.freeze({ reportNumber: 'number', reportType: 'type',
      institution: 'publisher' }),
    roles: Object.freeze(['author', 'editor'])
  }),
  standard: Object.freeze({
    fields: Object.freeze(['title', 'type', 'number', 'edition', 'date', 'publisher', 'place',
      'DOI', 'url', 'accessDate', 'archive', 'archiveLocation']),
    baseFields: Object.freeze({ }),
    roles: Object.freeze(['author', 'editor'])
  }),
  statute: Object.freeze({
    fields: Object.freeze(['nameOfAct', 'code', 'codeNumber', 'publicLawNumber', 'dateEnacted',
      'pages', 'DOI', 'url', 'accessDate']),
    baseFields: Object.freeze({ nameOfAct: 'title', publicLawNumber: 'number',
      dateEnacted: 'date' }),
    roles: Object.freeze(['author'])
  }),
  thesis: Object.freeze({
    fields: Object.freeze(['title', 'thesisType', 'university', 'place', 'date', 'DOI', 'url',
      'accessDate', 'archive', 'archiveLocation']),
    baseFields: Object.freeze({ thesisType: 'type', university: 'publisher' }),
    roles: Object.freeze(['author'])
  }),
  tvBroadcast: Object.freeze({
    fields: Object.freeze(['title', 'programTitle', 'videoRecordingFormat', 'network', 'place',
      'date', 'DOI', 'url', 'accessDate', 'archive', 'archiveLocation']),
    baseFields: Object.freeze({ programTitle: 'publicationTitle', videoRecordingFormat: 'medium',
      network: 'publisher' }),
    roles: Object.freeze(['director', 'translator'])
  }),
  videoRecording: Object.freeze({
    fields: Object.freeze(['title', 'videoRecordingFormat', 'seriesTitle', 'volume', 'studio',
      'date', 'DOI', 'url', 'accessDate', 'archive', 'archiveLocation']),
    baseFields: Object.freeze({ videoRecordingFormat: 'medium', studio: 'publisher' }),
    roles: Object.freeze(['creator'])
  }),
  webpage: Object.freeze({
    fields: Object.freeze(['title', 'websiteTitle', 'date', 'publisher', 'DOI', 'url',
      'accessDate']),
    baseFields: Object.freeze({ websiteTitle: 'publicationTitle' }),
    roles: Object.freeze(['author', 'translator'])
  })
});

const NONE = Object.freeze({
  fields: Object.freeze([]), baseFields: Object.freeze({ }), roles: Object.freeze([])
});

/**
 * The cited fields, their base fields and the cited creator roles of an item type.
 *
 * @param {string} itemType a Zotero item type name
 * @returns {{fields: string[], baseFields: Object<string, string>, roles: string[]}} nothing for a
 *   type the table does not hold
 */
function citedFieldsOf(itemType) {
  return CITED_FIELDS[itemType] || NONE;
}

const citedFieldsApi = { CITED_FIELDS, citedFieldsOf };

if (typeof module !== 'undefined' && module.exports) module.exports = citedFieldsApi;
// Extend the shared namespace in place, as every core file does: later files capture it at load.
root.PaperReconcilerCore = root.PaperReconcilerCore || {};
Object.assign(root.PaperReconcilerCore, citedFieldsApi);
// `this` is the object Zotero's loadSubScript was given (bootstrap passes PaperReconciler).
})(this);
