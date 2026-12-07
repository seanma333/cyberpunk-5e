/**
 * Magazines for Cyberpunk 5e firearms.
 *
 * A firearm's magazine is its own `system.uses`: `uses.max` is the reload
 * capacity, firing spends one, and the Reload activity puts them all back. That
 * is the whole model, and almost all of it is declared in pack data rather than
 * run as code.
 *
 * **What this replaces.** Until v1.2.0 the magazine was a separate consumable
 * item bound to the weapon through `flags.cyberpunk5e.magazine`, and the only
 * thing enforcing it was a `dnd5e.preRollAttackV2` hook that answered dnd5e's
 * per-attack ammunition prompt on the player's behalf. That worked, but it hung
 * consumption off the *attack roll*, so every activity that is not an attack —
 * the Flamethrower's Spray, Bullet Storm — slipped past it and had to spend fuel
 * through code of its own. Item uses are consumed per *activity*, so those cases
 * now cost a round by declaration.
 *
 * **Why `uses.max` is a formula and not a number.** It is
 * `@item.flags.cyberpunk5e.reload`, so the reload flag stays the single source of
 * truth: the item sheet already edits it, Extended Magazine already raises it
 * with an `add` change, and `isOverriddenByEnchantment()` already locks the field
 * while a mod owns it. Pointing uses at the flag means a mod that widens a
 * magazine needs no knowledge of uses at all.
 *
 * **An attack spends a round when it is rolled, not when the activity is used.**
 * That distinction is the whole reason there is any code here. Declaring
 * `{type: "itemUses", value: "1"}` on the attack activity looks right and is
 * wrong: consumption runs in `Activity#use()`, while the **Attack button on the
 * chat card** is `data-action="rollAttack"` and calls `rollAttack()` directly. So
 * the first attack of a turn would cost a round and every subsequent one — made
 * the normal 4.x way, by clicking Attack on the card already in chat — would be
 * free. dnd5e has the same requirement for ammunition and answers it in the same
 * place: `AttackActivity#rollAttack()` decrements the ammo item itself, per roll,
 * which is why a bow spends an arrow for each click of that button.
 *
 * So attack activities declare no consumption and {@link spendRoundOnAttack}
 * charges them from `dnd5e.postRollAttack`, after the roll is committed.
 * Non-attack activities — the Flamethrower's Spray — have no attack roll to hang
 * that on and do declare an `itemUses` target, which is correct for them: one use,
 * one shot of fuel.
 *
 * The shim is the reason the attack side needs stripping rather than just leaving
 * blank. `transformConsumptionData()` ends with: if nothing else claimed the
 * consumption and the item has `uses.max`, add `{type: "itemUses", target: "",
 * value: "1"}` — and `uses.max` is exactly what this module authors. Every
 * migrated firearm therefore arrives with the target the hook would double-charge,
 * so {@link buildMagazineUpdate} takes it back off.
 *
 * Reload is the other piece that has to be granted, because no shim invents it.
 */

/** Activity id for the granted Reload activity. Must be 16 characters. */
const CP_RELOAD_ACTIVITY_ID = "cpReloadMagazine";

/** `uses.max` formula: the magazine is as big as the reload flag says. */
const CP_MAGAZINE_MAX_FORMULA = "@item.flags.cyberpunk5e.reload";

/**
 * Reload's consumption cost.
 *
 * Negative consumption *restores* uses — `_usesConsumption()` only raises a
 * {@link ConsumptionError} when `cost > 0` exceeds what is left, and otherwise
 * returns `spent + cost` — and the hint text has an `increaseKey` branch for
 * exactly this, so it is a supported direction rather than a trick.
 *
 * It has to be the exact number spent rather than a comfortably large negative:
 * `uses.spent` is a `NumberField({min: 0})`, and that is a *validation bound*,
 * not a clamp, so overshooting fails the update instead of flooring at zero.
 * `-@item.uses.spent` lands on exactly 0. Reloading a full magazine resolves to
 * a cost of 0, which is a no-op rather than an error — the player has wasted an
 * action, which is theirs to waste.
 *
 * `@item.uses.spent` resolves because `ConsumptionTargetData#_resolveScaledRoll()`
 * evaluates the cost against `activity.getRollData()`, which is the item's roll
 * data, and `Item5e#getRollData()` sets `item` from *prepared* system data.
 */
const CP_MAGAZINE_RESTORE_FORMULA = "-@item.uses.spent";

/**
 * The magazine capacity a weapon claims, as a whole number.
 * @param {Item|object} item
 * @returns {number} Zero for anything that is not a magazine-fed weapon
 */
function getMagazineCapacity(item) {
    const capacity = Number(item?.flags?.cyberpunk5e?.reload);
    return Number.isFinite(capacity) && capacity > 0 ? Math.floor(capacity) : 0;
}

