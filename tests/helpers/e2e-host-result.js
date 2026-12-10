'use strict';

const { E2E_LEG_NAMES } = require('../../plugin/modules/e2e-driver');

/**
 * An e2e result in the shape runDisposableE2E writes, from a host in which every leg ran in full
 * and the preview leg passed: each leg's section says whether it ran, and the readings only a host
 * can make sit in its outcome. One fixture for every test of legsNotRun and the script, so none of
 * them can pass on a shape the driver does not write; "every section reports `ran` itself" in
 * tests/e2e-driver.test.js holds the driver to the same shape.
 *
 * @param {object} [changes] sections to replace, by leg name
 * @returns {object} the result
 */
function hostResult(changes = {}) {
  const sections = Object.fromEntries(E2E_LEG_NAMES.map((leg) => [leg, {
    ran: true,
    outcome: { scanRan: true, datesReadable: true, schemaAvailable: true, undo: { ran: true } }
  }]));
  sections.previewDialog.assessment = { ok: true, failures: [] };
  return { ok: true, ...sections, ...changes };
}

module.exports = { hostResult };
