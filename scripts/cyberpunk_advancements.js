/**
 * Lets feats carry Item Grant, Item Choice and Trait advancements.
 *
 * dnd5e restricts each advancement type to a set of item types, and
 * `_ALL_ITEM_TYPES` -- the default for these three -- means background, class,
 * race and subclass. Not `feat`. A ruleset where a feat hands out an item, a
 * choice of items, or a proficiency has nowhere to put that, so the three are
 * opened up here.
 *
 * What this does and does not affect is worth being clear about, because it
 * sounds broader than it is:
 *
 *   * It gates *authoring*. `Item5e#createAdvancement()` throws when the item
 *     type is not in the set, and the Add Advancement dialog filters the types
 *     out of its list, so without this there is no way to put one on a feat.
 *   * It does not gate *running*. `_prepareAdvancement()` reads
 *     `system.advancement` and never consults `validItemTypes`, so a feat that
 *     already carries one applies normally at level-up in a world that has
 *     never loaded this file.
 *
 * So the pack keeps working for anyone who installs the module; this is what
 * makes the feats editable in the first place.
 *
 * `AbilityScoreImprovement` is deliberately absent: dnd5e already ships "feat"
 * in its set.
 *
 * Running alongside dnd5e-full-character-options, which does exactly this, is
 * safe and intended. `validItemTypes` is a plain mutable Set with its own
 * instance per advancement type, `CONFIG.DND5E.advancementTypes` is assigned
 * once at system load and never rebuilt, and `Set#add` is idempotent -- so
 * whichever module's `init` runs second adds a member that is already there and
 * changes nothing. Neither module needs to know about the other.
 */
Hooks.once("init", () => {
    for (const type of ["ItemChoice", "ItemGrant", "Trait"]) {
        CONFIG.DND5E.advancementTypes[type]?.validItemTypes.add("feat");
    }
});
