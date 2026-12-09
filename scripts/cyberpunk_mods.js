/**
 * Weapon modification logic for Cyberpunk 5e.
 * Handles filtering valid weapons for a mod and applying/detaching mods.
 *
 * Upgrades come in two kinds, recorded on the mod item as
 * `flags.cyberpunk5e.modification_props.upgrade_type`:
 *
 *   "attachment"    reversible, takes an action to attach/detach, the item is not
 *                   consumed, and it does NOT consume a modification slot.
 *                   A weapon may carry any number of attachments.
 *   "modification"  permanent, consumes the item, and consumes one of the weapon's
 *                   `flags.cyberpunk5e.mod_slots` modification slots.
 *
 * A weapon can never carry two of the same upgrade.
 *
 * ── How an upgrade changes a weapon ──────────────────────────────────────────
 *
 * Every stat change is carried by a dnd5e **enchantment**: an ActiveEffect living
 * in the weapon's own `effects[]` array and carrying `flags.dnd5e.type ===
 * "enchantment"`. dnd5e's `Item#applyActiveEffects()` applies those effects to the
 * item itself, so the weapon's stored data is never touched — which means:
 *
 *   • Detaching is a delete, not an inverse operation. There is no arithmetic to
 *     round-trip and nothing to get wrong on odd values (the old `scale 0.5` /
 *     `scale 2` pair lost a point of range on anything odd).
 *   • Several upgrades compose: `applyActiveEffects()` collects the changes from
 *     every applicable enchantment, priority-sorts them and applies them all.
 *   • `determineSuppression()` early-returns for enchantments, so a modified
 *     weapon reads as modified even while unequipped.
 *
 * Three details of dnd5e 3.3.1 are load-bearing:
 *
 *   1. `ActiveEffect5e#isAppliedEnchantment` requires the enchantment flag AND a
 *      non-empty `origin` AND `origin !== parent.uuid`. An effect with no origin
 *      looks completely correct in the data and silently does nothing.
 *   2. `origin` therefore points at the mod's **compendium** UUID. A modification
 *      deletes its own item on install, so an actor-local UUID would dangle; the
 *      compendium UUID resolves forever and doubles as a stable identity for the
 *      upgrade.
 *   3. `ActiveEffect#_preCreate` rewrites `origin` to the parent's UUID when it is
 *      passed `keepOrigin: false`. The effect is therefore created with the
 *      default options.
 *
 * dnd5e's own enchantment lifecycle (`enchantment.items.max/period`) and its
 * `riders.item` are deliberately NOT used: both assume a persistent, re-bindable
 * source item and riders add a feature item to the actor. A modification must
 * leave no trace in inventory, so the effect is written onto the weapon here and
 * the mod item is consumed.
 */

/** Slots assumed for a weapon that has no `mod_slots` flag of its own. */
const CP_DEFAULT_MOD_SLOTS = 2;

/**
 * prop_name -> "attachment" | "modification".
 *
 * A weapon's `flags.cyberpunk5e.mods` array stores bare prop_names, and a
 * modification deletes its own item when installed, so the installed list cannot
 * be classified from the actor's inventory alone. This registry is built from the
 * weapon-mods compendium at startup so the mod items stay the single source of
 * truth for which upgrades are attachments.
 */
const CP_UPGRADE_TYPES = new Map();

/**
 * prop_name -> the mod item's own name ("mono-edge" -> "Mono-Edge").
 *
 * `CyberpunkCommon.titleCase()` splits on hyphens, so a prop_name round-trips to
 * a display name only for single-word upgrades: "mono-edge" would read as
 * "Mono Edge". This registry is filled alongside {@link CP_UPGRADE_TYPES} so the
 * mod item's authored name can be used wherever an upgrade is shown to a player.
 */
const CP_UPGRADE_NAMES = new Map();

/**
 * prop_name -> the mod document's compendium UUID.
 *
 * Used as the `origin` of the enchantment an upgrade writes onto a weapon. The
 * compendium is preferred over the mod item's own `_stats.compendiumSource`,
 * which is historical and in several of these documents points at an id the pack
 * no longer contains.
 */
const CP_UPGRADE_ORIGINS = new Map();

/**
 * prop_name -> the prop_names it refuses to share a weapon with.
 *
 * `requirements.conflicts` is declared on one side of a pair only — Lightweight
 * Design names Ballistic Blade and Momentum Flywheel, and neither of those names
 * Lightweight Design back. Checking only the incoming mod's own list would let
 * install order decide whether the conflict fires, so the check consults this
 * registry for the other direction as well.
 */
const CP_UPGRADE_CONFLICTS = new Map();

const CP_WEAPON_MODS_PACK = "cyberpunk-5e.cyberpunk-weapon-mods";

/**
 * Active Effect application modes, authored as names in the pack JSON so the
 * source stays readable, and resolved to the `CONST.ACTIVE_EFFECT_MODES` numbers
 * Foundry stores. The numbers are inlined rather than read from `CONST` so this
 * table is valid at load time and in tests.
 */
const CP_AE_MODES = {
    custom: 0,
    multiply: 1,
    add: 2,
    downgrade: 3,
    upgrade: 4,
    override: 5
};

/**
 * Resolves a mod's upgrade kind, falling back to the legacy `reversible` boolean
 * for documents that predate `upgrade_type`.
 * @param {object} modProps - A mod item's `flags.cyberpunk5e.modification_props`
 * @returns {"attachment"|"modification"}
 */
function getUpgradeType(modProps) {
    const declared = modProps?.upgrade_type;
    if (declared === "attachment" || declared === "modification") return declared;
    return modProps?.reversible ? "attachment" : "modification";
}

/**
 * @param {object} modProps - A mod item's `flags.cyberpunk5e.modification_props`
 * @returns {boolean} True for a reversible attachment, false for a permanent modification
 */
function isAttachment(modProps) {
    return getUpgradeType(modProps) === "attachment";
}

/**
 * Records a prop_name's upgrade kind, and its display name, compendium origin and
 * declared conflicts when the mod document they came from is known.
 * @param {object} modProps - A mod item's `flags.cyberpunk5e.modification_props`
 * @param {string} [displayName] - The mod item's own name
 * @param {string} [originUuid] - The mod document's compendium UUID
 * @param {string} [description] - The mod item's `system.description.value`
 */
function registerUpgradeType(modProps, displayName, originUuid, description) {
    if (!modProps?.prop_name) return;
    CP_UPGRADE_TYPES.set(modProps.prop_name, getUpgradeType(modProps));
    if (displayName) CP_UPGRADE_NAMES.set(modProps.prop_name, displayName);
    if (originUuid) CP_UPGRADE_ORIGINS.set(modProps.prop_name, originUuid);
    CP_UPGRADE_CONFLICTS.set(modProps.prop_name, modProps.requirements?.conflicts ?? []);
    CP_UPGRADE_PROPS.set(modProps.prop_name, { modProps, description: description ?? "" });
}

/** Populates the upgrade registry from the weapon-mods compendium. */
async function buildUpgradeTypeRegistry() {
    const pack = game.packs.get(CP_WEAPON_MODS_PACK);
    if (!pack) return;
    for (const doc of await pack.getDocuments()) {
        registerUpgradeType(
            doc.flags?.cyberpunk5e?.modification_props,
            CyberpunkCommon.getBaseName(doc.name),
            doc.uuid,
            doc.system?.description?.value
        );
    }
}

Hooks.once("ready", buildUpgradeTypeRegistry);

/**
 * Counts the permanent modifications installed on a weapon. Attachments are
 * unlimited and are not counted. An unrecognised prop_name is counted as a
 * modification, which is the conservative reading.
 * @param {Item} weapon
 * @returns {number}
 */
function countInstalledModifications(weapon) {
    return countModificationsIn(weapon.flags?.cyberpunk5e?.mods);
}

/**
 * Counts the permanent modifications in a list of installed prop_names.
 * @param {string[]} installed
 * @returns {number}
 */
function countModificationsIn(installed) {
    return (installed ?? []).filter(m => CP_UPGRADE_TYPES.get(m) !== "attachment").length;
}

/**
 * @param {string} propName
 * @returns {boolean} True if the prop_name is a known attachment
 */
function isAttachmentPropName(propName) {
    return CP_UPGRADE_TYPES.get(propName) === "attachment";
}

/**
 * The display name for an installed upgrade. Prefers the mod item's own name
 * ("Mono-Edge"), since title-casing the prop_name loses its hyphens, and falls
 * back to the title-cased prop_name for an upgrade the registry has not seen.
 * @param {string} propName
 * @returns {string}
 */
function getUpgradeDisplayName(propName) {
    return CP_UPGRADE_NAMES.get(propName) ?? CyberpunkCommon.titleCase(propName);
}

/**
 * True if the incoming upgrade and the already-installed ones are mutually
 * exclusive, in either direction.
 *
 * @param {string} propName - The incoming upgrade's prop_name
 * @param {string[]} installed - prop_names already on the weapon
 * @param {string[]} [declaredConflicts] - The incoming upgrade's own conflicts list
 * @returns {boolean}
 */
function upgradeConflicts(propName, installed, declaredConflicts) {
    const own = declaredConflicts ?? CP_UPGRADE_CONFLICTS.get(propName) ?? [];
    if (own.some(c => installed.includes(c))) return true;
    return installed.some(m => (CP_UPGRADE_CONFLICTS.get(m) ?? []).includes(propName));
}

/**
 * The weapon's category ("simpleM", "martialR", ...).
 *
 * dnd5e 3.x keeps this at `system.type.value`; the pack JSON is dnd5e 2.1.4-era
 * and stores it at `system.weaponType` with `system.type` null. The system's
 * `ItemTypeTemplate._migrateData` moves it on load, so a live document has
 * `system.type.value` — but raw source data read straight out of a pack does not,
 * so both paths are checked.
 * @param {Item} weapon
 * @returns {string|null}
 */
function getWeaponCategory(weapon) {
    return weapon.system?.type?.value ?? weapon.system?.weaponType ?? null;
}

/**
 * The weapon's base item identifier ("longbow", "handcrossbow", ...).
 * Migrated from `system.baseItem` to `system.type.baseItem` in dnd5e 3.x; both
 * are checked for the same reason as {@link getWeaponCategory}.
 * @param {Item} weapon
 * @returns {string}
 */
function getWeaponBaseItem(weapon) {
    return weapon.system?.type?.baseItem ?? weapon.system?.baseItem ?? "";
}

/**
 * Property lookup that works whether `system.properties` is a Set (dnd5e 3.x) or
 * the old boolean-keyed object (dnd5e 2.x source data).
 * @param {Item} weapon
 * @param {string} key
 * @returns {boolean}
 */
function weaponHasProperty(weapon, key) {
    const props = weapon.system?.properties;
    if (!props) return false;
    if (typeof props.has === "function") return props.has(key);
    return !!props[key];
}

/**
 * Every damage type a weapon deals, in declaration order.
 *
 * **Where a weapon's damage lives, which 4.x moved.** `system.damage.parts` is
 * gone: a weapon now has a single `system.damage.base` and an optional
 * `system.damage.versatile`, each a `DamageField` whose `types` is a **Set** of
 * damage types rather than the second half of a `[formula, type]` tuple. Reading
 * the 3.x path against a 4.x weapon does not throw, it just yields nothing — which
 * is the worst way for this to fail, because every answer derived from it stays
 * plausible. It made `requirements.dmg` refuse every weapon in the game and left
 * `{{damageType}}` resolving to the empty string.
 *
 * The 3.x tuple shape is still read as a fallback, for a weapon whose `_source`
 * has not been through the system's migration — a compendium index entry, say.
 *
 * @param {Item} weapon
 * @returns {string[]}
 */
function getWeaponDamageTypes(weapon) {
    const damage = weapon?.system?.damage;
    if (!damage) return [];

    const fromField = [damage.base, damage.versatile]
        .flatMap(part => [...(part?.types ?? [])])
        .filter(Boolean);
    if (fromField.length) return fromField;

    return (damage.parts ?? []).map(part => part?.[1]).filter(Boolean);
}

/**
 * @param {Item} weapon
 * @param {string} type - A dnd5e damage type ("slashing", "thunder", ...)
 * @returns {boolean} True if any of the weapon's damage deals that type
 */
function weaponDealsDamageType(weapon, type) {
    return getWeaponDamageTypes(weapon).includes(type);
}

/**
 * The weapon's primary damage type, used to resolve the `{{damageType}}`
 * placeholder in an enchantment change value.
 * @param {Item} weapon
 * @returns {string}
 */
