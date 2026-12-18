/**
 * Puts the firearms in dnd5e's base-weapon registry.
 *
 * `CONFIG.DND5E.weaponIds` maps a base-weapon key to the item that defines it.
 * The trait system reads it through `DND5E.traits.weapon.subtypes`, so every
 * key in here becomes a tickable weapon in a Trait advancement -- which is what
 * lets a feat, class or background grant "proficiency with a handgun" rather
 * than all simple ranged weapons.
 *
 * It also completes the proficiency chain. `WeaponData#proficiencyMultiplier`
 * ends with
 *
 *     actorProfs.has(itemProf) || actorProfs.has(this.type.baseItem)
 *
 * so the second half only works once a firearm's `type.baseItem` matches a key
 * here. The pack data sets those, and the two sides have to agree: a key here
 * with no matching `baseItem` grants a proficiency nothing can claim, and a
 * `baseItem` with no key here cannot be picked in the first place.
 *
 * This registers on `setup`, not `init`, and that matters. On a legacy world
 * dnd5e's own `init` calls `applyLegacyRules()`, which swaps the 2024 ids for
 * the 2014 ones with `DND5E[cat] = value` -- a wholesale replacement. Anything
 * added during `init` is thrown away with the map it was added to.
 */
const FIREARM_PACK = "Compendium.cyberpunk-5e.cyberpunk-firearms.Item";

/** Base-weapon key -> item id in the firearms pack. */
const FIREARM_IDS = {
    assaultrifle: "K9EgOXdBu7qjXGTw",
    doublebarreledshotgun: "90WG6fHmSfb2hHT0",
    flamethrower: "4CM1tfQGgzaIR9TK",
    gatlinggun: "DXZM7NBVsdsvcgCn",
    handgun: "SI8HuYNau0J00LqP",
    huntingrifle: "aVjYX6APZwtjL9kh",
    lightmachinegun: "tlAl1SKq4qumbLcU",
    machinepistol: "Z5w4ZzifC73rRQ85",
    magnum: "L5o1m2NQ0P01SLWa",
    pumpshotgun: "zNgjAASZLU4ekn3i",
    revolver: "qbUhl0SEAX4K8pFL",
    rocketlauncher: "82pveAoVLyZmEvwX",
    sawedoffshotgun: "kkAMoUM7bVy5BwfF",
    sniperrifle: "6ABqeBCshGM2Rlfo",
    submachinegun: "7HbbM4MnZXDJvHMZ"
};

Hooks.once("setup", () => {
    for (const [key, id] of Object.entries(FIREARM_IDS)) {
        CONFIG.DND5E.weaponIds[key] = `${FIREARM_PACK}.${id}`;
    }
});
