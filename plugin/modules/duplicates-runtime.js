((root) => {
const core = typeof require === 'function' && typeof module !== 'undefined' && module.exports
  ? require('../core/duplicates')
  : root.PaperReconcilerCore;
const { MERGE_UPDATE_FIELDS, itemRefKey } = core;
const MERGE_UPDATE_FIELD_SET = new Set(MERGE_UPDATE_FIELDS);

function assertRuntime(runtime) {
  if (typeof runtime?.runTx !== 'function') throw new Error('applyMergePlans requires runTx');
  if (typeof runtime?.getItemByRef !== 'function') throw new Error('applyMergePlans requires getItemByRef');
}

function assertSafeUpdateFields(updates = {}) {
  for (const field of Object.keys(updates)) {
    if (!MERGE_UPDATE_FIELD_SET.has(field)) throw new Error(`unsafe merge field: ${field}`);
  }
}

function assertRegularTopLevelItem(item, ref, role) {
  if (!item) throw new Error(`${role} not found: ${itemRefKey(ref)}`);
  if (item.deleted) throw new Error(`${role} is already deleted: ${itemRefKey(ref)}`);
  if (typeof item.isRegularItem === 'function' && !item.isRegularItem()) {
    throw new Error(`${role} must be a regular top-level item: ${itemRefKey(ref)}`);
  }
  if (typeof item.isTopLevelItem === 'function' && !item.isTopLevelItem()) {
    throw new Error(`${role} must be a regular top-level item: ${itemRefKey(ref)}`);
  }
}

function assertDistinctRefs(survivorRef, mergeRefs = []) {
  const survivorKey = itemRefKey(survivorRef);
  for (const ref of mergeRefs) {
    if (itemRefKey(ref) === survivorKey) throw new Error('merge plan requires distinct survivor and duplicate items');
  }
}

async function saveInsideTransaction(item) {
  if (typeof item.save !== 'function') throw new Error(`item ${item.key} does not expose save()`);
  await item.save();
}

function collectChildItemIDs(item) {
  const attachmentIDs = typeof item.getAttachments === 'function' ? item.getAttachments() : [];
  const noteIDs = typeof item.getNotes === 'function' ? item.getNotes() : [];
  return [...new Set([...(attachmentIDs || []), ...(noteIDs || [])])];
}

async function getChildItems(item, runtime) {
  const childIDs = collectChildItemIDs(item);
  if (!childIDs.length) return [];
  if (typeof runtime.getItemByID !== 'function') {
    throw new Error('applyMergePlans requires getItemByID to preserve duplicate child items');
  }
  const children = [];
  for (const id of childIDs) {
    const child = await runtime.getItemByID(id);
    if (!child) throw new Error(`duplicate child item not found: ${id}`);
    children.push(child);
  }
  return children;
}

async function reparentDuplicateChildren(duplicates, survivor, runtime) {
  if (survivor.id === undefined || survivor.id === null) {
    for (const duplicate of duplicates) {
      if (collectChildItemIDs(duplicate).length) {
        throw new Error(`survivor ${survivor.key} is missing id required for child reparenting`);
      }
    }
    return;
  }
  for (const duplicate of duplicates) {
    for (const child of await getChildItems(duplicate, runtime)) {
      child.parentItemID = survivor.id;
      await saveInsideTransaction(child);
    }
  }
}

async function applyMergePlans(plans, runtime) {
  assertRuntime(runtime);
  await runtime.runTx(async () => {
    for (const plan of plans) {
      const survivorRef = plan.survivor;
      const mergeRefs = plan.mergeFrom || [];
      assertSafeUpdateFields(plan.updates || {});
      assertDistinctRefs(survivorRef, mergeRefs);

      const survivor = runtime.getItemByRef(survivorRef);
      assertRegularTopLevelItem(survivor, survivorRef, 'survivor');
      const duplicates = mergeRefs.map((ref) => {
        const item = runtime.getItemByRef(ref);
        assertRegularTopLevelItem(item, ref, 'duplicate');
        return item;
      });

      for (const [field, value] of Object.entries(plan.updates || {})) {
        survivor.setField(field, value);
      }
      await saveInsideTransaction(survivor);

      await reparentDuplicateChildren(duplicates, survivor, runtime);

      for (const dup of duplicates) {
        dup.deleted = true;
        await saveInsideTransaction(dup);
      }
    }
  });
}

root.applyMergePlans = applyMergePlans;
if (typeof module !== 'undefined' && module.exports) module.exports = { applyMergePlans };
})(typeof module !== 'undefined' && module.exports ? module.exports : (typeof globalThis !== 'undefined' ? globalThis : this));