function getPrimaryDamageType(weapon) {
    return getWeaponDamageTypes(weapon)[0] ?? "";
}

/**
 * The `{{ }}` tokens that name something a number cannot say.
 *
 * `Roll.safeEval()` returns numbers only, so a token whose answer is a word has
 * to be looked up rather than evaluated. These are checked first; anything else
 * inside braces is arithmetic — see {@link resolveWeaponTemplates}.
 *
 * @type {Object<string, function(Item): string>}
 */
const CP_WEAPON_TOKENS = {
    damageType: weapon => getPrimaryDamageType(weapon)
};

/**
 * Resolves every `{{ }}` template in an authored value against the weapon.
 *
 * **The one moment this can happen.** A modification is permanent and consumes
 * its item, so anything derived from the host weapon can be worked out once, as
 * the enchantment is created, and stored as a literal — see §11 of the v1.2.0
 * plan. Nothing re-derives it at runtime and nothing has to be inverted when the
 * enchantment is deleted.
 *
 * **What the braces mean, and what they deliberately do not.** Inside them, a
 * value is frozen at install time and evaluated against the **weapon**; outside
 * them, a bare `@path` is left alone for dnd5e to evaluate against the **actor**
 * at roll time. Power Shot's `max(1, ceil(@mod / 2))` is authored bare for
 * exactly that reason: braced, it would bake in the modifier of whoever happened
 * to be holding the gun when the mod went on. The weapon's roll data includes its
 * owner's, so the distinction is a decision the author makes, not a safety net.
 *
 * The evaluator is Foundry's own, in two calls: `Roll.replaceFormulaData()` fills
 * `@`-paths from the weapon's roll data, and `Roll.safeEval()` does the
 * arithmetic. That is a genuine sandbox for identifiers rather than a polite one —
 * `Roll.MATH_PROXY`'s `has` trap returns true for everything, so a bare name
 * resolves through `Math` and `game`, `window` and the rest come back undefined.
 * Authors get `floor`, `ceil`, `round`, `min`, `max` and arithmetic; this module
 * gets no parser to maintain. What replaced `{{reloadHalf}}` is Extended
 * Magazine's own `{{floor(@item.flags.cyberpunk5e.reload / 2)}}`, which is also
 * where the rounding belongs: there is no floor mode in {@link CP_AE_MODES}, so a
 * `multiply` of 1.5 would hand an odd-capacity firearm a magazine of 7.5 rounds.
 * Every firearm in the pack that can take Extended Magazine now has an even
 * capacity, so the `floor()` changes nothing for them — it is kept for a GM's
 * homebrew weapon, which is exactly the case a formula has to survive.
 *
 * `missing: "0"` keeps a path that resolves to nothing harmless: an `add` of zero
 * is a no-op rather than NaN written onto a weapon. That matters because this runs
 * speculatively too, against whatever weapon a picker is pointing at.
 *
 * @param {string} value - The authored value, which may hold any number of templates
 * @param {Item} weapon - The weapon as it stands before the upgrade is applied
 * @param {{propName?: string, warn?: boolean}} [options] - `warn` is for the real
 *        install only; the speculative callers would fill the console
 * @returns {string|null} The resolved value, or null if a template could not be
 *          evaluated at all — in which case the change is dropped rather than
 *          written half-resolved
 */
function resolveWeaponTemplates(value, weapon, { propName = "", warn = false } = {}) {
    let failed = false;

    const resolved = String(value ?? "").replace(/\{\{([^{}]*)\}\}/g, (match, body) => {
        const expression = body.trim();

        const named = CP_WEAPON_TOKENS[expression];
        if (named) {
            const text = named(weapon);
            // Resolving to nothing is not an error — an untyped damage part is a
            // legal, if dull, result — but it is always a mistake worth seeing,
            // and install time is the only moment it can still be reported.
            if (!text && warn) {
                console.warn(`cyberpunk-5e | "${propName}": {{${expression}}} resolved`
                    + ` to nothing on ${weapon?.name ?? "this weapon"}.`);
            }
            return text;
        }

        try {
            const filled = Roll.replaceFormulaData(expression, weapon.getRollData(), {
                missing: "0"
            });
            return String(Roll.safeEval(filled));
        } catch (err) {
            failed = true;
            if (warn) {
                console.warn(`cyberpunk-5e | "${propName}": could not evaluate`
                    + ` {{${expression}}} against ${weapon?.name ?? "this weapon"}:`
                    + ` ${err.message}`);
            }
            return match;
        }
    });

    return failed ? null : resolved;
}

/**
 * Evaluates one numeric requirement of the form `{ path, op, value }`, where
 * `path` is resolved against the weapon document (e.g. "flags.cyberpunk5e.reload"
 * or "system.range.value").
 * @param {Item} weapon
 * @param {{path: string, op: string, value: number}} comparison
 * @returns {boolean}
 */
function weaponSatisfiesComparison(weapon, comparison) {
    if (!comparison?.path) return true;
    const actual = Number(foundry.utils.getProperty(weapon, comparison.path));
    const expected = Number(comparison.value);
    if (Number.isNaN(actual)) return false;

    switch (comparison.op) {
        case ">=": return actual >= expected;
        case ">": return actual > expected;
        case "<=": return actual <= expected;
        case "<": return actual < expected;
        case "!=": return actual !== expected;
        case "==":
        case "=": return actual === expected;
        default:
            console.warn(`cyberpunk-5e | unknown comparison operator "${comparison.op}"`);
            return false;
    }
}

/**
 * Tests a weapon against a declarative predicate.
 *
 * The same shape serves two jobs: `modification_props.requirements`, which decides
 * whether a weapon is a legal target at all, and the optional `when` clause on a
 * single enchantment change, which decides whether that one change is emitted.
 * Both are evaluated against the weapon's state at that moment, which is what
 * makes the conditional grants work (see {@link resolveEnchantmentChanges}).
 *
 * Every clause is optional, and an absent or empty clause imposes nothing:
 *
 *   types       {string[]} weapon categories, any of which satisfies
 *   baseItem    {string[]} base item ids, any of which satisfies
 *   dmg         {string[]} damage types, any of which satisfies
 *   properties  {Object<string, boolean>} every entry must match exactly
 *   compare     {Array} every numeric comparison must hold
 *
 * @param {Item} weapon
 * @param {object} [predicate]
 * @returns {boolean}
 */
function weaponMatchesPredicate(weapon, predicate) {
    if (!predicate) return true;

    const types = predicate.types ?? [];
    if (types.length > 0 && !types.includes(getWeaponCategory(weapon))) return false;

    const baseItems = predicate.baseItem ?? [];
    if (baseItems.length > 0 && !baseItems.includes(getWeaponBaseItem(weapon))) return false;

    const dmg = Array.isArray(predicate.dmg) ? predicate.dmg : [];
    if (dmg.length > 0 && !dmg.some(type => weaponDealsDamageType(weapon, type))) return false;

    const properties = predicate.properties ?? {};
    if (Object.entries(properties).some(([key, value]) => weaponHasProperty(weapon, key) !== value)) {
        return false;
    }

    const comparisons = predicate.compare ?? [];
    if (comparisons.some(c => !weaponSatisfiesComparison(weapon, c))) return false;

    return true;
}

/**
 * The weapon an attachment is currently bolted to, or null when it is loose (or
 * is a permanent modification, which is never attached to anything).
 *
 * Read from the mod item's own `applied_to` rather than by scanning weapons for
 * the prop_name, because only the item can tell two copies of the same
 * attachment apart — one on a gun, one still in the bag. The weapon's `mods`
 * list records a prop_name, not which item it came from.
 *
 * @param {Actor} actor
 * @param {Item} mod
 * @returns {Item|null}
 */
function getAttachedWeapon(actor, mod) {
    const props = mod.flags?.cyberpunk5e?.modification_props;
    if (!props?.applied || !isAttachment(props)) return null;
    return actor.items.get(props.applied_to) ?? null;
}

/**
 * True when applying `mod` to `weapon` would take the attachment *off* rather
 * than put one on. This is the single place that question is answered: the
 * dialog needs it for its labels, and {@link applyModToWeapon} needs it to pick
 * a branch, and those two must never disagree.
 *
 * It therefore requires both halves of the attached state to agree — the item
 * pointing at this weapon, and the weapon carrying the prop_name, which is what
 * applyModToWeapon actually routes on. If a hand-edited or half-written flag
 * leaves them out of step, this reads false, the dialog offers an attach, and
 * attaching re-syncs both sides.
 *
 * @param {Item} mod
 * @param {Item} weapon
 * @returns {boolean}
 */
function isDetachTarget(mod, weapon) {
    const props = mod.flags?.cyberpunk5e?.modification_props;
    if (!props?.applied || !isAttachment(props)) return false;
    if (props.applied_to !== weapon.id) return false;
    return (weapon.flags?.cyberpunk5e?.mods ?? []).includes(props.prop_name);
}

/**
 * Which of the three things applying `mod` to `weapon` will do, as a key the
 * label vocabularies below are indexed by. The single place that question is
 * turned into a word, so the chat card, the Modify Weapon macro and the dialog
 * cannot disagree about which action is on offer.
 *
 * With no weapon — a mod picker that has not chosen a target yet — it falls back
 * to the mod item's own attached state.
 *
 * @param {Item} mod
 * @param {Item} [weapon]
 * @returns {"install"|"attach"|"detach"}
 */
function applyAction(mod, weapon = null) {
    const props = mod.flags.cyberpunk5e.modification_props;
    if (!isAttachment(props)) return "install";
    const detaching = weapon ? isDetachTarget(mod, weapon) : !!props.applied;
    return detaching ? "detach" : "attach";
}

/**
 * The verb for what applying `mod` to `weapon` will do, for a dialog title or a
 * confirm button: "Install", "Attach" or "Detach".
 *
 * Kept deliberately short and objectless, because that is what reads well in the
 * two places it is used: a title that already names the mod ("Attach Silencer")
 * and a confirm button sitting under a weapon selector, where the object is
 * whatever the player just picked. {@link applyChatButtonLabel} is the other
 * vocabulary, for the chat card, where the button stands alone.
 *
 * @param {Item} mod
 * @param {Item} [weapon]
 * @returns {"Install"|"Attach"|"Detach"}
 */
function applyActionLabel(mod, weapon = null) {
    return { install: "Install", attach: "Attach", detach: "Detach" }[applyAction(mod, weapon)];
}

/**
 * The label for the chat card's button: "Modify Weapon", "Attach to Weapon" or
 * "Detach from Weapon".
 *
 * A second vocabulary rather than an extension of {@link applyActionLabel},
 * because the two read well in opposite places. The chat card's button is on its
 * own among dnd5e's own card buttons, with no dialog around it to supply the
 * object, so it has to say what it acts on — the old "Apply Mod" said neither
 * which kind of upgrade this is nor which way it goes. A confirm button inside
 * the dialog, by contrast, reads oddly as "Detach from Weapon" when the weapon
 * is named in the selector right above it. Keeping them separate means a future
 * change to either phrasing cannot quietly reword the other.
 *
 * The card is rendered before any weapon is chosen, so this is normally called
 * without one and falls back to the mod item's own attached state.
 *
 * @param {Item} mod
 * @param {Item} [weapon]
 * @returns {"Modify Weapon"|"Attach to Weapon"|"Detach from Weapon"}
 */
function applyChatButtonLabel(mod, weapon = null) {
    return {
        install: "Modify Weapon",
        attach: "Attach to Weapon",
        detach: "Detach from Weapon"
    }[applyAction(mod, weapon)];
}

/**
 * Returns weapons on the actor that are valid targets for the given mod.
 *
 * Every check reads the weapon's current state, not its pristine base state, so a
 * property granted by an already-installed modification counts toward a later
 * modification's requirements (wiki: a longsword with Lightweight Design gains
 * finesse and so becomes eligible for Recoil Hilt). Enchantments make that free:
 * the granted property is present on the prepared document.
 *
 * An attachment that is already on a weapon is a special case handled up front:
 * its one valid target is the weapon it is on, to come off again. The callers
 * used to each derive that themselves from `applied_to`, which left this
 * function believing an attached attachment had nowhere to go at all.
 *
 * The returned items are plain weapons, as they always were — ask
 * {@link isDetachTarget} which way a given pair goes rather than reading an
 * action off the list's shape.
 *
 * @param {Actor} actor
 * @param {Item} mod
 * @returns {Item[]} Array of valid weapon items
 */