/**
 * Does this item carry a magazine?
 * @param {Item} item
 * @returns {boolean}
 */
function isMagazineWeapon(item) {
    return item?.type === "weapon" && getMagazineCapacity(item) > 0;
}

/**
 * Rounds left in a weapon's magazine, and how big the magazine is.
 *
 * Reads derived data, so `max` is the evaluated formula rather than the string.
 * Both are zero on a weapon with no magazine, which is the harmless answer for
 * every caller that reports rather than enforces.
 *
 * @param {Item} weapon
 * @returns {{current: number, capacity: number}}
 */
function getMagazineStatus(weapon) {
    const uses = weapon?.system?.uses;
    return {
        current: Number(uses?.value) || 0,
        capacity: Number(uses?.max) || 0
    };
}

/**
 * Empties a weapon's magazine. Used by Bullet Storm, which costs the lot.
 * @param {Item} weapon
 * @returns {Promise<Item|undefined>}
 */
async function emptyMagazine(weapon) {
    const { capacity } = getMagazineStatus(weapon);
    if (!capacity) return;
    return weapon.update({ "system.uses.spent": capacity });
}

/**
 * The Reload activity for a weapon.
 *
 * The activation cost is the point of making this an activity at all. In 3.x it
 * was encoded in the difference between two button labels — "Reload" versus
 * "Reload (Action)" — and the name here is just "Reload" for both, because
 * `activation.type` now carries that and the sheet and chat card read it from
 * there.
 *
 * Per `surface-dont-enforce`, the cost comes from the weapon's own
 * `actionreload` property and nothing else. The rule that a character
 * proficient with a weapon reloads it as a bonus action is left to the table.
 *
 * @param {Item} item
 * @returns {object} Activity creation data
 */
function buildReloadActivity(item) {
    const needsAction = item.system?.properties?.has?.("actionreload")
        ?? item._source?.system?.properties?.includes?.("actionreload")
        ?? false;

    return {
        _id: CP_RELOAD_ACTIVITY_ID,
        type: "utility",
        name: "Reload",
        img: "modules/cyberpunk-5e/assets/action_icons/reload.svg",
        // Well above the attack activities so Reload sorts last on the sheet and
        // in the activity picker.
        sort: 300000,
        activation: {
            type: needsAction ? "action" : "bonus",
            value: 1,
            condition: "",
            override: true
        },
        consumption: {
            scaling: { allowed: false, max: "" },
            spellSlot: false,
            targets: [{
                type: "itemUses",
                target: "",
                value: CP_MAGAZINE_RESTORE_FORMULA,
                scaling: { mode: "", formula: "" }
            }]
        },
        description: { chatFlavor: "The magazine is refilled." },
        range: { units: "self", special: "", override: true },
        target: {
            affects: { count: "", type: "self", choice: false, special: "" },
            prompt: false,
            override: true
        },
        roll: { formula: "", name: "", prompt: false, visible: false }
    };
}

/**
 * Everything a magazine-fed weapon is missing, as an update object.
 *
 * Three things, each added only when absent so a pack item's own authoring always
 * wins:
 *
 *   1. **`system.uses`**, pointed at the reload flag.
 *   2. **The Reload activity**, which nothing else can supply.
 *   3. **A firing cost on each attack and save activity.** Usually redundant:
 *      the activity shim adds it for every migrated 3.x firearm, and the four
 *      pack firearms that bypass the shim declare it in their JSON. It is here
 *      for the weapon a GM builds by hand in 4.x, which has neither.
 *
 * Reads `_source` when there is one, so it is equally correct against a pending
 * document in `preCreateItem` and an existing one.
 *
 * @param {Item} item
 * @returns {object} An update object, empty when there is nothing to do
 */
function buildMagazineUpdate(item) {
    if (!isMagazineWeapon(item)) return {};

    const source = item._source ?? item;
    const update = {};

    if (!source.system?.uses?.max) {
        update["system.uses"] = { spent: 0, max: CP_MAGAZINE_MAX_FORMULA, recovery: [] };
    }

    const activities = source.system?.activities ?? {};

    if (!activities[CP_RELOAD_ACTIVITY_ID]) {
        update[`system.activities.${CP_RELOAD_ACTIVITY_ID}`] = buildReloadActivity(item);
    }

    for (const [id, activity] of Object.entries(activities)) {
        const targets = activity?.consumption?.targets ?? [];
        const isOwnUses = t => (t?.type === "itemUses") && !t?.target;
        const path = `system.activities.${id}.consumption.targets`;

        // An attack is charged by {@link spendRoundOnAttack} when it is rolled, so
        // a declared cost here would charge it a second time. The shim puts one on
        // every migrated firearm, which is what this takes back off.
        if (activity?.type === "attack") {
            if (targets.some(isOwnUses)) update[path] = targets.filter(t => !isOwnUses(t));
            continue;
        }

        // Everything else with no attack roll of its own — Spray — pays by
        // declaration, which is where it belongs.
        if (activity?.type !== "save") continue;
        if (targets.some(isOwnUses)) continue;
        update[path] = [
            ...targets,
            { type: "itemUses", target: "", value: "1", scaling: { mode: "", formula: "" } }
        ];
    }

    return update;
}

