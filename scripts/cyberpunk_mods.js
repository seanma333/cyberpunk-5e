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

/**
 * ── On reading this module's flags ───────────────────────────────────────────
 *
 * Every flag read here goes through the document's own `flags` object rather
 * than `getFlag()`. Foundry validates a flag scope against the active package
 * ids, and this module's id is `cyberpunk-5e` while its flag namespace is
 * `cyberpunk5e` — no hyphen — so `getFlag("cyberpunk5e", …)` throws "Flag scope
 * is not valid or not currently active". It once took out every removal path at
 * once: the chat card's Detach, the weapon sheet's ✕ and the GM's permanent
 * uninstall. Writing a flag is not validated the same way, so a mistake here
 * only ever surfaces on the way back out.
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
 * @param {string} [description] - The mod item's `system.description.value`
 */
function registerUpgradeType(modProps, displayName, description) {
    if (!modProps?.prop_name) return;
    CP_UPGRADE_TYPES.set(modProps.prop_name, getUpgradeType(modProps));
    if (displayName) CP_UPGRADE_NAMES.set(modProps.prop_name, displayName);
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
 * The ability a weapon's attacks use, which is what `{{attackAbility}}` resolves
 * to — "the ability modifier you use for attack rolls with this weapon", as
 * Bullet Storm's save DC puts it.
 *
 * `item.abilityMod` is dnd5e's *resolved* answer (`WeaponData#abilityMod`): the
 * weapon's own `system.ability` if set, else the type default — "dex" for
 * simpleR/martialR, and the better of str/dex for a finesse weapon. Every
 * firearm in this pack leaves `system.ability` empty, so authoring "dex" into the
 * pack data would read correctly today and silently wrong the moment an upgrade
 * sets the ability (High Impact Shots is a Strength-requirement mod) or a
 * character wields one of these through some finesse-granting effect. Asking the
 * weapon is the only answer that tracks the weapon.
 *
 * The fallbacks exist for a weapon document that has not had derived data
 * prepared (a raw pack object in a test, say), where the getter is absent.
 *
 * @param {Item} weapon
 * @returns {string} A dnd5e ability key
 */
function getWeaponAttackAbility(weapon) {
    const resolved = weapon?.abilityMod ?? weapon?.system?.abilityMod ?? weapon?.system?.ability;
    return (typeof resolved === "string" && resolved) ? resolved : "dex";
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
    damageType: weapon => getPrimaryDamageType(weapon),
    attackAbility: weapon => getWeaponAttackAbility(weapon)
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

// ─── Install / attach / detach ────────────────────────────────────────────────

/**
 * Takes an installed upgrade off a weapon — the sheet's ✕, and the GM's
 * permanent uninstall behind its confirmation.
 *
 * Deleting the enchantment is now the whole operation.
 * {@link forgetModEnchantment}, on `deleteActiveEffect`, strips the prop_name,
 * rebuilds the weapon's display name, removes the `<details class="cp-mod">`
 * block and hands an attachment back to its owner as a loose item — so there is
 * nothing left here but finding the right effect.
 *
 * The call this replaced keyed on `flags.cyberpunk5e.prop_name`. The enchant path authors its profiles with
 * `flags.cyberpunk5e.mod.prop_name`, one level deeper, so that lookup matched
 * nothing: the ✕ would strip the prop_name from the array by hand and leave the
 * enchantment, and every stat change with it, bolted to the weapon.
 *
 * @param {Item} weapon
 * @param {string} propName
 * @returns {Promise<number>} How many effects were deleted
 */
async function removeInstalledUpgrade(weapon, propName) {
    const ids = weapon.effects
        .filter(effect =>
            isEnchantment(effect)
            && effect.flags?.cyberpunk5e?.mod?.prop_name === propName)
        .map(effect => effect.id);

    if (ids.length === 0) {
        console.warn(`cyberpunk-5e | no enchantment on ${weapon.name} for`
            + ` upgrade "${propName}"; nothing to remove.`);
        return 0;
    }

    await weapon.deleteEmbeddedDocuments("ActiveEffect", ids);
    return ids.length;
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
 * the old dialog, which asked the same question and simply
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
 * The enchant activity an applied enchantment came from.
 *
 * `origin` is that activity's UUID, so this is the whole of the lookup — and it is
 * the only reliable handle on the profile that was used, since the applied effect's
 * own id is not the profile's (see {@link waitForEnchantmentRiders}).
 *
 * @param {ActiveEffect} effect
 * @returns {Promise<Activity|null>}
 */
async function getEnchantmentSourceActivity(effect) {
    const uuid = String(effect?.origin ?? "");
    if (!uuid.includes(".Activity.")) return null;
    const activity = await fromUuid(uuid);
    return activity?.type === "enchant" ? activity : null;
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
    // Does this upgrade nominate riders at all? Read it off the enchant activity
    // the effect came from: no riders, no wait.
    //
    // **Not matched by effect id, which was the bug.** An applied enchantment is
    // created without `keepId`, so Foundry gives it a fresh `_id` — the profile's
    // own id is gone by the time this runs. Comparing them was therefore never
    // true, nothing ever waited, and the bake below raced
    // `createRiderEnchantments()` for an activity that did not exist yet. Asking
    // whether *any* profile on the activity nominates riders is the safe
    // over-approximation: at worst it waits for an upgrade that needed no wait,
    // and that wait ends the moment the dependents flag appears.
    const activity = await getEnchantmentSourceActivity(effect);
    const nominates = (activity?.effects ?? []).some(e =>
        e.riders?.activity?.size || e.riders?.effect?.size);
    if (!nominates) return;

    for (let i = 0; i < 40; i++) {
        if (effect.getFlag("dnd5e", "dependents")?.length) return;
        await new Promise(resolve => setTimeout(resolve, 50));
    }
    console.warn("cyberpunk-5e | an upgrade's riders did not land in time;"
        + ` leaving ${activity?.item?.name ?? "the mod item"} in inventory.`);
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

    // Wait once, for both kinds. An upgrade that nominates no riders is not waited
    // on at all, so this costs nothing for 30 of the 32; the two that do nominate
    // them need the wait before anything reads or consumes the mod item, and a
    // templated rider activity cannot be resolved until it exists.
    const ridersLanded = await waitForEnchantmentRiders(effect).then(() => true, () => false);
    if (ridersLanded) await resolveRiderActivityTemplates(effect, weapon, propName);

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

    // Riders that never landed mean the mod item is still the only copy of them:
    // leaving it in inventory is visible and harmless, consuming it is not.
    if (!ridersLanded) return;

    if (source.system.quantity > 1) {
        await source.update({ "system.quantity": source.system.quantity - 1 });
    } else {
        await source.delete();
    }
}

/**
 * Applies an upgrade's declared activity templates to one copied activity.
 *
 * **Why the templates cannot live in the activity.** They used to, and it did not
 * work: `FormulaField._validateType()` builds a `Roll` from the field's value and
 * evaluates it, so `{{floor(@item.range.value / 2)}}` throws and the field falls
 * back to empty **as the pack item loads** — long before anything here could
 * resolve it. `target.template.size` and a damage part's `custom.formula` are both
 * FormulaFields, and `number` and `denomination` are NumberFields, which cannot
 * hold a template either. The one field that did keep its template,
 * `save.dc.calculation`, is a plain StringField — and an unrecognised calculation
 * shows up in the activity sheet as "Custom Formula" with nothing in it, which is
 * how this was found.
 *
 * So an upgrade declares them in `modification_props.enchant.activities`, as
 * `{ <authored activity id>: { <path>: <template> } }`, and the activity itself is
 * authored with values that **validate**. Three things fall out of that:
 *
 *   The authored defaults are what a weapon gets if this never runs — an activity
 *   with no cone and no dice rather than one with `{{...}}` in it, except
 *   `save.dc.calculation`, authored as `"dex"` because a working DC is a better
 *   fallback than none and every firearm in the pack uses Dexterity anyway.
 *
 *   Any field can be templated, whatever its type, because the resolved value is
 *   written through `setProperty` and then cleaned by the field itself. A numeric
 *   result is converted here so what lands in a NumberField is a number rather
 *   than a string the field has to cast.
 *
 *   The dice are stored as **dice** — `number` and `denomination` — which is what
 *   makes `scaling: { mode: "whole", number: 1 }` add a die per increment.
 *   `DamageData#scaledFormula()` only adds dice when the part is really dice.
 *
 * @param {object} activityData - The copied activity's data, modified in place
 * @param {Object<string, string>} declared - path -> template
 * @param {Item} weapon
 * @param {{propName?: string, warn?: boolean}} [options]
 * @returns {boolean} True if anything was written
 */
function applyActivityTemplates(activityData, declared, weapon, options = {}) {
    let applied = false;

    for (const [path, template] of Object.entries(declared ?? {})) {
        const text = resolveWeaponTemplates(template, weapon, options);
        // null means the template could not be evaluated and has already been
        // warned about. Leaving the authored default is the better failure.
        if (text === null) continue;

        const numeric = /^-?\d+(?:\.\d+)?$/.test(text.trim());
        foundry.utils.setProperty(activityData, path, numeric ? Number(text) : text);
        applied = true;
    }

    return applied;
}

/**
 * Bakes the weapon's own numbers into the activities an upgrade just granted.
 *
 * **Why a rider activity needs a second pass at all.** `createRiderEnchantments()`
 * copies the nominated activity from the mod item to the weapon verbatim — which
 * is the right behaviour, and is why High Impact Shots needs no code. But Bullet
 * Storm's cone is half *this* weapon's range and its damage dice are *this*
 * weapon's dice plus one, and a verbatim copy cannot know either.
 *
 * This is the licence §11 rests on: the modification is permanent, so the answer
 * can be computed once and stored. What is on the weapon afterwards is an ordinary
 * save activity with literal numbers in it, which the GM can open and edit — and
 * which keeps working with this module disabled.
 *
 * **Matching the copy to its declaration.** `createRiderEnchantments()` gives the
 * copy a fresh random `_id`, so the declaration's key — the id authored on the mod
 * item — is not the id on the weapon. Everything else is copied untouched, so the
 * pair is found by `name` and `type`, read off the authored activity on the mod
 * item. That assumes an upgrade has no two activities sharing both, which is true
 * of this pack and is the sort of thing a GM would not do deliberately.
 *
 * Only the activities this enchantment created are considered, through
 * `flags.dnd5e.dependents`, so an activity the weapon already had is never
 * rewritten.
 *
 * @param {ActiveEffect} effect - The applied enchantment, riders already landed
 * @param {Item} weapon
 * @param {string} propName
 * @returns {Promise<void>}
 */
async function resolveRiderActivityTemplates(effect, weapon, propName) {
    const declared = CP_UPGRADE_PROPS.get(propName)?.modProps?.enchant?.activities;
    if (foundry.utils.isEmpty(declared ?? {})) return;

    const source = await getEnchantmentSourceItem(effect);
    if (!source) {
        console.warn(`cyberpunk-5e | "${propName}": its mod item is already gone, so`
            + " its granted activity could not be resolved against"
            + ` ${weapon.name}.`);
        return;
    }

    // The activities this enchantment put on the weapon, which is where the copies
    // of the declared ones are.
    const granted = (effect.getFlag("dnd5e", "dependents") ?? [])
        .map(({ uuid }) => String(uuid ?? "").split(".Activity."))
        .filter(([itemUuid, activityId]) => activityId && (itemUuid === weapon.uuid))
        .map(([, activityId]) => weapon.system.activities?.get(activityId))
        .filter(Boolean);

    const update = {};

    for (const [authoredId, paths] of Object.entries(declared)) {
        const authored = source.system.activities?.get(authoredId);
        if (!authored) {
            console.warn(`cyberpunk-5e | "${propName}" declares templates for activity`
                + ` "${authoredId}", which is not on ${source.name}.`);
            continue;
        }

        const copy = granted.find(a => (a.name === authored.name) && (a.type === authored.type));
        if (!copy) {
            // Loud on purpose: the weapon is left carrying a half-finished
            // activity, and the player is the only one who can see that.
            const message = `${weapon.name} did not receive "${authored.name}",`
                + " so its numbers were not filled in.";
            console.warn(`cyberpunk-5e | "${propName}": ${message}`);
            ui.notifications?.warn(message);
            continue;
        }

        const data = copy.toObject();
        if (applyActivityTemplates(data, paths, weapon, { propName, warn: true })) {
            update[`system.activities.${copy.id}`] = data;
        }
    }

    if (!foundry.utils.isEmpty(update)) await weapon.update(update);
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
    // against package ids — see the note at the top of this file.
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