function filterWeaponsForMod(actor, mod) {
    // Where it is attached is the only place it can be acted on: an attachment is
    // one physical object, so it cannot be bolted to a second gun while it is
    // still on the first. Detaching takes an action in combat, so this is
    // ordinary play, not a repair — it must be reachable from the dialog.
    const attachedTo = getAttachedWeapon(actor, mod);
    if (attachedTo) return [attachedTo];

    const modProps = mod.flags.cyberpunk5e.modification_props;
    const reqs = modProps.requirements ?? {};
    const propName = modProps.prop_name;
    const upgradeType = getUpgradeType(modProps);
    const allowMagical = modProps.allow_magical !== false;
    const reqConflicts = reqs.conflicts ?? [];

    return actor.items.filter(i => {
        if (i.type !== "weapon") return false;

        // Only work on weapons with cyberpunk flag
        if (!i.flags.hasOwnProperty("cyberpunk5e")) return false;

        // Skip mod items themselves (they are weapons carrying modification_props)
        if (i.flags.cyberpunk5e.hasOwnProperty("modification_props")) return false;

        const installed = i.flags.cyberpunk5e.mods ?? [];

        // A weapon cannot take a second copy of the same upgrade. Only reached
        // for a loose mod item — an attached one returned above as its own detach
        // target — so this rejects a spare Scope for a gun that already wears
        // one, and rejects for good any weapon carrying this modification, since
        // a modification is permanent and comes off only by the GM-only button
        // on the weapon sheet.
        if (installed.some(m => m === propName)) return false;

        // Modifications consume one of the weapon's slots; attachments are unlimited
        if (upgradeType === "modification") {
            const slots = i.flags.cyberpunk5e.mod_slots ?? CP_DEFAULT_MOD_SLOTS;
            if (countInstalledModifications(i) >= slots) return false;
        }

        // Mutually exclusive upgrades, in both directions
        if (upgradeConflicts(propName, installed, reqConflicts)) return false;

        // Upgrades that refuse an already-magical weapon (dnd5e enchantment
        // restriction `allowMagical`), e.g. Mana Capacitor and Spellbreaker
        if (!allowMagical && weaponHasProperty(i, "mgc")) return false;

        // Weapon category, base item, damage type, property and numeric filters
        if (!weaponMatchesPredicate(i, reqs)) return false;

        return true;
    });
}

/**
 * The weapon's name without the bracketed attachment suffix this module adds.
 *
 * `CyberpunkCommon.getBaseName()` simply cuts at the last "[", which is right for
 * the suffix but would also eat a bracket the user typed themselves — a nickname
 * like "Betsy [The Hammer]" would be reduced to "Betsy". So the weapon's own
 * `nickname` / `original_name` flags are preferred whenever the current name is
 * that name, optionally followed by our suffix; only if neither matches (the user
 * renamed the weapon freehand) is a single trailing "[...]" group stripped.
 *
 * @param {Item} weapon
 * @returns {string}
 */
function getWeaponBaseName(weapon) {
    const name = weapon.name ?? "";
    const flags = weapon.flags?.cyberpunk5e ?? {};

    for (const candidate of [flags.nickname, flags.original_name]) {
        const base = (candidate ?? "").trim();
        if (base && (name === base || name.startsWith(`${base} [`))) return base;
    }

    return name.replace(/\s*\[[^[\]]*\]\s*$/, "").trim() || name;
}

/**
 * The weapon's display name for a given set of installed upgrades.
 *
 * Only attachments appear: they come and go in play, so the player needs to see
 * them at a glance. Permanent modifications are part of the weapon from then on
 * and live in its description instead.
 *
 * @param {string} baseName - The weapon's name without any bracketed suffix
 * @param {string[]} installed - prop_names installed on the weapon
 * @returns {string}
 */
function buildWeaponDisplayName(baseName, installed) {
    const attachmentNames = (installed ?? [])
        .filter(m => isAttachmentPropName(m))
        .sort((a, b) => a.localeCompare(b))
        .map(m => getUpgradeDisplayName(m));

    return attachmentNames.length > 0
        ? `${baseName} [${attachmentNames.join(", ")}]`
        : baseName;
}

/**
 * Strips the leading header paragraph(s) from a mod's description.
 *
 * A mod description opens with one or more wholly bold paragraphs naming the
 * upgrade kind and its requirement, e.g.
 * `<p><strong>Weapon Modification (requires melee weapon)</strong></p>`, and
 * Silvered and Spellbreaker carry two (weapon and ammunition). Only those leading
 * headers are removed: a bold run that introduces body text, such as
 * `<p><strong>Cleave.</strong> Once per turn...</p>`, is not wholly bold and so is
 * kept. A description with no header is returned unchanged.
 *
 * @param {string} html - The mod's `system.description.value`
 * @returns {string} The description body
 */
function stripModDescriptionHeader(html) {
    // <p> containing nothing but a <strong> run (plus whitespace), anchored at the
    // start. The lazy match ends at the first </strong>, so the </p> that follows
    // must be the paragraph's own.
    const headerParagraph = /^\s*<p>\s*<strong>[\s\S]*?<\/strong>\s*<\/p>/i;
    let body = String(html ?? "").trim();
    while (headerParagraph.test(body)) {
        body = body.replace(headerParagraph, "").trim();
    }
    return body;
}

/**
 * Builds the collapsible block a permanent modification contributes to the
 * weapon's description.
 *
 * Native `<details>` needs no JavaScript, so it behaves the same on the item sheet
 * and on the dnd5e chat card (where the whole description is already wrapped in
 * the system's own collapsible). It is closed by default, which keeps a weapon
 * carrying several modifications from burying the card in text.
 *
 * @param {Item} mod
 * @param {string} displayName - The mod's name, without any bracketed suffix
 * @returns {string} HTML for one `<details class="cp-mod">` block
 */
function buildModDescriptionBlock(mod, displayName) {
    const propName = mod.flags?.cyberpunk5e?.modification_props?.prop_name ?? "";
    const body = stripModDescriptionHeader(mod.system?.description?.value);
    return `<details class="cp-mod" data-cp-mod="${propName}">`
        + `<summary>${displayName}</summary>`
        + `<div class="cp-mod-body">${body}</div>`
        + `</details>`;
}

/**
 * Removes one modification's `<details class="cp-mod">` block from a weapon
 * description. The blocks this module writes never nest and their bodies never
 * contain a `</details>`, so the lazy match cannot overrun.
 *
 * @param {string} html - The weapon's `system.description.value`
 * @param {string} propName
 * @returns {string} The description with that block removed
 */
function removeModDescriptionBlock(html, propName) {
    const escaped = String(propName ?? "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const block = new RegExp(
        `<details class="cp-mod" data-cp-mod="${escaped}">[\\s\\S]*?<\\/details>`,
        "gi"
    );
    return String(html ?? "").replace(block, "");
}

// ─── Enchantments ─────────────────────────────────────────────────────────────

/**
 * The UUID to use as the `origin` of an upgrade's enchantment.
 *
 * Preference order: the compendium document the registry saw at startup, then the
 * mod item's recorded compendium source, then the mod item itself. The first two
 * survive the mod item's deletion by construction; the third is a dangling but
 * still non-empty origin, which is all `isAppliedEnchantment` requires.
 *
 * @param {Item} mod
 * @param {Item} weapon - Only used to guarantee `origin !== weapon.uuid`
 * @returns {string|null} A UUID, or null if none could be produced
 */
function getModOriginUuid(mod, weapon) {
    const propName = mod.flags?.cyberpunk5e?.modification_props?.prop_name;
    const candidates = [
        propName ? CP_UPGRADE_ORIGINS.get(propName) : null,
        mod._stats?.compendiumSource,
        mod.flags?.core?.sourceId,
        mod.uuid
    ];

    for (const candidate of candidates) {
        if (!candidate) continue;
        // An origin equal to the enchanted item's own uuid is rejected by
        // `isAppliedEnchantment`, which would make the effect silently inert.
        if (candidate === weapon?.uuid) continue;
        return candidate;
    }
    return null;
}

/**
 * Converts an authored `[formula, type]` damage tuple into the object dnd5e 4.x
 * wants, e.g. `["1d6", "lightning"]` into
 * `{number: 1, denomination: 6, types: ["lightning"], ...}`.
 *
 * Upgrades still *declare* damage as tuples, because that is how the wiki writes
 * it and it survives being read by a human. The conversion happens here, at
 * apply time, using dnd5e's own `transformDamagePartData()` — the same function
 * the system uses to migrate 3.x items — rather than a copy of its parser, which
 * would drift. It handles the cases this pack actually needs: plain dice for Arc
 * Point and Siegetek, and a fallback to `custom.formula` for Power Shot's
 * `max(1, ceil(@mod / 2))` and Titanstring's `max(0, @abilities.str.mod)`,
 * neither of which is a die expression.
 *
 * `scaling.mode: "none"` is passed because these are flat riders, not spell
 * damage that grows; without it the transform assumes whole-level scaling.
 *
 * @param {[string, string]} tuple - `[formula, damageType]`
 * @param {{stripAbilityBonus?: boolean}} [options]
 * @returns {object|null} 4.x damage part data, or null if dnd5e is unavailable
 */
function toDamagePartData(tuple, { stripAbilityBonus = false } = {}) {
    const BaseActivityData = globalThis.dnd5e?.dataModels?.activity?.BaseActivityData;
    if (!BaseActivityData?.transformDamagePartData) {
        console.error("cyberpunk-5e | dnd5e's damage transform is unavailable;"
            + " refusing to write a malformed damage change.");
        return null;
    }

    const part = BaseActivityData.transformDamagePartData(
        { system: { scaling: { mode: "none" } } }, tuple
    );

    // A weapon's base damage gets the ability modifier from the attack activity
    // itself in 4.x, so a literal `@mod` bonus would double it. dnd5e's own
    // `WeaponData.#migrateDamage()` strips it for exactly this reason. Added
    // parts keep whatever bonus they declare, because nothing adds it for them.
    if (stripAbilityBonus && part.bonus === "@mod") part.bonus = "";

    return part;
}

/**
 * Rewrites a declared damage change's value into 4.x shape, leaving every other
 * change untouched.
 *
 * Two shapes, because 4.x split what 3.x kept in one field. `system.damage.parts`
 * on a weapon is gone: a weapon now has a single `system.damage.base` object, and
 * *extra* damage lives on the attack activity's `damage.parts` array. So an
 * upgrade that replaces a weapon's damage die (Mag-Sling) targets the base and
 * gets one object, while an upgrade that adds a rider (Arc Point, Mono-Edge,
 * Power Shot, Siegetek, Titanstring) targets the activity and gets an array.
 *
 * @param {string} key - The resolved change key
 * @param {string} value - The resolved change value, placeholders already filled
 * @returns {string|null} The value to write, or null to drop the change
 */
function convertDamageChangeValue(key, value) {
    const isBase = key === "system.damage.base";
    const isParts = key.endsWith("damage.parts");
    if (!isBase && !isParts) return value;

    let tuples;
    try {
        tuples = JSON.parse(value);
    } catch {
        console.error(`cyberpunk-5e | damage change value is not JSON: ${value}`);
        return null;
    }
    if (!Array.isArray(tuples)) return null;
    // A bare ["1d6", "lightning"] is one tuple, not a list of two.
    if (typeof tuples[0] === "string") tuples = [tuples];

    const parts = tuples
        .map(t => toDamagePartData(t, { stripAbilityBonus: isBase }))
        .filter(Boolean);
    if (parts.length !== tuples.length) return null;

    return JSON.stringify(isBase ? parts[0] : parts);
}

