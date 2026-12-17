#!/usr/bin/env node
// Which Zotero fields are cited: the fields a reference or citation usually includes, per item type.
//
//   node scripts/cited-fields.js measure --schema <schema.json> --citeproc <citeproc.js> \
//     --locale <locales-en-US.xml> --out <measurement.json> <style.csl>...
//   node scripts/cited-fields.js derive <measurement.json>
//
// measure fills every field of each citable type with a unique marker, converts it to CSL JSON as
// Zotero's own itemToCSLJSON does (zotero/utilities 1dd38e27, utilities_item.js:51-240, over the
// schema's csl mappings), and renders it with the given citeproc-js through each style, after the
// event -> event-title rewrite Zotero applies to every style (xpcom/style.js:914-943, at :858 in
// 10.0.6). A field counts for a style when its marker is in the bibliography entry, in a fallback
// (a printed field removed and the entry rendered again, two levels deep: the URL without the DOI,
// the access date without both) or in the first or a later citation. Creator roles other than the
// primary are tried one at a time, since all of them at once make an article a review.
//
// derive applies the rule: a field or role is cited for a type when a majority of the styles
// print it, or when a majority of the citation standards that cover the type and could be read
// require it (STANDARDS_REQUIRED below). plugin/core/cited-fields.js holds the result, and
// tests/cited-fields.test.js derives it again from tests/fixtures/cited-fields-measurement.json.

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SKIP_TYPES = new Set(['attachment', 'note', 'annotation']);
// A key for tools, never an element of a reference.
const NOT_CITED = new Set(['citationKey']);
// itemToCSLJSON reads `place` as the event's place for these (utilities_item.js:85-99).
const EVENT_PLACE_TYPES = new Set(['audioRecording', 'presentation', 'videoRecording']);

// Required by a majority of the standards that cover the type and could be read, while a minority
// of the styles prints them (two have no CSL mapping, so no style can). Sources: ANSI/NISO
// Z39.29-2005 (R2010) sections 4.2.3.2 and 4.2.7, the IEEE Reference Guide V 3.28.2025 sections
// II.C, II.L and II.O, NLM's formatted samples #25 and #28, FORCE11 Software Citation Principles
// Table 2, Cite Them Right (Newcastle 2025 sheet), ISO 690:2021 as read through ČSN ISO 690:2022
// (citace.com) and MLA's patent guidance.
const STANDARDS_REQUIRED = Object.freeze({
  conferencePaper: Object.freeze({ conferenceName: 'NISO, NLM, IEEE and Cite Them Right; ISO when not in the title' }),
  computerProgram: Object.freeze({ versionNumber: 'NISO, NLM, IEEE and FORCE11; APA and DataCite if applicable' }),
  patent: Object.freeze({ assignee: 'ISO, NISO, NLM and MLA', country: 'ISO, NISO, NLM and IEEE' })
});

// ---------------------------------------------------------------------------------------------
// measure

function loadCiteproc(file) {
  const sandbox = { console };
  vm.createContext(sandbox);
  vm.runInContext(`${fs.readFileSync(file, 'utf8')}\nthis.CSL = CSL;`, sandbox);
  return sandbox.CSL;
}

function eventToEventTitle(xml) {
  if (/variable="[^"]*event-title/.test(xml)) return xml;
  return xml.replace(/variable="([^"]*)"/g, (all, value) => `variable="${value.replace(/(^| )event(?= |$)/g, '$1event-title')}"`);
}

// Five letters, fixed length, no digits: no marker is inside another or inside a year.
function markerOf(index) {
  const letter = (n) => String.fromCharCode(97 + (n % 26));
  return `Zq${letter(Math.floor(index / 676))}${letter(Math.floor(index / 26))}${letter(index)}`;
}

function seedItem(type, dateBases) {
  const fields = {};
  const markers = {};
  let index = 0;
  let year = 1901;
  for (const { field, baseField } of type.fields) {
    if (NOT_CITED.has(field)) continue;
    const isDate = dateBases.has(baseField || field);
    fields[field] = isDate ? `${year}-03-05` : markerOf(index++);
    markers[field] = isDate ? String(year++) : fields[field];
  }
  const creators = type.creatorTypes.map(({ creatorType }) => {
    const marker = markerOf(index++);
    markers[`creator:${creatorType}`] = marker;
    return { creatorType, lastName: marker };
  });
  const primary = type.creatorTypes.find((entry) => entry.primary)?.creatorType;
  return { itemType: type.itemType, fields, creators, markers, primary };
}

function fieldOfType(type, field) {
  if (type.fields.some((entry) => entry.field === field)) return field;
  return type.fields.find((entry) => entry.baseField === field)?.field || null;
}

