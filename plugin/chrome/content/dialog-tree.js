// The tree-and-detail layout shared by the plugin's two dialogs: the repair-plan preview and the
// progress window. Each loads this with <script src> before its own script, so both build their
// rows, section headers and counts one way, and dialog-tree.css styles both.
var PaperReconcilerDialogTree = {
  // A XUL element with its attributes set. `text` becomes a label's value, or any other element's
  // text content, which is what lets a description wrap where a label would crop.
  node(tag, attributes = {}, text = null) {
    const element = document.createXULElement(tag);
    for (const [name, value] of Object.entries(attributes)) {
      if (value !== undefined && value !== null) element.setAttribute(name, value);
    }
    if (text !== null) {
      if (tag === 'label') element.setAttribute('value', text);
      else element.textContent = text;
    }
    return element;
  },

  clear(element) {
    while (element.firstChild) element.removeChild(element.firstChild);
  },

  count(n) {
    return Number(n || 0).toLocaleString('en-US');
  },

  // Zotero 10's checkbox draws itself with light-DOM children (image.checkbox-check and
  // hbox.checkbox-label-box), so a click on one has the inner image as its target. Asking
  // `localName === 'checkbox'` of the target never matched, and the tick was lost.
  startedOnTick(event) {
    return Boolean(event?.target?.closest?.('checkbox'));
  },

  // A section's header row: a twisty, its title and its count. A click toggles it.
  sectionRow({ id, title, count, open, onToggle }) {
    const header = this.node('hbox', { class: 'pr-section', align: 'center', 'data-section-id': id });
    header.appendChild(this.node('label', { class: 'pr-twisty' }, open ? '▾' : '▸'));
    header.appendChild(this.node('label', { class: 'pr-section-title', flex: '1' }, title));
    header.appendChild(this.node('label', { class: 'pr-count' }, this.count(count)));
    header.addEventListener('click', () => onToggle(id));
    return header;
  }
};