/**
 * Gives a newly created firearm its magazine and its Reload activity.
 *
 * Granted at creation rather than authored into pack JSON for the reason §2 of
 * the v1.2.0 plan records: authoring *any* activity into a pack item suppresses
 * dnd5e's activity shim for that item, and a runtime grant also covers weapons a
 * GM builds by hand.
 *
 * The shim has already run by the time this fires — `initializeActivities()` is
 * called from `Item5e.migrateData()`, before any document exists — so the
 * migrated attack activity is in `_source`, which is both what makes the
 * consumption pass above meaningful and why merging a new activity key in leaves
 * the existing one alone.
 *
 * **NPCs are not exempt.** The old bound-magazine model let them fire for ever,
 * because nothing ever created a magazine for an NPC. Uses are the weapon's own
 * data now, so an NPC's gun holds as many rounds as a player's and reloads the
 * same way. Exempting them would mean deleting declared consumption back out of
 * their weapons, which is exactly the bookkeeping this model is here to remove.
 *
 * @param {Item} item - The pending document, with `updateSource` available
 */
function grantMagazine(item) {
    const update = buildMagazineUpdate(item);
    if (!foundry.utils.isEmpty(update)) item.updateSource(update);
}

/**
 * The same grant, applied to an item that already exists.
 *
 * Needed because a firearm can also be *declared* rather than created: the
 * Cyberpunk tab's setup panel turns an ordinary weapon into one by writing the
 * reload flag onto it, long after `preCreateItem` fired.
 *
 * @param {Item} item
 * @returns {Promise<Item|undefined>}
 */
async function ensureMagazine(item) {
    const update = buildMagazineUpdate(item);
    if (foundry.utils.isEmpty(update)) return;
    return item.update(update);
}

/**
 * The weapon an attack roll is being made with, when that weapon has a magazine
 * this module should be spending.
 *
 * Returns null for a weapon with no magazine, and for one nothing can be written
 * to — an unowned or compendium item, which is the same guard
 * `AttackActivity#rollAttack()` applies before committing its own ammunition
 * update.
 *
 * @param {Activity} activity
 * @returns {Item|null}
 */
function getAttackMagazineWeapon(activity) {
    const weapon = activity?.item;
    if (!isMagazineWeapon(weapon)) return null;
    if (!weapon.isOwner || !weapon.actor?.items.has(weapon.id)) return null;
    if (weapon.compendium ?? weapon.inCompendium) return null;
    return weapon;
}

/**
 * Refuses an attack from an empty magazine.
 *
 * The counterpart to the {@link ConsumptionError} a declared `itemUses` target
 * raises: Spray is refused by dnd5e because it declares its cost, and an attack
 * has to be refused here because it does not. Returning false from a `preRoll*`
 * hook aborts the roll before any dice or card exist.
 *
 * @param {object} config - Roll process configuration
 * @returns {boolean|void} false to cancel the attack
 */
function refuseEmptyMagazine(config) {
    const weapon = getAttackMagazineWeapon(config?.subject);
    if (!weapon) return;

    if (!getMagazineStatus(weapon).current) {
        ui.notifications?.warn(`${weapon.name} is empty — reload it.`);
        return false;
    }
}

/**
 * Spends one round for an attack that has been rolled.
 *
 * `dnd5e.postRollAttack` rather than the pre-roll hook because a roll the player
 * cancels out of should cost nothing: `rollAttack()` returns early on an empty
 * `rolls` array, well before this fires.
 *
 * Clamped at the capacity so a magazine can never be over-spent. `uses.spent` is
 * a `NumberField({min: 0})` with no upper bound, so overshooting would not fail —
 * it would quietly record a debt that the next reload has to pay off.
 *
 * @param {D20Roll[]} rolls
 * @param {object} data
 * @param {Activity} data.subject - The activity that performed the attack
 */
async function spendRoundOnAttack(rolls, { subject } = {}) {
    const weapon = getAttackMagazineWeapon(subject);
    if (!weapon) return;

    const { current, capacity } = getMagazineStatus(weapon);
    if (!current) return;

    const spent = Number(weapon.system.uses.spent) || 0;
    await weapon.update({ "system.uses.spent": Math.min(spent + 1, capacity) });
}

Hooks.once("init", () => {
    Hooks.on("preCreateItem", grantMagazine);
    Hooks.on("dnd5e.preRollAttackV2", refuseEmptyMagazine);
    Hooks.on("dnd5e.postRollAttack", spendRoundOnAttack);
});