function textMappings(itemType, mappings) {
  const entries = Object.entries(mappings).filter(([variable]) => variable !== 'shortTitle');
  if (!EVENT_PLACE_TYPES.has(itemType)) return entries;
  return entries
    .filter(([variable]) => variable !== 'publisher-place')
    .map(([variable, fields]) => [variable, variable === 'event-place' ? ['place'] : fields]);
}

function firstHeld(fields, type, item, dropped) {
  for (const name of fields) {
    const wanted = name === 'versionNumber' && !fieldOfType(type, name) ? 'version' : name;
    const actual = fieldOfType(type, wanted);
    if (actual && !dropped.has(actual) && item.fields[actual] !== undefined) return item.fields[actual];
  }
  return undefined;
}

function cslNames(item, mappings, dropped) {
  const names = {};
  for (const creator of item.creators) {
    const role = `creator:${creator.creatorType}`;
    const variable = mappings[creator.creatorType] || (creator.creatorType === item.primary ? 'author' : null);
    if (!variable || dropped.has(role)) continue;
    (names[variable] = names[variable] || []).push({ family: creator.lastName, given: 'Ann' });
  }
  return names;
}

function cslDates(type, item, mappings, dropped) {
  const dates = {};
  for (const [variable, base] of Object.entries(mappings)) {
    const actual = fieldOfType(type, base);
    if (!actual || dropped.has(actual) || item.fields[actual] === undefined) continue;
    dates[variable] = { 'date-parts': [item.fields[actual].split('-').map(Number)] };
  }
  return dates;
}

function toCsl(context, type, item, dropped) {
  const { csl } = context.schema;
  const record = { id: 'item', type: context.cslTypeOf[item.itemType] };
  for (const [variable, fields] of textMappings(item.itemType, csl.fields.text)) {
    const value = firstHeld(fields, type, item, dropped);
    if (value !== undefined) record[variable] = value;
  }
  return { ...record, ...cslNames(item, csl.names, dropped), ...cslDates(type, item, csl.fields.date, dropped) };
}

function engineFor(context, style, record) {
  const sys = { retrieveLocale: () => context.locale, retrieveItem: () => record };
  return new context.CSL.Engine(sys, style, 'en-US');
}

const plainText = (html) => html.replace(/<[^>]+>/g, '');

function bibliography(context, style, record) {
  const engine = engineFor(context, style, record);
  engine.updateItems(['item']);
  return plainText(engine.makeBibliography()[1].join(''));
}

function citations(context, style, record) {
  const engine = engineFor(context, style, record);
  const cite = (id, noteIndex) => ({ citationID: id, citationItems: [{ id: 'item' }], properties: { noteIndex } });
  const [, first] = engine.processCitationCluster(cite('c1', 1), [], []);
  const [, later] = engine.processCitationCluster(cite('c2', 2), [['c1', 1]], []);
  return plainText([...first, ...later].map((entry) => entry[1]).join(' '));
}

function printed(text, item) {
  const lower = text.toLowerCase();
  return Object.keys(item.markers).filter((key) => lower.includes(item.markers[key].toLowerCase()));
}

const otherRoles = (item) => item.creators.filter((c) => c.creatorType !== item.primary).map((c) => `creator:${c.creatorType}`);

function printedWithout(context, style, type, item, dropped) {
  return printed(bibliography(context, style, toCsl(context, type, item, dropped)), item);
}

// Fields printed only once another is gone, two levels deep.
function fallbacks(context, style, type, item, direct) {
  const base = otherRoles(item);
  const found = new Set();
  for (const first of direct) {
    const once = printedWithout(context, style, type, item, new Set([...base, first])).filter((key) => !direct.includes(key));
    for (const second of once) {
      found.add(second);
      const twice = printedWithout(context, style, type, item, new Set([...base, first, second]));
      for (const key of twice) if (!direct.includes(key)) found.add(key);
    }
  }
  return [...found];
}

function rolesPrinted(context, style, type, item) {
  const roles = otherRoles(item);
  return roles.filter((role) => printedWithout(context, style, type, item, new Set(roles.filter((other) => other !== role))).includes(role));
}

function measureType(context, style, type) {
  const item = seedItem(type, context.dateBases);
  const base = new Set(otherRoles(item));
  const direct = printedWithout(context, style, type, item, base);
  const inCitation = printed(citations(context, style, toCsl(context, type, item, base)), item);
  const found = new Set([...direct, ...fallbacks(context, style, type, item, direct), ...rolesPrinted(context, style, type, item), ...inCitation]);
  return { direct, found };
}