/**
 * Turns an upgrade's declared `enchant.changes` into Active Effect change data.
 *
 * Each declared change is `{ key, mode, value, priority?, when?, effect? }`:
 *
 *   key       the path on the weapon document, e.g.
 *             "activities[attack].damage.parts"
 *   mode      a {@link CP_AE_MODES} name ("add", "multiply", "override", ...)
 *   value     the change value; always stored as a string, as Foundry requires.
 *             Anything inside `{{ }}` is resolved **here**, against the weapon,
 *             and baked into the change as a literal — arithmetic over the
 *             weapon's own fields (`{{floor(@item.flags.cyberpunk5e.reload / 2)}}`)
 *             or one of the named {@link CP_WEAPON_TOKENS} for an answer that is a
 *             word rather than a number (`{{damageType}}`). A bare `@path` outside
 *             braces is left for dnd5e to evaluate against the actor at roll time.
 *             See {@link resolveWeaponTemplates} for why that line is where it is.
 *   when      an optional {@link weaponMatchesPredicate} clause. The change is
 *             emitted only if the weapon matches.
 *   effect    an optional name that splits this change out into its own
 *             ActiveEffect, named "<upgrade>: <effect>" — see
 *             {@link groupEnchantmentChanges}.
 *
 * **Why `when` is resolved here and not by a second enchantment profile.** The
 * predicate is evaluated against the weapon as it is *before* this upgrade is
 * installed, and the whole change list is then emitted together. Lightweight
 * Design both strips `hvy` and grants `fin` only to a weapon that did not have
 * `hvy`; resolving the condition first is what stops a greatsword from losing
 * heavy and then qualifying for finesse in the same breath.
 *
 * @param {object} modProps - A mod item's `flags.cyberpunk5e.modification_props`
 * @param {Item} weapon - The weapon as it stands before the upgrade is applied
 * @returns {Array<{key: string, mode: number, value: string, priority?: number,
 *                  effect?: string}>} Change data, each carrying through the
 *          declared `effect` name for {@link groupEnchantmentChanges} to split on
 *          and strip. Nothing writes these to Foundry without grouping them first.
 */
function resolveEnchantmentChanges(modProps, weapon, { warn = false } = {}) {
    const declared = modProps?.enchant?.changes ?? [];
    const propName = modProps?.prop_name ?? "";

    return declared.reduce((changes, declaredChange) => {
        if (!declaredChange?.key) return changes;
        if (!weaponMatchesPredicate(weapon, declaredChange.when)) return changes;

        const mode = typeof declaredChange.mode === "number"
            ? declaredChange.mode
            : CP_AE_MODES[declaredChange.mode];

        if (mode === undefined) {
            console.warn(`cyberpunk-5e | unknown effect mode "${declaredChange.mode}"`
                + ` on "${modProps.prop_name}"`);
            return changes;
        }

        const substituted = resolveWeaponTemplates(declaredChange.value, weapon, {
            propName, warn
        });
        if (substituted === null) return changes;

        // Templates first: `{{damageType}}` is part of the tuple being converted,
        // so it has to be filled in before the tuple is parsed.
        const value = convertDamageChangeValue(declaredChange.key, substituted);
        if (value === null) {
            console.warn(`cyberpunk-5e | dropped an unconvertible damage change on`
                + ` "${modProps.prop_name}": ${substituted}`);
            return changes;
        }

        const change = { key: declaredChange.key, mode, value };
        if (declaredChange.priority !== undefined) change.priority = declaredChange.priority;
        if (declaredChange.effect) change.effect = String(declaredChange.effect);

        changes.push(change);
        return changes;
    }, []);
}

/**
 * Splits an upgrade's resolved changes into the effects they should be written as.
 *
 * **Why an upgrade may want more than one effect.** A rider with a name of its own
 * is a separate rule, and the GM should be able to reach it on its own. Mono-Edge
 * is the case this exists for: its flat +1d10 slashing damage and its "Severing
 * Strike" crit range are two different things the owner may want to tune or switch
 * off independently, and dnd5e renders every enchantment on an item as its own
 * toggleable row in the Effects tab. One effect holding both would make disabling
 * the crit range also drop the damage die.
 *
 * This is the "surface rules, don't enforce them" line again: splitting Severing
 * Strike out does not make the crit range stack with Improved Critical — nothing
 * item-side can, because `Item5e#criticalThreshold` takes `Math.min` across the
 * item, its ammo and the actor's `weaponCriticalThreshold` flag. What it buys is a
 * row the GM can open and set to 18 by hand for a Champion, or disable outright,
 * without touching the damage rider.
 *
 * A change with no `effect` goes into the base group, which is the effect named
 * after the upgrade itself. That group is always returned, even empty: it is how
 * the module records that the upgrade is installed at all, which is what keeps
 * Scope, Carry Strap, Bayonet and Smartgun System visible on the weapon. A named
 * group whose every change was excluded by a `when` clause is dropped instead —
 * an effect with no changes and a rider's name claims a rule that isn't there.
 *
 * @param {object} modProps - A mod item's `flags.cyberpunk5e.modification_props`
 * @param {Item} weapon - The weapon as it stands before the upgrade is applied
 * @returns {Array<[string|null, object[]]>} `[effectName, changes]` pairs, base
 *          group first, each change stripped of its `effect` field
 */
function groupEnchantmentChanges(modProps, weapon, options = {}) {
    // Seeded with the base group so it exists even when every change is named.
    const groups = new Map([[null, []]]);

    for (const resolved of resolveEnchantmentChanges(modProps, weapon, options)) {
        const { effect = null, ...change } = resolved;
        if (!groups.has(effect)) groups.set(effect, []);
        groups.get(effect).push(change);
    }

    return [...groups].filter(([effect, changes]) => effect === null || changes.length > 0);
}

/**
 * Builds the enchantment ActiveEffect data for installing or attaching an upgrade.
 *
 * One upgrade can produce several effects — see {@link groupEnchantmentChanges}
 * for why — so this returns an array. Every effect in it shares the same `origin`
 * and the same `flags.cyberpunk5e.prop_name`, which is what keeps them one
 * upgrade as far as removal and slot accounting are concerned: slots are counted
 * from `flags.cyberpunk5e.mods`, never from the effect list, so an upgrade writing
 * two effects still costs exactly one slot.
 *
 * An upgrade with no stat changes at all (Scope, Carry Strap, Bayonet, Smartgun System)
 * still gets an effect, with an empty change list. It costs nothing, and it means
 * the weapon's effects list shows every upgrade it carries — including the ones
 * whose rules are played out at the table.
 *
 * @param {Item} mod
 * @param {Item} weapon - The weapon as it stands before the upgrade is applied
 * @param {string} displayName - The mod's name, without any bracketed suffix
 * @returns {object[]} ActiveEffect creation data, or empty if no valid origin
 */
function buildModEnchantment(mod, weapon, displayName) {
    const modProps = mod.flags.cyberpunk5e.modification_props;
    const origin = getModOriginUuid(mod, weapon);

    if (!origin) {
        console.error(`cyberpunk-5e | no usable origin for "${modProps.prop_name}";`
            + ` an enchantment without an origin is inert, so none was written.`);
        return [];
    }

    return groupEnchantmentChanges(modProps, weapon).map(([effectName, changes]) => ({
        name: effectName ? `${displayName}: ${effectName}` : displayName,
        img: mod.img,
        origin,
        disabled: false,
        // An item effect with `transfer: true` is copied onto the actor. An
        // enchantment modifies the item it sits on and must not transfer.
        transfer: false,
        changes,
        flags: {
            // The entire marker dnd5e uses to recognise an enchantment.
            dnd5e: { type: "enchantment" },
            // How this module finds the effect again when the upgrade is removed.
            // Shared by every effect of one upgrade, so removal takes them all.
            cyberpunk5e: { prop_name: modProps.prop_name }
        }
    }));
}

/**
 * Writes an upgrade's enchantment(s) onto a weapon, in one create call so the
 * weapon's data is only rebuilt once.
 * @param {Item} weapon
 * @param {object[]|null} effectsData - From {@link buildModEnchantment}
 * @returns {Promise<number>} How many effects were created
 */
async function writeModEnchantment(weapon, effectsData) {
    const effects = (effectsData ?? []).filter(effect => effect);
    if (effects.length === 0) return 0;
    // Created with default options: passing `keepOrigin: false` would make
    // `_preCreate` rewrite `origin` to the weapon's own uuid, which
    // `isAppliedEnchantment` rejects.
    await weapon.createEmbeddedDocuments("ActiveEffect", effects);
    return effects.length;
}

/**
 * Is this ActiveEffect an enchantment?
 *
 * dnd5e 3.x marked enchantments with `flags.dnd5e.type === "enchantment"`. dnd5e
 * 4.x promoted them to a real document subtype, and `ActiveEffect5e
 * ._initializeSource()` rewrites the flag form into `type` on construction —
 * *deleting the flag as it goes*. So an effect this module wrote with the flag
 * comes back carrying `type` and no flag, and a predicate that only knows the
 * flag matches nothing. Both forms are accepted because the flag is still what
 * gets written at creation time; the system translates it, we do not.
 *
 * @param {ActiveEffect} effect
 * @returns {boolean}
 */
function isEnchantment(effect) {
    return effect?.type === "enchantment"
        || effect?.flags?.dnd5e?.type === "enchantment";
}

/**
 * Copies an upgrade's own activities onto the weapon it is being applied to.
 *
 * Some upgrades grant an action rather than a stat change — High Impact Shots'
 * extra 1d6 is a roll the player makes when the target is close enough, not
 * damage every attack should carry. An ActiveEffect cannot express that, so the
 * upgrade carries a real dnd5e activity on its own item and this copies it over.
 * Authoring it on the mod item rather than as JSON in a flag means it is
 * editable on the upgrade's own sheet, like any other activity.
 *
 * Each copy gets a fresh `_id`, because the same upgrade can be installed on
 * more than one weapon and an activity id has to be unique within its item.
 *
 * The copies are registered in `flags.dnd5e.riders.activity`, which is how
 * `Item5e#use()` decides what to leave out of its activity picker. Without it,
 * attacking with the weapon would ask "Attack or High Impact Shots?" every
 * single time. Players reach the granted activity from the weapon's chat card
 * instead, the way Bullet Storm and Spray already work.
 *
 * **Only activities the upgrade marks as riders are copied**, and the mod item's
 * own `flags.dnd5e.riders.activity` is that marker — the same flag that stops
 * the template from firing when a player clicks the upgrade in inventory. The
 * alternative, copying everything on `mod.system.activities`, is wrong: dnd5e
 * invents an activity for any 3.x item carrying an `actionType`, and in this
 * pack that is the Bayonet, whose attack belongs to the bayonet itself and must
 * not be grafted onto the gun it is clamped to.
 *
 * @param {Item} weapon
 * @param {Item} mod
 * @param {string} propName
 * @returns {Promise<string[]>} The ids of the activities written to the weapon
 */
async function grantModActivities(weapon, mod, propName) {
    const grantable = mod.flags?.dnd5e?.riders?.activity ?? [];
    if (grantable.length === 0) return [];

    const granted = {};
    const ids = [];

    for (const id of grantable) {
        const activity = mod.system.activities?.get(id);
        if (!activity) continue;
        const data = activity.toObject();
        data._id = foundry.utils.randomID();
        granted[data._id] = data;
        ids.push(data._id);
    }
    if (ids.length === 0) return [];

    const byProp = { ...(weapon.flags?.cyberpunk5e?.granted_activities ?? {}) };
    byProp[propName] = ids;

    // `flags.dnd5e.riders.activity` is deliberately not written here. dnd5e owns
    // it — see reassertCardActivityRiders() — and any update touching
    // `system.activities` recomputes it from scratch, discarding whatever the
    // caller passed in the same breath. `card_activities` is this module's
    // record, and the hook turns it into dnd5e's flag afterwards.
    await weapon.update({
        "system.activities": granted,
        "flags.cyberpunk5e.granted_activities": byProp,
        "flags.cyberpunk5e.card_activities": [...getCardActivityIds(weapon), ...ids]
    });

    return ids;
}

/**
 * The ids of a weapon's "card activities": activities it owns that belong on its
 * chat card rather than in the activity picker.
 *
 * Two kinds end up here. Some are authored on the weapon itself — a shotgun's
 * Scatter, whose dice replace the weapon's own when the target is close. Others
 * are copied on by an upgrade, like High Impact Shots. Both want the same
 * handling: a button on the card, and no part in the "which activity did you
 * mean?" prompt that two usable activities would otherwise trigger on every
 * single attack.
 *
 * @param {Item} weapon
 * @returns {string[]}
 */
function getCardActivityIds(weapon) {
    const ids = weapon?.flags?.cyberpunk5e?.card_activities;
    return Array.isArray(ids) ? ids.filter(id => typeof id === "string") : [];
}

/**
 * Keeps card activities registered as dnd5e riders, which dnd5e would otherwise
 * wipe on every activities update.
 *
 * `ActivitiesTemplate#preUpdateActivities()` recomputes
 * `flags.dnd5e.riders.activity` from the enchant *activities* on the item
 * whenever an update touches `system.activities`, and overwrites the flag with
 * the result. Nothing here grants activities that way — a weapon's Scatter is
 * authored on it, and an upgrade's is copied off the upgrade item — so dnd5e
 * finds no enchant activity to derive riders from and recomputes the flag to
 * empty, losing it in the very update that created the activity.
 *
 * `preUpdateItem` fires after that recompute, so re-asserting here wins. The
 * authority is this module's own `card_activities` list, read from the pending
 * update when it carries one so that revoking an upgrade does not re-register
 * the activity it is in the middle of removing.
 *
 * @param {Item} item - The item being updated
 * @param {object} changed - The pending differential update
 */
