// Zotero's collection model, reduced to what the review-collection applier relies on. Shared by
// the unit tests and the e2e driver's node tests so both measure against one model of the host.
//
// Sources, Zotero 10.0.6's omni.ja:
// - Zotero.Collections.getByLibrary(libraryID) returns the library's TOP-LEVEL collections that
//   are not in the trash (xpcom/data/collections.js:72-100).
// - new Zotero.Collection(params) takes name, libraryID, parentID and parentKey
//   (xpcom/data/collection.js:34); an id and a key exist only after save() (collection.js:294,
//   dataObject.js:1183, 10.0.10), and objectType is 'collection' (collection.js:39).
// - item.addToCollection(id) is a no-op for a collection the item is already in, and changes
//   nothing durable until save(); getCollections() reads the item's collections
//   (xpcom/data/item.js:4909-4994).

/**
 * A collection store with Zotero's lookup and constructor.
 *
 * @param {object[]} [existing] collections already in the store
 * @returns {object} Collections, Collection, and the `store` and `created` arrays to assert on
 */
function makeCollectionStore(existing = []) {
  const store = existing.map((collection) => ({ deleted: false, parentKey: false, ...collection }));
  const created = [];
  let nextID = 1000;
  const Collections = {
    getByLibrary(libraryID, recursive, includeTrashed) {
      if (recursive) throw new Error('the lookup must not search subcollections');
      return store.filter((collection) => collection.libraryID === libraryID
        && !collection.parentKey
        && (includeTrashed || !collection.deleted));
    }
  };
  function Collection(params = {}) {
    this.objectType = 'collection';
    this.id = null;
    this.key = null;
    this.name = params.name;
    this.libraryID = params.libraryID;
    this.parentKey = false;
    this.deleted = false;
    this.save = async () => {
      if (!this.name) throw new Error('collection name is required');
      this.id = nextID;
      this.key = `COLL${nextID}`;
      nextID += 1;
      store.push(this);
      created.push(this);
      return this.id;
    };
  }
  return { Collections, Collection, store, created };
}

/**
 * Give an item Zotero's collection membership: pending until save(), read back after it.
 *
 * Wraps the item's own save(), so a test that forgets the save cannot pass on the pending change.
 *
 * @param {object} item any fake item with an async save()
 * @param {number[]} [collections] the collections it is saved in
 * @returns {object} the same item
 */
function withCollectionMembership(item, collections = []) {
  let saved = [...collections];
  let pending = null;
  const save = typeof item.save === 'function' ? item.save.bind(item) : async () => item;
  item.getCollections = () => [...saved];
  item.addToCollection = (collectionID) => {
    if (typeof collectionID !== 'number' || !collectionID) throw new Error(`Invalid collection '${collectionID}'`);
    const base = pending || saved;
    if (base.includes(collectionID)) return;
    pending = [...base, collectionID];
  };
  item.save = async (...args) => {
    const result = await save(...args);
    if (pending) saved = pending;
    pending = null;
    return result;
  };
  return item;
}

module.exports = { makeCollectionStore, withCollectionMembership };
