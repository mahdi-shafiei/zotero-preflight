async function applyMergePlans(plans, { getItemByKey, runTx }) {
  await runTx(async () => {
    for (const plan of plans) {
      const survivor = getItemByKey(plan.survivorKey);
      if (!survivor) throw new Error(`survivor not found: ${plan.survivorKey}`);
      for (const [field, value] of Object.entries(plan.updates || {})) {
        survivor.setField(field, value);
      }
      await survivor.saveTx();
      for (const key of plan.mergeFromKeys || []) {
        const dup = getItemByKey(key);
        if (dup) await dup.eraseTx();
      }
    }
  });
}

module.exports = { applyMergePlans };
