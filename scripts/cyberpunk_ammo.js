/**
 * Ammo data definitions and reload logic for Cyberpunk 5e firearms.
 */

const AMMO_DATA = {
    "bullets": {
        "type": "consumable",
        "img": "modules/cyberpunk-5e/assets/macro_icons/bullets.svg",
        "system": {
            "description": { "value": "<p>Standard ammunition used for guns of all varieties.</p>" },
            "type": { "value": "ammo", "subtype": "" },
            "rarity": "common"
        }
    },
    "shells": {
        "type": "consumable",
        "img": "modules/cyberpunk-5e/assets/macro_icons/shotgun-rounds.svg",
        "system": {
            "description": { "value": "<p>Standard ammunition used for shotguns.</p>" },
            "type": { "value": "ammo", "subtype": "" },
            "rarity": "common"
        }
    },
    "arrows": {
        "type": "consumable",
        "img": "modules/cyberpunk-5e/assets/macro_icons/arrows.svg",
        "system": {
            "description": { "value": "<p>Standard ammunition used for bows.</p>" },
            "type": { "value": "ammo", "subtype": "" },
            "rarity": "common"
        }
    },
    "bolts": {
        "type": "consumable",
        "img": "modules/cyberpunk-5e/assets/macro_icons/bolts.svg",
        "system": {
            "description": { "value": "<p>Standard ammunition used for crossbows.</p>" },
            "type": { "value": "ammo", "subtype": "" },
            "rarity": "common"
        }
    },
    "fuel": {
        "type": "consumable",
        "img": "modules/cyberpunk-5e/assets/macro_icons/fuel.svg",
        "system": {
            "description": { "value": "<p>Pressurized fuel for a flamethrower.</p>" },
            "type": { "value": "ammo", "subtype": "" },
            "rarity": "common"
        }
    },
    "rockets": {
        "type": "consumable",
        "img": "modules/cyberpunk-5e/assets/macro_icons/rocket.svg",
        "system": {
            "description": { "value": "<p>A self-propelled explosive rocket, fired from a rocket launcher.</p>" },
            "type": { "value": "ammo", "subtype": "" },
            // The only ammunition the Weapons table prices individually, which is
            // worth carrying so a reload is visibly expensive.
            "price": { "value": 1000, "denomination": "cp" },
            "rarity": "common"
        }
    }
};

/**
 * Creates a new ammo item on the actor linked to the given weapon.
 * @param {Actor} actor
 * @param {Item} weapon
 * @param {string} ammoType - Key into AMMO_DATA
 * @param {number} ammoCap - Reload capacity to set as initial quantity
 * @returns {Promise<Item>} The created ammo item
 */
async function createAmmo(actor, weapon, ammoType, ammoCap) {
    const weaponStats = weapon.flags.cyberpunk5e;
    if (!weaponStats) return null;

    const weaponName = CyberpunkCommon.getBaseName(weapon.name);
    const ammoName = CyberpunkCommon.capitalize(ammoType);

    // Deep copy to avoid mutating the shared AMMO_DATA object
    const ammoItem = {
        ...AMMO_DATA[ammoType],
        name: `${ammoName} [${weaponName}]`,
        system: {
            ...AMMO_DATA[ammoType].system,
            description: { ...AMMO_DATA[ammoType].system.description },
            quantity: ammoCap
        }
    };

    const items = await actor.createEmbeddedDocuments('Item', [ammoItem]);
    return items[0];
}

/**
 * The magazine bound to a weapon, if it has ever been reloaded.
 *
 * One gun, one magazine. dnd5e 3.x let this be expressed natively: the weapon's
 * `system.consume.target` named the ammo item it ate from, and an empty resource
 * blocked the attack. dnd5e 4.x removed that field — ammunition stopped being a
 * consumption target and became a per-attack *choice* out of every ammo item on
 * the actor, which is right for a quiver feeding any bow and wrong for a
 * magazine that belongs to one weapon. So the binding lives in this module's own
 * flag now, and {@link enforceBoundMagazine} answers the choice on the player's
 * behalf.
 *
 * @param {Actor} actor
 * @param {Item} weapon
 * @returns {Item|null}
 */
function getWeaponMagazine(actor, weapon) {
    const id = weapon?.flags?.cyberpunk5e?.magazine;
    if (!id) return null;
    return (actor ?? weapon?.actor)?.items?.get(id) ?? null;
}

/**
 * Reloads a weapon to full capacity, creating its magazine if it has none yet.
 * @param {Actor} actor
 * @param {Item} weapon
 */
async function reloadWeapon(actor, weapon) {
    const ammoType = weapon.flags.cyberpunk5e.ammo_type;
    const ammoCap = weapon.flags.cyberpunk5e.reload;

    let magazine = getWeaponMagazine(actor, weapon);

    if (!magazine) {
        magazine = await createAmmo(actor, weapon, ammoType, ammoCap);
        await weapon.update({ "flags.cyberpunk5e.magazine": magazine.id });
    } else {
        await magazine.update({ "system.quantity": ammoCap });
    }

    ChatMessage.create({ content: `${actor.name} has reloaded ${weapon.name}!` });
}

/**
 * Makes an attack with a cyberpunk firearm spend its own magazine, and refuses
 * the attack when that magazine is empty.
 *
 * Three things happen here, all of them restoring behaviour dnd5e 3.x gave for
 * free:
 *
 *   1. **The magazine is chosen for the player.** `_buildAttackConfig()` reads
 *      `formData.get("ammunition") ?? process.ammunition`, and `process` is this
 *      config — so setting `config.ammunition` decides it on both the dialog and
 *      the fast-forward path. `rollAttack()` then does the per-shot `quantity -
 *      1` itself, which is why no consumption code is needed here.
 *   2. **The dropdown is removed.** `rollAttack()` has already built
 *      `dialog.options.ammunitionOptions` from every ammo item on the actor by
 *      the time this hook fires, and emptying it means the dialog renders no
 *      ammunition field at all. With the field gone `formData.get()` returns
 *      null, which `??` falls through to the id set above. Leaving the list in
 *      place would offer a player their other guns' magazines, plus the blank
 *      "no ammunition" entry dnd5e prepends — and that blank entry is how you
 *      fire an empty gun forever.
 *   3. **An empty gun refuses.** Returning false from a `preRoll*` hook aborts
 *      the roll. dnd5e only marks an empty magazine `disabled` in the dropdown
 *      and clamps the decrement at zero, so without this an out-of-ammo weapon
 *      just keeps firing.
 *
 * NPCs are left alone. Nothing creates magazines for them — the Reload button is
 * player-only — so gating them on a magazine they will never have would stop
 * every NPC gun in a fight.
 *
 * @param {object} config - Roll process configuration
 * @param {object} dialog - Roll dialog configuration
 * @returns {boolean|void} false to cancel the attack
 */
function enforceBoundMagazine(config, dialog) {
    const weapon = config?.subject?.item;
    if (!weapon?.flags?.cyberpunk5e?.ammo_type) return;

    const actor = weapon.actor;
    if (!actor || actor.type === "npc") return;

    const magazine = getWeaponMagazine(actor, weapon);
    if (!magazine) {
        ui.notifications?.warn(`${weapon.name} has no magazine — reload it first.`);
        return false;
    }
    if (!Number(magazine.system?.quantity)) {
        ui.notifications?.warn(`${weapon.name} is empty — reload it.`);
        return false;
    }

    config.ammunition = magazine.id;
    if (dialog?.options) dialog.options.ammunitionOptions = [];
}

Hooks.once("init", () => {
    Hooks.on("dnd5e.preRollAttackV2", enforceBoundMagazine);
});
