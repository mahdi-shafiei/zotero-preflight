// What a Zotero started in a disposable profile reports about itself: the profile it runs in and
// the data directory inside it. The drivers refuse to run unless these are the directories their
// environment names (assertDisposablePaths in plugin/modules/disposable-run.js), so a stand-in
// Zotero for a run that is meant to proceed must report them, as a real one always does.

/**
 * The `Zotero.Profile` and `Zotero.DataDirectory` of a Zotero running in `profileDir`, with its
 * data in `<profileDir>/zotero-data` -- the layout the launch scripts give every disposable run.
 *
 * @param {string} profileDir the disposable profile the run's environment names
 * @returns {{Profile: {dir: string}, DataDirectory: {dir: string}}} members to spread into a fake Zotero
 */
function runningIn(profileDir) {
  return { Profile: { dir: profileDir }, DataDirectory: { dir: `${profileDir}/zotero-data` } };
}

module.exports = { runningIn };