function reassertCardActivityRiders(item, changed) {
    if (!foundry.utils.hasProperty(changed, "system.activities")) return;

    const pending = foundry.utils.getProperty(changed, "flags.cyberpunk5e.card_activities");
    const ids = (Array.isArray(pending) ? pending : getCardActivityIds(item))
        .filter(id => typeof id === "string");
    if (!ids.length) return;

    const current = foundry.utils.getProperty(changed, "flags.dnd5e.riders.activity") ?? [];
    foundry.utils.setProperty(changed, "flags.dnd5e.riders.activity",
        [...new Set([...current.filter(id => typeof id === "string"), ...ids])]);
}

/**
 * Registers a new item's card activities as riders the moment it is created.
 *
 * {@link reassertCardActivityRiders} only covers updates, and dnd5e computes
 * `flags.dnd5e.riders.activity` nowhere on creation — so a shotgun dragged in
 * from the compendium arrived with its Scatter activity fully usable, and using
 * the weapon asked "Attack, or Scatter?" every time. This covers imports,
 * drag-and-drop and duplicates alike, without the pack having to carry a
 * dnd5e flag that dnd5e will recompute anyway.
 *
 * @param {Item} item - The item being created
 * @param {object} data - The creation data
 */
function registerCardActivityRidersOnCreate(item, data) {
    const ids = getCardActivityIds(item);
    if (!ids.length) return;
    item.updateSource({ "flags.dnd5e.riders.activity": ids });
}

Hooks.once("init", () => {
    Hooks.on("preCreateItem", registerCardActivityRidersOnCreate);
    Hooks.on("preUpdateItem", reassertCardActivityRiders);
});

/**
 * Removes the activities a given upgrade granted to a weapon.
 *
 * The record in `flags.cyberpunk5e.granted_activities` is what makes this
 * possible: the ids were randomised on the way in, so there is nothing on the
 * activity itself tying it back to the upgrade that put it there.
 *
 * @param {Item} weapon
 * @param {string} propName
 * @returns {Promise<number>} How many activities were removed
 */
async function revokeModActivities(weapon, propName) {
    const ids = weapon.flags?.cyberpunk5e?.granted_activities?.[propName] ?? [];
    if (ids.length === 0) return 0;

    const riders = (weapon.flags?.dnd5e?.riders?.activity ?? []).filter(id => !ids.includes(id));

    const updates = {
        "flags.dnd5e.riders.activity": riders,
        // `-=` is Foundry's delete-key syntax. Flags are *merged* on update, so
        // writing the record back with this upgrade's key removed does nothing
        // at all — the key survives, and reassertCardActivityRiders() then keeps
        // re-registering an activity that no longer exists. Assigning null to an
        // activity would be worse than useless: it leaves the key in place with
        // a null body.
        [`flags.cyberpunk5e.granted_activities.-=${propName}`]: null,
        // An array flag *is* replaced wholesale, so this one is a plain write.
        "flags.cyberpunk5e.card_activities":
            getCardActivityIds(weapon).filter(id => !ids.includes(id))
    };
    for (const id of ids) updates[`system.activities.-=${id}`] = null;

    await weapon.update(updates);
    return ids.length;
}

/**
 * Deletes the enchantment(s) a given upgrade wrote onto a weapon.
 *
 * This is the whole of "undoing" an upgrade: the weapon's stored data was never
 * modified, so there is no inverse arithmetic and nothing to round-trip.
 *
 * **Why the flags are read directly rather than with `getFlag`.** Foundry
 * validates a flag scope against the active package ids, and this module's id is
 * `cyberpunk-5e` while its flag namespace is `cyberpunk5e` — no hyphen. So
 * `getFlag("cyberpunk5e", ...)` throws "Flag scope is not valid or not currently
 * active", which took out every removal path at once: the chat card's Detach, the
 * weapon sheet's ✕, and the GM's permanent uninstall. Writing the flag is not
 * validated the same way, so it only ever failed on the way back out. Every other
 * read in this module already goes through the document's own `flags` object;
 * these were the only two `getFlag` calls in the codebase.
 *
 * @param {Item} weapon
 * @param {string} propName
 * @returns {Promise<number>} How many effects were deleted
 */
async function removeModEnchantment(weapon, propName) {
    const ids = weapon.effects
        .filter(effect =>
            isEnchantment(effect)
            && effect.flags?.cyberpunk5e?.prop_name === propName)
        .map(effect => effect.id);

    if (ids.length > 0) await weapon.deleteEmbeddedDocuments("ActiveEffect", ids);
    return ids.length;
}

// ─── Install / attach / detach ────────────────────────────────────────────────

/**
 * Installs a permanent modification: writes its enchantment, appends its
 * description block, records its prop_name, and consumes the mod item.
 *
 * Nothing is left in inventory — no granted feature, no source item. The weapon
 * is modified, and that's it.
 *
 * @param {Actor} actor
 * @param {Item} mod
 * @param {Item} weapon
 * @param {{modName: string, weaponName: string, propName: string}} names
 * @returns {Promise<string>} Chat message describing what happened
 */
async function installModification(actor, mod, weapon, { modName, weaponName, propName }) {
    const installed = (weapon.flags.cyberpunk5e.mods ?? []).concat([propName]);

    // Built from the weapon's pre-install state, which is what makes a `when`
    // clause see the weapon as it was.
    const effectsData = buildModEnchantment(mod, weapon, modName);

    await writeModEnchantment(weapon, effectsData);
    // Before the mod item is consumed below, while its activities are still
    // readable.
    await grantModActivities(weapon, mod, propName);
    await weapon.update({
        "flags.cyberpunk5e.mods": installed,
        "name": buildWeaponDisplayName(weaponName, installed),
        "system.description.value":
            (weapon.system.description.value ?? "") + buildModDescriptionBlock(mod, modName)
    });

    if (mod.system.quantity > 1) {
        await mod.update({ "system.quantity": mod.system.quantity - 1 });
    } else {
        await mod.delete();
    }

    return `${actor.name} installed ${modName} onto ${weaponName}.`;
}

/**
 * Attaches an attachment: writes its enchantment, records its prop_name, and
 * renames both the weapon and the attachment item, which stays in inventory
 * because it is a physical object you detach and keep.
 *
 * @param {Actor} actor
 * @param {Item} mod
 * @param {Item} weapon
 * @param {{modName: string, weaponName: string, propName: string}} names
 * @returns {Promise<string>} Chat message describing what happened
 */
async function attachAttachment(actor, mod, weapon, { modName, weaponName, propName }) {
    const installed = (weapon.flags.cyberpunk5e.mods ?? []).concat([propName]);
    const effectsData = buildModEnchantment(mod, weapon, modName);

    await writeModEnchantment(weapon, effectsData);
    await grantModActivities(weapon, mod, propName);
    await weapon.update({
        "flags.cyberpunk5e.mods": installed,
        "name": buildWeaponDisplayName(weaponName, installed)
    });
    await mod.update({
        "flags.cyberpunk5e.modification_props.applied": true,
        "flags.cyberpunk5e.modification_props.applied_to": weapon.id,
        "name": `${modName} [Attached to ${weaponName}]`
    });

    return `${actor.name} attached ${modName} to ${weaponName}.`;
}

/**
 * Detaches an attachment: deletes its enchantment, drops its prop_name, and
 * restores both names. No inverse operation is performed on any stat, so the
 * weapon returns to exactly its prior state.
 *
 * @param {Actor} actor
 * @param {Item} mod
 * @param {Item} weapon
 * @param {{modName: string, weaponName: string, propName: string}} names
 * @returns {Promise<string>} Chat message describing what happened
 */
async function detachAttachment(actor, mod, weapon, { modName, weaponName, propName }) {
    const installed = (weapon.flags.cyberpunk5e.mods ?? []).filter(m => m !== propName);

    await removeModEnchantment(weapon, propName);
    await revokeModActivities(weapon, propName);
    await weapon.update({
        "flags.cyberpunk5e.mods": installed,
        "name": buildWeaponDisplayName(weaponName, installed)
    });
    await mod.update({
        "flags.cyberpunk5e.modification_props.applied": false,
        "flags.cyberpunk5e.modification_props.applied_to": null,
        "name": modName
    });

    return `${actor.name} detached ${modName} from ${weaponName}.`;
}

/**
 * Applies or detaches an upgrade, updating the weapon's enchantments, flags and
 * name. Routes to one of {@link installModification}, {@link attachAttachment} or
 * {@link detachAttachment}.
 *
 * @param {Actor} actor
 * @param {Item} mod
 * @param {Item} weapon
 * @returns {Promise<string>} Chat message describing what happened
 */
async function applyModToWeapon(actor, mod, weapon) {
    const modProps = mod.flags.cyberpunk5e.modification_props;
    const propName = modProps.prop_name;
    const weaponName = getWeaponBaseName(weapon);
    const modName = CyberpunkCommon.getBaseName(mod.name);

    registerUpgradeType(modProps, modName, getModOriginUuid(mod, weapon));

    const names = { modName, weaponName, propName };
    const installed = weapon.flags.cyberpunk5e.mods ?? [];

    if (!isAttachment(modProps)) return installModification(actor, mod, weapon, names);
    if (installed.includes(propName)) return detachAttachment(actor, mod, weapon, names);
    return attachAttachment(actor, mod, weapon, names);
}

/**
 * Removes an installed upgrade from a weapon without going through the mod item.
 *
 * This is the GM repair path behind the item sheet's remove button, not a
 * legitimate player action — a modification is permanent, and the item sheet only
 * offers the button for one to a GM. No item is handed back; what it does is make
 * the weapon consistent again: the enchantment goes, the description block goes,
 * the prop_name goes, and if the upgrade was an attachment whose item is still
 * sitting in inventory flagged as attached, that item is released too.
 *
 * @param {Item} weapon
 * @param {string} propName
 * @returns {Promise<void>}
 */
async function removeInstalledUpgrade(weapon, propName) {
    await removeModEnchantment(weapon, propName);
    await revokeModActivities(weapon, propName);

    const installed = (weapon.flags.cyberpunk5e?.mods ?? []).filter(m => m !== propName);
    const updates = {
        "flags.cyberpunk5e.mods": installed,
        "name": buildWeaponDisplayName(getWeaponBaseName(weapon), installed)
    };

    const description = weapon.system?.description?.value ?? "";
    const stripped = removeModDescriptionBlock(description, propName);
    if (stripped !== description) updates["system.description.value"] = stripped;

    await weapon.update(updates);
    await releaseAttachmentItem(weapon, propName);
}

/**
 * Clears the attached state from any mod item on the weapon's actor that still
 * believes it is bolted to this weapon. Only reachable from
 * {@link removeInstalledUpgrade}; the normal detach path updates the item itself.
 *
 * @param {Item} weapon
 * @param {string} propName
 * @returns {Promise<void>}
 */
async function releaseAttachmentItem(weapon, propName) {
    const actor = weapon.actor;
    if (!actor) return;

    for (const item of actor.items) {
        const props = item.flags?.cyberpunk5e?.modification_props;
        if (props?.prop_name !== propName) continue;
        if (!props.applied || props.applied_to !== weapon.id) continue;

        await item.update({
            "flags.cyberpunk5e.modification_props.applied": false,
            "flags.cyberpunk5e.modification_props.applied_to": null,
            "name": CyberpunkCommon.getBaseName(item.name)
        });
    }
}

// ─── Dialog ───────────────────────────────────────────────────────────────────

/**
 * Handles the apply dialog's confirmation — applies the mod to the weapon the
 * player picked and says so in chat.
 *
 * Nothing is charged here and nothing is checked against the character's purse.
 * Every upgrade carries a flat price, so the mod item is bought at the table like
 * any other piece of gear; bolting it on afterwards is just an action, and the
 * module has no business gating an action on a wallet.
 *
 * @param {jQuery} html - Dialog HTML
 * @param {Actor} actor
 * @param {Item} mod
 */
async function applyModDialog(html, actor, mod) {
    const selectedWeaponId = html.find('[name="weaponSelect"]')[0].value;
    if (!mod || !selectedWeaponId) return;

    const selectedWeapon = actor.items.get(selectedWeaponId);
    if (!selectedWeapon) return;

    const message = await applyModToWeapon(actor, mod, selectedWeapon);
    await ChatMessage.create({ content: message });
}

