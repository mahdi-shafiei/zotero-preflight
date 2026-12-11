// Zotero's Undo and Redo, reduced to what the e2e driver's Undo readings rely on, so the order of
// those readings can be measured in node. Sources, Zotero 10.0.10's xpcom/undoHistory.js:
// - undo() takes the newest entry off the undo stack, applies its old values and pushes it onto the
//   redo stack; redo() does the reverse. Each resolves true when it applied an entry and false when
//   its stack is empty.
// - getUndoAction() describes the entry undo() would take next, or null on an empty stack.
//
// `entries` are oldest first; each is { action, undo(), redo() }, the two functions standing for
// the old and new values Zotero would write back.

/**
 * A fake Zotero.UndoHistory over the given entries, all already on the undo stack.
 *
 * @param {{ action: string, undo: Function, redo: Function }[]} entries oldest first
 * @returns {object} getUndoAction, undo and redo, as Zotero.UndoHistory offers them
 */
function fakeUndoHistory(entries) {
  const undoStack = [...entries];
  const redoStack = [];
  const move = (from, to, apply) => {
    const entry = from.pop();
    if (!entry) return false;
    apply(entry);
    to.push(entry);
    return true;
  };
  return {
    getUndoAction: () => {
      const entry = undoStack[undoStack.length - 1];
      return entry ? { action: entry.action, actionArgs: null } : null;
    },
    undo: async () => move(undoStack, redoStack, (entry) => entry.undo()),
    redo: async () => move(redoStack, undoStack, (entry) => entry.redo())
  };
}

module.exports = { fakeUndoHistory };