function emptyCounts(type) {
  const fields = type.fields.filter((entry) => !NOT_CITED.has(entry.field))
    .map(({ field, baseField }) => ({ field, ...(baseField ? { baseField } : {}), direct: 0, styles: 0 }));
  const roles = type.creatorTypes.map(({ creatorType, primary }) => ({ role: creatorType, ...(primary ? { primary: true } : {}), styles: 0 }));
  return { fields, roles };
}

function count(counts, { direct, found }) {
  for (const entry of counts.fields) {
    if (direct.includes(entry.field)) entry.direct += 1;
    if (found.has(entry.field)) entry.styles += 1;
  }
  for (const entry of counts.roles) if (found.has(`creator:${entry.role}`)) entry.styles += 1;
}

function measurementContext({ schema, citeproc, locale }) {
  const parsed = JSON.parse(fs.readFileSync(schema, 'utf8'));
  const cslTypeOf = {};
  for (const [cslType, itemTypes] of Object.entries(parsed.csl.types)) for (const itemType of itemTypes) cslTypeOf[itemType] = cslType;
  return {
    schema: parsed, cslTypeOf, CSL: loadCiteproc(citeproc), locale: fs.readFileSync(locale, 'utf8'),
    dateBases: new Set(Object.values(parsed.csl.fields.date))
  };
}

/**
 * Render every citable type through every style and count, per field and role, the styles that
 * print it.
 *
 * @param {{schema: string, citeproc: string, locale: string}} sources Zotero's schema.json, its
 *   citeproc.js and the CSL en-US locale, as file paths
 * @param {string[]} styleFiles the .csl files to render with
 * @returns {object} the measurement: style names and, per item type, the counts
 */
function measure(sources, styleFiles) {
  const context = measurementContext(sources);
  const itemTypes = context.schema.itemTypes.filter((type) => !SKIP_TYPES.has(type.itemType));
  const types = Object.fromEntries(itemTypes.map((type) => [type.itemType, emptyCounts(type)]));
  for (const file of styleFiles) {
    const style = eventToEventTitle(fs.readFileSync(file, 'utf8'));
    for (const type of itemTypes) count(types[type.itemType], measureType(context, style, type));
  }
  return { styles: styleFiles.map((file) => path.basename(file, '.csl')), types };
}

// ---------------------------------------------------------------------------------------------
// derive

function derivedType(counts, majority, required) {
  const cited = (entry) => entry.styles >= majority || Boolean(required[entry.field]);
  const fields = counts.fields.filter(cited);
  const baseFields = Object.fromEntries(fields.filter((entry) => entry.baseField).map((entry) => [entry.field, entry.baseField]));
  return {
    fields: fields.map((entry) => entry.field),
    baseFields,
    roles: counts.roles.filter((entry) => entry.styles >= majority).map((entry) => entry.role)
  };
}

/**
 * The cited fields and creator roles of each item type, by the rule: printed by a majority of the
 * measured styles, or required by a majority of the standards that cover the type.
 *
 * @param {object} measurement measure's result
 * @returns {Object<string, {fields: string[], baseFields: Object<string, string>, roles: string[]}>}
 */
function deriveCitedFields(measurement) {
  const majority = Math.floor(measurement.styles.length / 2) + 1;
  const result = {};
  for (const [itemType, counts] of Object.entries(measurement.types)) {
    const required = STANDARDS_REQUIRED[itemType] || {};
    for (const field of Object.keys(required)) {
      if (!counts.fields.some((entry) => entry.field === field)) throw new Error(`${itemType} has no field ${field}`);
    }
    result[itemType] = derivedType(counts, majority, required);
  }
  return result;
}

function argumentsOf(argv) {
  const options = {};
  const rest = [];
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index].startsWith('--')) options[argv[index].slice(2)] = argv[++index];
    else rest.push(argv[index]);
  }
  return { options, rest };
}

function main(argv) {
  const [command, ...remaining] = argv;
  const { options, rest } = argumentsOf(remaining);
  if (command === 'measure') {
    const measurement = measure(options, rest);
    fs.writeFileSync(options.out, `${JSON.stringify(measurement, null, 1)}\n`);
    return;
  }
  if (command === 'derive') {
    console.log(JSON.stringify(deriveCitedFields(JSON.parse(fs.readFileSync(rest[0], 'utf8'))), null, 2));
    return;
  }
  throw new Error('usage: cited-fields.js measure --schema <file> --citeproc <file> --locale <file> --out <file> <style.csl>... | derive <measurement.json>');
}

if (require.main === module) main(process.argv.slice(2));

module.exports = { measure, deriveCitedFields, STANDARDS_REQUIRED };