/**
 * Relabels the dialog's confirm button to the verb for what it is about to do,
 * so a button that will take an attachment off does not read "Attach" — or, in
 * the Modify Weapon macro, the bare "Apply" it starts with before a mod has been
 * chosen.
 *
 * The buttons live in the dialog's frame, outside the content jQuery handed to
 * `render`, hence the walk up to the application element. Both lookups are
 * tolerated as missing: a relabelled button is a nicety, and the module must not
 * throw out of a change handler if Foundry's dialog markup moves.
 *
 * @param {jQuery} html - Dialog HTML
 * @param {string} label
 */
function setApplyButtonLabel(html, label) {
    const selector = 'button[data-button="apply"]';
    const button = html.closest?.(".app")?.find?.(selector)?.[0] ?? html.find(selector)?.[0];
    if (button) button.textContent = label;
}

/**
 * Updates the confirm button and the warning label when the weapon selection
 * changes — so the dialog says what it is about to do before the player commits
 * to it.
 *
 * The one thing worth warning about is permanence: a modification cannot be
 * taken off again, and it eats one of a finite number of slots, so the player is
 * told which slot before they confirm. Everything else the dialog used to say
 * was about money, which the module no longer touches.
 *
 * @param {jQuery} html - Dialog HTML
 * @param {Actor} actor
 * @param {Item} mod
 */
function updateApplyModDisplay(html, actor, mod) {
    const weaponId = html.find('[name="weaponSelect"]')[0].value;
    const weapon = actor.items.get(weaponId);
    if (!weapon) return;

    setApplyButtonLabel(html, applyActionLabel(mod, weapon));

    const warningLabel = html.find('[id="warningLabel"]')[0];
    if (isDetachTarget(mod, weapon)) {
        // Nothing to warn about: a detach is the reversible half of a reversible
        // upgrade. Clearing the label matters because the player may have just
        // been looking at a permanence warning for another weapon.
        warningLabel.innerHTML = '<p></p>';
    } else if (!isAttachment(mod.flags.cyberpunk5e.modification_props)) {
        const slots = weapon.flags.cyberpunk5e.mod_slots ?? CP_DEFAULT_MOD_SLOTS;
        const used = countInstalledModifications(weapon);
        warningLabel.innerHTML = `<p>Warning: This modification is permanent! (slot ${used + 1} of ${slots})</p>`;
    } else {
        warningLabel.innerHTML = '<p></p>';
    }
}

// ─── Bullet Storm ─────────────────────────────────────────────────────────────

/**
 * Bullet Storm is the one upgrade whose rule is an *action*, not a stat change:
 * it gives the host weapon a second thing it can do. Its `enchant.changes` are
 * therefore empty — there is nothing on the weapon to modify — and everything
 * below exists to build, on demand, a throwaway item that represents that one
 * action so dnd5e's own chat card can roll it.
 *
 * Why a throwaway item and not a real one. dnd5e 3.3.1 has exactly one activity
 * per item; a second activation on the weapon is a 4.x feature. Giving the actor
 * a real Bullet Storm item instead would mean a document to create, keep in sync
 * with the host weapon's damage and range, hide from inventory, and clean up when
 * the weapon is sold or the mod list changes — four failure modes for one button.
 *
 * What makes the throwaway work is `flags.dnd5e.itemData` on the chat message.
 * `Item5e._onChatCardAction` resolves the item behind a card like this:
 *
 *     const storedData = message.getFlag("dnd5e", "itemData");
 *     let item = storedData ? new this(storedData, {parent: actor})
 *                           : actor.items.get(card.dataset.itemId);
 *
 * so a card that carries its whole item inline reconstructs it on every click.
 * The system uses this for consumables destroyed on use, which is why the data
 * built here is a `consumable` — `displayCard()` embeds `itemData` by itself for
 * a consumable that is not in `actor.items`, and the flag passed explicitly on
 * use is belt and braces over that.
 *
 * The item is constructed with `{ parent: actor }` and never embedded. That
 * parent is load-bearing twice over: `Item#testUserPermission` delegates to the
 * parent when `isEmbedded` is true, and `isEmbedded` is `!!(parent &&
 * parentCollection)` — both true for an unembedded document with a parent — so
 * `use()`'s `this.isOwner` check passes; and `getSaveDC()` only computes a DC
 * when `isOwned`, reading the scaling ability's DC off the actor.
 */

/** The prop_name the pack item records, and the key weapons carry in `mods`. */
const CP_BULLET_STORM_PROP = "bullet-storm";

/** Bullet Storm's own icon, so the card is recognisable as this mod's. */
const CP_BULLET_STORM_ICON =
    "modules/cyberpunk-5e/assets/weapon_icons/modification_icons/bullet_storm.png";

/**
 * The rule, restated on the generated card.
 *
 * It is duplicated from the pack item's description rather than read off it
 * because the mod document is gone by the time the button is clicked — a
 * modification consumes its own item on install, so there is nothing on the
 * actor to read. The recharge paragraph matters most: the module tracks no
 * cooldown, so the card is the only place the table is told to roll the d6.
 */
const CP_BULLET_STORM_RULE = "<p>Each creature in the cone must make a Dexterity"
    + " saving throw. A creature takes damage equal to twice the weapon's damage"
    + " dice on a failed save, or half as much on a successful one. The weapon's"
    + " magazine is then empty and must be reloaded.</p>"
    + "<p><em>Bullet Storm isn't an attack, so effects that modify attack or"
    + " damage rolls don't apply.</em></p>"
    + "<p>Once you use Bullet Storm, you can't use it again until it recharges. At"
    + " the start of each of your turns, roll a d6; on a 5 or 6, Bullet Storm"
    + " recharges. It also recharges when you finish a short or long rest.</p>";

/**
 * @param {Item} weapon
 * @returns {boolean} True if this weapon carries the Bullet Storm modification
 */
function weaponHasBulletStorm(weapon) {
    return (weapon?.flags?.cyberpunk5e?.mods ?? []).includes(CP_BULLET_STORM_PROP);
}

/**
 * Doubles the dice *count* of a bare dice term: "2d6" -> "4d6", "d10" -> "2d10".
 *
 * Deliberately narrow. "Twice the weapon's damage dice" is a dice-count rule, so
 * the only formula it can be applied to without inventing a reading is a single
 * bare dice term. `2 * (1d8 + 3)` doubles a flat bonus that is not a die, and
 * `2d6 + @mod` would double an ability modifier that Bullet Storm explicitly
 * does not get. Anything but a bare term returns null, and the caller surfaces
 * it to the player rather than guessing.
 *
 * Every firearm damage part in this pack is a bare term ("2d6", "2d10"), so the
 * null branch is for a part some other upgrade or a homebrew weapon introduced.
 *
 * @param {string} formula
 * @returns {string|null} The doubled formula, or null if it cannot be doubled
 */
function doubleDamageDice(formula) {
    const match = /^\s*(\d*)\s*d\s*(\d+)\s*$/i.exec(String(formula ?? ""));
    if (!match) return null;
    const count = match[1] === "" ? 1 : Number(match[1]);
    if (!Number.isInteger(count) || count <= 0) return null;
    return `${count * 2}d${match[2]}`;
}

/**
 * The ability whose modifier scales the Bullet Storm DC: "the ability modifier
 * you use for attack rolls with this weapon".
 *
 * `item.abilityMod` is dnd5e's *resolved* answer (`WeaponData#abilityMod`): the
 * weapon's own `system.ability` if set, else the type default — "dex" for
 * simpleR/martialR, and the better of str/dex for a finesse weapon. Every
 * firearm in this pack leaves `system.ability` empty, so hardcoding "dex" would
 * read correctly today and silently wrong the moment an upgrade sets the ability
 * (High Impact Shots is a Strength-requirement mod) or a character wields one of
 * these through some finesse-granting effect. Asking the weapon is the only
 * answer that tracks the weapon.
 *
 * The fallbacks exist for a weapon document that has not had derived data
 * prepared (a raw pack object in a test, say), where the getter is absent.
 *
 * @param {Item} weapon
 * @returns {string} A dnd5e ability key
 */
function getBulletStormSaveAbility(weapon) {
    const resolved = weapon?.abilityMod ?? weapon?.system?.abilityMod ?? weapon?.system?.ability;
    return (typeof resolved === "string" && resolved) ? resolved : "dex";
}

/**
 * Half the weapon's normal range, rounded down, in feet.
 * @param {Item} weapon
 * @returns {number} A non-negative integer
 */
function getBulletStormConeLength(weapon) {
    const range = Number(weapon?.system?.range?.value);
    if (!Number.isFinite(range) || range <= 0) return 0;
    return Math.floor(range / 2);
}

/**
 * Where the weapon's magazine stands against Bullet Storm's requirement.
 *
 * Reported, never enforced. The rule wants "more than half of its reload
 * capacity remaining", which for a capacity of 20 is 11 rounds, not 10 — hence
 * the `+ 1`. The player is shown both numbers and then decides; see
 * `bulletStormButtonListener()`.
 *
 * Both numbers come from the weapon's own `system.uses` — see
 * {@link getMagazineStatus} — so they agree with what the sheet shows and with
 * what an attack spends, by construction rather than by bookkeeping.
 *
 * @param {Actor} actor
 * @param {Item} weapon
 * @returns {{current: number, capacity: number, required: number, sufficient: boolean}}
 */
function getBulletStormAmmoStatus(actor, weapon) {
    const { current, capacity } = getMagazineStatus(weapon);
    const required = Math.floor(capacity / 2) + 1;

    return { current, capacity, required, sufficient: current >= required };
}

/**
 * Builds the in-memory item that represents one use of Bullet Storm with this
 * weapon. Nothing is written anywhere; the caller instantiates it as a temporary
 * document and hands the same object to the chat message as
 * `flags.dnd5e.itemData`.
 *
 * The field choices that carry the rule:
 *
 *   • `actionType: "save"` — there is no attack roll, so the card gets no attack
 *     button and no attack bonus is ever applied.
 *   • `save.scaling` set to an *ability key* rather than "spell" or "flat" makes
 *     `getSaveDC()` read `actor.system.abilities[key].dc`, which dnd5e prepares
 *     as `8 + mod + proficiency`. That is the rule's DC exactly, with no formula
 *     to keep in sync, and it is why the ability is resolved off the weapon.
 *   • `save.ability: "dex"` is the save the *target* rolls, and is fixed by the
 *     rule; it is not the same thing as the scaling ability above.
 *   • damage parts are doubled dice with no `@mod`, because dnd5e only adds an
 *     ability modifier to damage when the formula asks for it.
 *   • `activation.type: "action"` is also what makes `hasAreaTarget` true
 *     (`isActive && target.type in areaTargetTypes`), which is what puts the
 *     Place Template button on the card.
 *   • `uses` and `consume` are left empty so `use()` finds nothing to consume.
 *     That matters more than it looks: `Item5e#consume` commits its updates with
 *     `item.update()`, and this item has no database row to update.
 *
 * @param {Item} weapon - The host weapon, with derived data prepared
 * @returns {{data: object, cone: number, ability: string, warnings: string[]}}
 */
function buildBulletStormItemData(weapon) {
    const warnings = [];
    const cone = getBulletStormConeLength(weapon);
    const ability = getBulletStormSaveAbility(weapon);

    if (cone <= 0) {
        warnings.push("This weapon has no normal range, so the cone has no length."
            + " Pick one with the GM.");
    }

    const sourceParts = weapon?.system?.damage?.parts ?? [];
    const parts = sourceParts.map(([formula, type]) => {
        const doubled = doubleDamageDice(formula);
        if (doubled !== null) return [doubled, type];
        // Surfaced, not silently dropped and not guessed at: the player sees the
        // part they have to double by hand, and still gets the rest of the card.
        warnings.push(`Could not double "${formula}" — it is not a plain dice`
            + ` term. It is listed on the card unchanged; double its dice by hand.`);
        return [formula, type];
    });

    if (!parts.length) {
        warnings.push("This weapon has no damage parts, so Bullet Storm deals no"
            + " damage on its own.");
    }

    const data = buildConeSaveItemData(weapon, {
        name: `Bullet Storm [${CyberpunkCommon.getBaseName(weapon.name)}]`,
        img: CP_BULLET_STORM_ICON,
        cone,
        ability,
        parts,
        activation: "action",
        intro: `<p>You empty ${weapon.name}'s magazine in a ${cone}-foot`
            + ` cone in front of you.</p>`,
        rule: CP_BULLET_STORM_RULE,
        flagKey: "bullet_storm"
    });

    return { data, cone, ability, warnings };
}

