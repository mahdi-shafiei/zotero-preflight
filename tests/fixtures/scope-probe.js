// Not a test file (node --test only collects *.test.js). This stands in for a plugin module so
// the harness can be checked against the scope split that Zotero's loadSubScript actually
// produces: top-level `this` is the load target, and `globalThis` is the plugin sandbox global,
// a different object. If these two ever collapse into one, a module that resolves its export
// target as `globalThis` passes under test and breaks in production -- which is exactly what
// shipped once already.
this.scopeProbe = {
  thisIsGlobalThis: this === globalThis,
  thisIsTarget: true,
  globalHasZotero: typeof globalThis.Zotero !== 'undefined',
  resolvedRootIsTarget: (typeof globalThis !== 'undefined' ? globalThis : this) === this
};
