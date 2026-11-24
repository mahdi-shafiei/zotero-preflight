// Behaviour for the preferences pane.
//
// Published on `window` rather than kept in this file's own scope, because a pane's scripts are
// loaded into a `Cu.Sandbox` BEFORE the pane's markup is parsed and inserted (Zotero 10's
// preferences.js `_loadPane`: scripts, then stylesheets, then `getContentsFromURL(pane.src)`).
// Two consequences shape everything here:
//
//   * no element exists at load time, so nothing may be looked up until `init()` runs;
//   * the markup's `onload`/`oncommand` attributes are compiled in the WINDOW scope, not this
//     sandbox, which is why Zotero's own panes call window-scope objects
//     (`onload="Zotero_Preferences.General.init()"`). The name is namespaced for the same reason
//     Zotero asks pane ids to be: one Settings window holds every plugin's pane at once.
//
// Everything below is defensive on purpose. No automated leg opens the Settings window -- the node
// tests parse markup and the host legs never navigate here -- so a mistake has to degrade to a pane
// with no hints rather than to a pane that throws.

((root) => {
  'use strict';

  // The order Zotero's own scorer adds them in, so the summary reads the way the code runs.
  const SIGNALS = Object.freeze([
    { key: 'doi', label: 'DOI' },
    { key: 'arxivId', label: 'arXiv ID' },
    { key: 'title', label: 'Title' },
    { key: 'year', label: 'Year' },
    { key: 'abstract', label: 'Abstract' }
  ]);

  const numeric = (value) => {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : 0;
  };

  /**
   * Which smallest sets of matching signals reach the threshold.
   *
   * `similarityScore` adds one weight per matching signal and compares the sum to the threshold, so
   * this is that arithmetic and nothing else. Only MINIMAL sets are reported: a set whose subset
   * already qualifies tells the reader nothing, and listing all 31 would tell them less than none.
   *
   * @param {object} weights by signal key
   * @param {number} threshold
   * @returns {{everyPairQualifies: boolean, nothingQualifies: boolean, combinations: {keys: string[], score: number}[]}}
   */
  function minimalQualifyingCombinations(weights = {}, threshold = 0) {
    const limit = numeric(threshold);
    // A threshold of zero is reached by matching nothing at all, which is a statement about every
    // pair rather than an empty list of combinations.
    if (limit <= 0) return { everyPairQualifies: true, nothingQualifies: false, combinations: [] };

    const keys = SIGNALS.map((signal) => signal.key).filter((key) => numeric(weights[key]) > 0);
    const qualifying = [];
    for (let mask = 1; mask < (1 << keys.length); mask++) {
      const chosen = keys.filter((_, index) => mask & (1 << index));
      const score = chosen.reduce((total, key) => total + numeric(weights[key]), 0);
      if (score >= limit) qualifying.push({ keys: chosen, score, mask });
    }
    const minimal = qualifying.filter(
      (entry) => !qualifying.some((other) => other.mask !== entry.mask && (other.mask & entry.mask) === other.mask)
    );
    minimal.sort(
      (a, b) => a.keys.length - b.keys.length || b.score - a.score || a.keys.join().localeCompare(b.keys.join())
    );
    return {
      everyPairQualifies: false,
      nothingQualifies: minimal.length === 0,
      combinations: minimal.map(({ keys: chosen, score }) => ({ keys: chosen, score }))
    };
  }

  /** The same thing as one sentence, for the pane. */
  function summarizeScoreRoutes(weights = {}, threshold = 0) {
    const { everyPairQualifies, nothingQualifies, combinations } = minimalQualifyingCombinations(weights, threshold);
    if (everyPairQualifies) return 'At a threshold of 0, every pair reaches it whatever they share.';
    if (nothingQualifies) {
      return 'No combination of these weights reaches the threshold, so the score alone will never offer a pair.';
    }
    const labels = Object.fromEntries(SIGNALS.map((signal) => [signal.key, signal.label]));
    const parts = combinations.map(
      ({ keys, score }) => `${keys.map((key) => labels[key]).join(' + ')} (${score})`
    );
    return `Smallest matches that reach ${numeric(threshold)}: ${parts.join(' · ')}.`;
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { SIGNALS, minimalQualifyingCombinations, summarizeScoreRoutes };
    return;
  }

  root.PaperReconcilerPreferences = {
    SCORE_INPUTS: Object.freeze({
      doi: 'paper-reconciler-weight-doi',
      arxivId: 'paper-reconciler-weight-arxiv',
      title: 'paper-reconciler-weight-title',
      year: 'paper-reconciler-weight-year',
      abstract: 'paper-reconciler-weight-abstract'
    }),

    init() {
      try {
        const root_ = document.getElementById('paper-reconciler-preferences');
        if (!root_) return;
        this.wireExplainToggles(root_);
        this.wireRestoreButtons(root_);
        this.wireScoreSummary(root_);
        this.showDefaults(root_);
      } catch (error) {
        this.log(error);
      }
    },

    /** One toggle per section, revealing that section's hints. Not a preference: nothing reads it. */
    wireExplainToggles(root_) {
      for (const toggle of root_.querySelectorAll('[data-pr-explain]')) {
        const section = toggle.closest('groupbox') || root_;
        const apply = () => section.setAttribute('data-pr-explaining', toggle.checked ? 'true' : 'false');
        toggle.addEventListener('command', apply);
        toggle.addEventListener('change', apply);
        apply();
      }
    },

    /**
     * Restore by clearing the user value, which reveals the default branch underneath -- the branch
     * Zotero populated from this plugin's own prefs.js (`Zotero.Plugins` setDefaultPrefs). Nothing
     * here knows what any default IS, so there is no second copy of them to drift.
     *
     * Each bound input registers its own pref observer, so the fields update themselves.
     */
    wireRestoreButtons(root_) {
      for (const button of root_.querySelectorAll('[data-pr-restore]')) {
        button.addEventListener('command', () => this.restore(button.getAttribute('data-pr-restore')));
        button.addEventListener('click', () => this.restore(button.getAttribute('data-pr-restore')));
      }
    },

    restore(names) {
      try {
        for (const name of `${names || ''}`.split(/\s+/).filter(Boolean)) {
          Zotero.Prefs.clear(`extensions.paperReconciler.${name}`, true);
        }
      } catch (error) {
        this.log(error);
      }
    },

    wireScoreSummary(root_) {
      const target = root_.querySelector('#paper-reconciler-score-routes');
      if (!target) return;
      const threshold = root_.querySelector('#paper-reconciler-duplicate-threshold');
      const inputs = Object.entries(this.SCORE_INPUTS)
        .map(([key, id]) => [key, root_.querySelector(`#${id}`)])
        .filter(([, element]) => element);
      if (!threshold || !inputs.length) return;

      const render = () => {
        const weights = Object.fromEntries(inputs.map(([key, element]) => [key, element.value]));
        target.textContent = summarizeScoreRoutes(weights, threshold.value);
      };
      for (const [, element] of [...inputs, ['threshold', threshold]]) {
        element.addEventListener('input', render);
        element.addEventListener('change', render);
        element.addEventListener('syncfrompreference', render);
      }
      render();
    },

    /** The default each field would return to, read from the branch rather than written here. */
    showDefaults(root_) {
      const branch = this.defaultBranch();
      if (!branch) return;
      for (const slot of root_.querySelectorAll('[data-pr-default]')) {
        const name = slot.getAttribute('data-pr-default');
        const value = this.defaultValue(branch, `extensions.paperReconciler.${name}`);
        if (value !== null) slot.textContent = `default ${value}`;
      }
    },

    defaultBranch() {
      try {
        return Services.prefs.getDefaultBranch('');
      } catch (error) {
        this.log(error);
        return null;
      }
    },

    defaultValue(branch, name) {
      try {
        switch (branch.getPrefType(name)) {
          case branch.PREF_INT: return String(branch.getIntPref(name));
          case branch.PREF_BOOL: return branch.getBoolPref(name) ? 'on' : 'off';
          case branch.PREF_STRING: return branch.getStringPref(name) || 'empty';
          default: return null;
        }
      } catch (error) {
        return null;
      }
    },

    log(error) {
      try {
        Zotero.debug(`Paper Reconciler preferences pane: ${error}`);
      } catch (ignored) {
        // The pane is cosmetic; never let reporting a fault become one.
      }
    }
  };
})(typeof window !== 'undefined' ? window : globalThis);