/**
 * The item data shared by every cone-and-save card this module builds in memory
 * — Bullet Storm and the flamethrower's Spray. They differ only in their name,
 * icon, prose, cone length, damage parts and activation; everything that makes
 * the card behave is the same, and had to stay that way, so it lives here once.
 *
 * The field choices that carry the rules are documented on
 * {@link buildBulletStormItemData}; the short version is that `actionType:
 * "save"` removes the attack roll, `save.scaling` names an ability so dnd5e
 * computes 8 + mod + proficiency itself, `activation.type` has to be non-empty
 * or `hasAreaTarget` is false and the cone disappears, and `uses`/`consume` stay
 * empty because `Item5e#consume` would try to `update()` a document that has no
 * row to update.
 *
 * @param {Item} weapon - The host weapon, with derived data prepared
 * @param {object} spec
 * @returns {object} ActiveEffect-free item data, ready for a temporary Item
 */
function buildConeSaveItemData(weapon, spec) {
    return {
        name: spec.name,
        type: "consumable",
        img: spec.img,
        effects: [],
        system: {
            description: { value: `${spec.intro}${spec.rule}` },
            // dnd5e's ConsumableData declares `type` as an ItemTypeField whose
            // initial value is "potion", so leaving it out does not give a blank
            // subtitle — it gives a card headed "Potion". "trinket" is the same
            // catch-all the weapon upgrade items themselves use.
            type: { value: "trinket", subtype: "", baseItem: "" },
            quantity: 1,
            activation: { type: spec.activation, cost: 1, condition: "" },
            target: { value: spec.cone, width: null, units: "ft", type: "cone", prompt: true },
            range: { value: null, long: null, units: "self" },
            uses: { value: null, max: "", per: null, recovery: "", autoDestroy: false },
            consume: { type: "", target: null, amount: null },
            ability: null,
            actionType: "save",
            attackBonus: "",
            damage: { parts: spec.parts, versatile: "" },
            formula: "",
            save: { ability: "dex", dc: null, scaling: spec.ability }
        },
        flags: {
            // Stamped so another module — or a later version of this one — can
            // tell this card apart from a real consumable being used.
            cyberpunk5e: { [spec.flagKey]: { weaponId: weapon.id ?? null } }
        }
    };
}

// ─── Native Enchant ───────────────────────────────────────────────────────────

/**
 * prop_name -> the mod item's own `modification_props`.
 *
 * Needed because the rules have to be consulted from
 * {@link resolveModEnchantmentChanges}, which runs inside Foundry's
 * `preCreateActiveEffect` hook. That hook is **synchronous** — a `false` return
 * has to reach Foundry before the document is created — and by then the mod item
 * may be a compendium document that `fromUuidSync()` would hand back as a bare
 * index entry with no flags on it. A map filled at startup answers the question
 * without a lookup at all.
 */
const CP_UPGRADE_PROPS = new Map();

/**
 * Why this upgrade cannot go on this weapon, as reasons a player can read.
 *
 * The single source of truth for whether an upgrade is allowed. It is phrased as
 * reasons rather than a boolean because `dnd5e.canEnchant` shows its errors to
 * the player, and "no valid targets" with no explanation was the worst part of
 * the old dialog. {@link filterWeaponsForMod} asks the same question and simply
 * ignores the text.
 *
 * The order matters: the cheapest and most specific checks come first, so a
 * weapon that already carries this upgrade says so rather than reciting its
 * category requirements.
 *
 * @param {object} modProps - A mod item's `flags.cyberpunk5e.modification_props`
 * @param {Item} weapon
 * @returns {string[]} Empty when the upgrade is allowed
 */
function modEnchantmentErrors(modProps, weapon) {
    const reqs = modProps?.requirements ?? {};
    const propName = modProps?.prop_name;
    const name = CP_UPGRADE_NAMES.get(propName) ?? propName ?? "This upgrade";
    const errors = [];

    if (weapon?.type !== "weapon") return [`${name} can only go on a weapon.`];
    if (weapon.flags?.cyberpunk5e?.modification_props) {
        return [`${name} cannot be installed onto another upgrade.`];
    }

    const installed = weapon.flags?.cyberpunk5e?.mods ?? [];

    if (installed.includes(propName)) {
        errors.push(`${weapon.name} already has ${name}.`);
    }

    // One physical object cannot be bolted to a second gun while it is still on
    // the first. It comes off from the weapon's own Effects tab.
    const appliedTo = modProps?.applied && modProps?.applied_to;
    if (appliedTo && (appliedTo !== weapon.id)) {
        errors.push(`${name} is still attached to another weapon.`);
    }

    if (!isAttachment(modProps)) {
        const slots = weapon.flags?.cyberpunk5e?.mod_slots ?? CP_DEFAULT_MOD_SLOTS;
        const used = countInstalledModifications(weapon);
        if (used >= slots) {
            errors.push(`${weapon.name} has no modification slots left (${used} of ${slots} used).`);
        }
    }

    const clash = upgradeConflicts(propName, installed, reqs.conflicts ?? []);
    if (clash) {
        errors.push(`${name} cannot share a weapon with`
            + ` ${CP_UPGRADE_NAMES.get(clash) ?? clash}.`);
    }

    // `restrictions.allowMagical` would cover this natively, and is also set in
    // pack data — this is here so the reason reads the same as the others when
    // several fail at once.
    if (modProps?.allow_magical === false && weaponHasProperty(weapon, "mgc")) {
        errors.push(`${name} cannot go on a magical weapon.`);
    }

    if (!weaponMatchesPredicate(weapon, reqs)) {
        errors.push(`${weapon.name} does not meet ${name}'s requirements.`);
    }

    return errors;
}

/**
 * Enforces a cyberpunk upgrade's requirements when its Enchant activity is used.
 *
 * **Gated on the mod item, deliberately.** `dnd5e.canEnchant` fires for every
 * enchantment in the world, and Artificer Infusions, *Magic Weapon* and the Forge
 * Cleric's Blessing of the Forge all use Enchant legitimately. The first line
 * returns for anything that is not one of this module's upgrades, so none of them
 * ever meets a mod slot.
 *
 * The errors are plain `Error` objects rather than dnd5e's `EnchantmentError`,
 * which is not exported onto `globalThis.dnd5e`; only `.message` is read.
 *
 * @param {Activity} activity - The enchant activity being used
 * @param {Item} item - The weapon it would be applied to
 * @param {Error[]} errors - Mutable; anything pushed here blocks the enchantment
 */
function gateModEnchantment(activity, item, errors) {
    const modProps = activity?.item?.flags?.cyberpunk5e?.modification_props;
    if (!modProps?.prop_name) return;

    for (const reason of modEnchantmentErrors(modProps, item)) {
        errors.push(new Error(reason));
    }
}

/**
 * Fills in an upgrade's change list as the enchantment lands on a weapon.
 *
 * The one piece of this that an authored ActiveEffect genuinely cannot do.
 * `{{ }}` templates are resolved against the **target**, and a `when`
 * clause is a condition evaluated against the weapon as it stands *before* the
 * upgrade applies — see {@link resolveEnchantmentChanges}. Static change data
 * cannot see any of that, so the effects are authored with an empty list and it
 * is written here, where the weapon is finally known.
 *
 * `effect.parent` is the weapon: an enchantment is always created on an item, and
 * `ActiveEffect5e#_preCreate` refuses one whose parent is an Actor.
 *
 * Named groups (Mono-Edge's "Severing Strike") arrive as separate rider effects
 * and take their own group's changes; the base effect takes everything unnamed.
 *
 * @param {ActiveEffect} effect - The pending effect, with `updateSource` available
 */
function resolveModEnchantmentChanges(effect) {
    const mod = effect?.flags?.cyberpunk5e?.mod;
    if (!mod?.prop_name) return;

    const weapon = effect.parent;
    if (!(weapon instanceof Item)) return;

    const modProps = CP_UPGRADE_PROPS.get(mod.prop_name)?.modProps;
    if (!modProps) {
        console.warn(`cyberpunk-5e | no registered upgrade "${mod.prop_name}";`
            + " its enchantment will carry no changes.");
        return;
    }

    const group = mod.group ?? null;
    // The only caller that warns: this is the real install, with the weapon the
    // player actually chose. Every other caller is speculative.
    const changes = (groupEnchantmentChanges(modProps, weapon, { warn: true })
        .find(([name]) => name === group) ?? [null, []])[1];

    effect.updateSource({ changes });
}

/**
 * The mod item an applied enchantment came from, if it is still there.
 *
 * `origin` is the enchant activity's UUID — `Actor.x.Item.y.Activity.z` for an
 * actor-owned mod — so the item is the part before `.Activity`.
 *
 * @param {ActiveEffect} effect
 * @returns {Promise<Item|null>}
 */
async function getEnchantmentSourceItem(effect) {
    const uuid = String(effect?.origin ?? "");
    const itemUuid = uuid.split(".Activity.")[0];
    if (!itemUuid || itemUuid === uuid) return null;
    const doc = await fromUuid(itemUuid);
    return doc instanceof Item ? doc : null;
}

/**
 * Waits until an enchantment's riders have been created, when it has any.
 *
 * The ordering hazard this exists for: `ActiveEffect5e#_onCreate` awaits
 * `createRiderEnchantments()`, but Foundry does not await `_onCreate` before
 * firing the `createActiveEffect` hook, so by the time this module is called the
 * riders are still queued. `createRiderEnchantments()` resolves the mod item it
 * copies activities and effects *from*, so consuming that item first would lose
 * them.
 *
 * Deterministic in the only case that matters. An upgrade with no riders is not
 * waited on at all, which is 30 of the 32. The two that do have them — High
 * Impact Shots' granted activity, Mono-Edge's Severing Strike — announce
 * completion themselves: `addDependent()` writes `flags.dnd5e.dependents` once
 * the rider pass is done. The bounded wait is a backstop, and failing it is
 * harmless: the mod item simply stays in inventory.
 *
 * @param {ActiveEffect} effect
 * @returns {Promise<void>} Rejects when the wait ran out
 */
async function waitForEnchantmentRiders(effect) {
    // Does this upgrade nominate riders at all? Read it off the activity that
    // applied the effect rather than guessing: no riders, no wait.
    const source = await getEnchantmentSourceItem(effect);
    const enchant = source?.system?.activities?.getByType?.("enchant") ?? [];
    const nominates = enchant.some(a => a.effects.some(e =>
        (e._id === effect.id) && (e.riders.activity.size || e.riders.effect.size)));
    if (!nominates) return;

    for (let i = 0; i < 40; i++) {
        if (effect.getFlag("dnd5e", "dependents")?.length) return;
        await new Promise(resolve => setTimeout(resolve, 50));
    }
    console.warn("cyberpunk-5e | an upgrade's riders did not land in time;"
        + ` leaving ${source?.name ?? "the mod item"} in inventory.`);
    throw new Error("riders did not land");
}

/**
 * Records an upgrade on the weapon once its enchantment exists.
 *
 * Everything here is bookkeeping dnd5e has no opinion about: the installed list
 * that slot accounting is counted from, the bracketed name suffix, and a
 * modification's description block. The effect itself, its rider activities and
 * its rider effects are all native now, and deleting the effect takes the riders
 * with it — `ActiveEffect5e#_onDelete` deletes everything `addDependent()`
 * recorded.
 *
 * Only the **base** effect does this. A named group arrives as a second effect
 * for the same upgrade and must not count twice.
 *
 * @param {ActiveEffect} effect
 */
async function recordModEnchantment(effect) {
    const mod = effect?.flags?.cyberpunk5e?.mod;
    if (!mod?.prop_name || mod.group) return;

    const weapon = effect.parent;
    if (!(weapon instanceof Item) || !effect.isAppliedEnchantment) return;

    const propName = mod.prop_name;
    const installed = (weapon.flags?.cyberpunk5e?.mods ?? []).concat([propName]);
    if ((weapon.flags?.cyberpunk5e?.mods ?? []).includes(propName)) return;

    const registered = CP_UPGRADE_PROPS.get(propName);
    const displayName = CP_UPGRADE_NAMES.get(propName) ?? effect.name;
    const update = {
        "flags.cyberpunk5e.mods": installed,
        name: buildWeaponDisplayName(getWeaponBaseName(weapon), installed)
    };

    // A modification is permanent and leaves no item behind, so its rules have to
    // be legible from the weapon itself. An attachment keeps its own item, which
    // is where a player reads them.
    //
    // The shim is so {@link buildModDescriptionBlock} can be called with the
    // registry's record rather than a live document: by the time this runs the mod
    // item may be gone, and the function only ever wanted the prop_name and the
    // description HTML.
    if (registered && !isAttachment(registered.modProps)) {
        const shim = {
            flags: { cyberpunk5e: { modification_props: registered.modProps } },
            system: { description: { value: registered.description } }
        };
        update["system.description.value"] = (weapon.system.description?.value ?? "")
            + buildModDescriptionBlock(shim, displayName);
    }

    await weapon.update(update);

    const source = await getEnchantmentSourceItem(effect);
    if (!source || !registered) return;

    // An attachment is a physical object the player keeps, so it stays in
    // inventory and says where it went. A modification is consumed.
    if (isAttachment(registered.modProps)) {
        await source.update({
            "flags.cyberpunk5e.modification_props.applied": true,
            "flags.cyberpunk5e.modification_props.applied_to": weapon.id,
            name: `${displayName} [Attached to ${getWeaponBaseName(weapon)}]`
        });
        return;
    }

    try {
        await waitForEnchantmentRiders(effect);
    } catch {
        return;
    }

    if (source.system.quantity > 1) {
        await source.update({ "system.quantity": source.system.quantity - 1 });
    } else {
        await source.delete();
    }
}

/**
 * Takes an upgrade back off a weapon when its enchantment is deleted.
 *
 * The inverse of {@link recordModEnchantment}, and the reason removal needs no
 * button of its own: dnd5e already renders every enchantment on an item as a row
 * in its Effects tab, under "Active Enchantment", with a delete control.
 *
 * No stat is inverted, because none was ever written — the changes lived on the
 * effect, so they leave with it.
 *
 * @param {ActiveEffect} effect
 */
async function forgetModEnchantment(effect) {
    const mod = effect?.flags?.cyberpunk5e?.mod;
    if (!mod?.prop_name || mod.group) return;

    const weapon = effect.parent;
    if (!(weapon instanceof Item)) return;

    const propName = mod.prop_name;
    const current = weapon.flags?.cyberpunk5e?.mods ?? [];
    if (!current.includes(propName)) return;

    const installed = current.filter(m => m !== propName);
    await weapon.update({
        "flags.cyberpunk5e.mods": installed,
        name: buildWeaponDisplayName(getWeaponBaseName(weapon), installed),
        "system.description.value":
            removeModDescriptionBlock(weapon.system.description?.value ?? "", propName)
    });

    // An attachment that came off goes back to being a loose object.
    const source = await getEnchantmentSourceItem(effect);
    if (source?.flags?.cyberpunk5e?.modification_props?.applied) {
        await source.update({
            "flags.cyberpunk5e.modification_props.applied": false,
            "flags.cyberpunk5e.modification_props.applied_to": null,
            name: CP_UPGRADE_NAMES.get(propName) ?? CyberpunkCommon.getBaseName(source.name)
        });
    }
}

// ─── The enchantment tray ─────────────────────────────────────────────────────

/**
 * The upgrade a chat card is offering, if that card is one of ours.
 *
 * The gate for everything in this section. It keys on the mod item's own
 * `modification_props` flag, read off the message's associated item, so an
 * Artificer Infusion, *Magic Weapon* or the Forge Cleric's Blessing of the Forge
 * posts an untouched dnd5e card and none of the behaviour below ever sees them.
 *
 * @param {ChatMessage} message
 * @returns {object|null} The mod item's `modification_props`, or null
 */
function getCardModProps(message) {
    const modProps = message?.getAssociatedItem?.()
        ?.flags?.cyberpunk5e?.modification_props;
    return modProps?.prop_name ? modProps : null;
}

/**
 * Applies an upgrade from its chat card, with a confirmation and one use per card.
 *
 * Replaces `EnchantmentApplicationElement#_onDrop` for cyberpunk upgrade cards
 * only — see {@link patchEnchantmentTray}. The drag-and-drop, the tray and the
 * validation are all still dnd5e's; what this adds is the three things the native
 * flow has no room for:
 *
 *   **A confirmation.** A modification is consumed and cannot be given back, and
 *   a drop is one careless gesture. The dialog also names the weapon it landed
 *   on, which is worth having even for a reversible attachment: a mis-drop is
 *   otherwise silent.
 *
 *   **One application per card.** The native tray counts nothing — `maxTargets`
 *   is display only and `_onDrop` has no limit — so one card could enchant any
 *   number of weapons from a single use of the activity. A flag on the message
 *   makes a card spent once it has been used, which is the right scope: a card
 *   *is* one use. (The registry would be the wrong one — it is keyed by activity
 *   UUID for all time, so it would also refuse the second of a stack of two.)
 *
 * Everything after the confirmation is what the native handler does, minus the
 * concentration checks: no cyberpunk upgrade is a concentration effect, so the
 * flag they read is never set on these cards.
 *
 * @param {HTMLElement} element - The `<enchantment-application>` element
 * @param {DragEvent} event
 * @param {object} modProps - The mod item's `flags.cyberpunk5e.modification_props`
 */
async function applyModFromTray(element, event, modProps) {
    event.preventDefault();

    const message = element.chatMessage;
    const activity = element.enchantmentActivity;
    const mod = element.enchantmentItem;
    const effect = mod?.effects.get(message.getFlag("dnd5e", "use.enchantmentProfile"));
    const data = TextEditor.getDragEventData(event);
    if ((data?.type !== "Item") || !activity || !effect) return;

    const name = CP_UPGRADE_NAMES.get(modProps.prop_name) ?? mod.name;
    const attachment = isAttachment(modProps);

    // Read directly, never with `getFlag`: this module's id is `cyberpunk-5e`
    // while its flag namespace is `cyberpunk5e`, and Foundry validates the scope
    // against package ids — see the note above {@link removeModEnchantment}.
    if (message.flags?.cyberpunk5e?.modApplied) {
        ui.notifications?.warn(`${name} has already been applied from this card.`
            + " Use it again to apply another.");
        return;
    }

    const weapon = await Item.implementation.fromDropData(data);
    if (!weapon) return;

    // The same gate the native handler uses, which is {@link gateModEnchantment}
    // for our upgrades: asking before the dialog means a refusal costs the player
    // one notification rather than a dialog they have to dismiss.
    const errors = activity.canEnchant(weapon);
    if (errors?.length) {
        errors.forEach(err => ui.notifications.error(err.message, { console: false }));
        return;
    }

    if (!await confirmModApplication(name, weapon, modProps, attachment)) return;

    const effectData = effect.toObject();
    effectData.origin = activity.uuid;
    const applied = await ActiveEffect.implementation.create(effectData, {
        parent: weapon, keepOrigin: true, chatMessageOrigin: message.id
    });
    if (!applied) return;

    // Best effort: a player who is not the card's author cannot write to it, and a
    // card that cannot be marked is simply not limited. Nothing else depends on it.
    if (message.isAuthor || game.user.isGM) {
        await message.update({ "flags.cyberpunk5e.modApplied": weapon.uuid });
    }
}

/**
 * Asks before an upgrade goes on, saying what it will cost.
 *
 * A modification's text is the whole point of this work: it is permanent, the item
 * is consumed, and taking it off later restores the weapon but not the mod. An
 * attachment's says the opposite in as many words, so the two never read alike.
 *
 * @param {string} name - The upgrade's display name
 * @param {Item} weapon
 * @param {object} modProps - The mod item's `flags.cyberpunk5e.modification_props`
 * @param {boolean} attachment
 * @returns {Promise<boolean>}
 */
async function confirmModApplication(name, weapon, modProps, attachment) {
    const target = getWeaponBaseName(weapon);
    let content;
    if (attachment) {
        content = `<p>Attach <strong>${name}</strong> to <strong>${target}</strong>?</p>`
            + "<p>It can be detached later from the weapon's Effects tab, and the"
            + " attachment goes back in your inventory.</p>";
    } else {
        const slots = weapon.flags?.cyberpunk5e?.mod_slots ?? CP_DEFAULT_MOD_SLOTS;
        const used = countInstalledModifications(weapon) + 1;
        content = `<p>Install <strong>${name}</strong> in <strong>${target}</strong>?</p>`
            + `<p>This is <strong>permanent</strong>. ${name} is consumed, and it uses`
            + ` ${used} of ${slots} modification slots. Removing it later restores the`
            + " weapon but does not give the modification back.</p>";
    }
    return Dialog.confirm({
        title: `${attachment ? "Attach" : "Install"} ${name}`,
        content,
        defaultYes: false
    });
}

/**
 * Makes a cyberpunk upgrade's tray read like what it does.
 *
 * Runs after the native `buildItemList()`, which is also where it has to run:
 * that method rebuilds the tray's contents from scratch — on first render, when
 * an enchantment is created from this card, and when one is deleted
 * (`ActiveEffect5e#_onCreate` and `#_onDelete` both call it on any tray on
 * screen) — so anything written into the tray from a render hook would be
 * thrown away by the next rebuild.
 *
 * Two changes, both because the native wording is dnd5e's and ours is not an
 * enchantment to the player:
 *
 *   The empty tray says to place a weapon here to *modify* or *attach* it rather
 *   than to enchant it. Done per card rather than by overriding
 *   `DND5E.ENCHANT.DropArea`, which would also rename the drop area on every
 *   infusion in the world.
 *
 *   A modification's applied row loses its undo arrow. The control deletes the
 *   enchantment, which does take the modification off the weapon — but it cannot
 *   return the item that was consumed, so offering it on the card is a promise
 *   the module cannot keep. An attachment keeps the control, where it is the
 *   truth. Either way the enchantment is still listed on the weapon's own
 *   Effects tab, which is where an undo that needs saying out loud belongs.
 *
 * @param {HTMLElement} element - The `<enchantment-application>` element
 */
function decorateModTray(element) {
    const modProps = getCardModProps(element.chatMessage);
    if (!modProps) return;

    const attachment = isAttachment(modProps);

    const prompt = element.querySelector(".drop-area > p");
    if (prompt) {
        prompt.innerText = attachment
            ? "Place a weapon here to attach it…"
            : "Place a weapon here to modify it…";
    }

    if (!attachment) {
        element.querySelectorAll('.drop-area [data-action="removeEnchantment"]')
            .forEach(control => control.remove());
    }
}

/**
 * Wraps two methods of dnd5e's enchantment tray, for cyberpunk upgrades only.
 *
 * The element is reached through `customElements`, not a dnd5e export: it is
 * registered as `<enchantment-application>` when the system loads, so the tag
 * name is the one handle that is certain to be there.
 *
 * Both wrappers hand anything that is not one of this module's upgrades straight
 * to the original, so the class behaves exactly as it shipped for every other
 * enchantment. `_onDrop` has to be wrapped here rather than intercepted with a
 * listener because the element binds it to itself in `connectedCallback`, and
 * that binding resolves the prototype method at bind time — which is after this
 * runs, and is why a card rendered later picks the wrapper up.
 */
function patchEnchantmentTray() {
    const tray = window.customElements.get("enchantment-application");
    if (!tray) {
        console.warn("cyberpunk-5e | no <enchantment-application> element to patch;"
            + " weapon upgrade cards will use dnd5e's wording and ask nothing.");
        return;
    }

    const nativeDrop = tray.prototype._onDrop;
    tray.prototype._onDrop = async function(event) {
        const modProps = getCardModProps(this.chatMessage);
        if (!modProps) return nativeDrop.call(this, event);
        return applyModFromTray(this, event, modProps);
    };

    const nativeBuild = tray.prototype.buildItemList;
    tray.prototype.buildItemList = function() {
        const result = nativeBuild.call(this);
        try {
            decorateModTray(this);
        } catch (err) {
            console.error("cyberpunk-5e | could not decorate an upgrade tray", err);
        }
        return result;
    };
}

Hooks.once("init", () => {
    Hooks.on("dnd5e.canEnchant", gateModEnchantment);
    Hooks.on("preCreateActiveEffect", resolveModEnchantmentChanges);
    Hooks.on("createActiveEffect", recordModEnchantment);
    Hooks.on("deleteActiveEffect", forgetModEnchantment);
});

// The custom element is defined when the system's scripts load, which is before
// `init`; `setup` is simply the first hook that is certainly after it.
Hooks.once("setup", patchEnchantmentTray);
