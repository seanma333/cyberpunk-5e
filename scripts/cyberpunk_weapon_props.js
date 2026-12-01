Hooks.on('init', () => {
	const weaponProps = {
		'automatic': 'Automatic',
		'foregrip': 'Foregrip',
		'mounted': 'Mounted',
		'scatter': 'Scatter',
		'strreq': 'Strength',
		'sighted': 'Sighted',
		'actionreload': 'Reload (A)',
		// Drives the Spray button on the weapon's chat card, the way `scatter`
		// drives the Scatter button. A property rather than a name check,
		// because the name is the part players change.
		'spray': 'Spray'
	}

	for (const [id, label] of Object.entries(weaponProps)) {
		CONFIG.DND5E.itemProperties[id] = {'label': label};
		CONFIG.DND5E.validProperties.weapon.add(id)
	}

	Hooks.on("dnd5e.preRollAttackV2", relabelScatterAttackMode);
	Hooks.on("dnd5e.preRollDamageV2", stripFirearmAbilityModifier);
});

/**
 * Keeps the ability modifier out of a firearm's damage roll.
 *
 * "You do not add an ability modifier to the damage roll of a firearm unless
 * explicitly stated" is one of the first rules in the firearms section, and in
 * dnd5e 3.x it needed no code: damage came from `damage.parts` verbatim, and a
 * firearm's parts simply did not mention `@mod`.
 *
 * dnd5e 4.x appends it unconditionally. `AttackActivityData#_processDamagePart()`
 * pushes `@mod` onto any weapon's base damage unless the attack is off-hand with
 * a positive modifier or the damage is a flat value — there is no property, flag
 * or field that opts out. Left alone, every firearm in the ruleset deals its
 * damage plus Dexterity.
 *
 * Only the base damage is touched, and only a part that is exactly `@mod`:
 * riders added by upgrades never had the modifier appended for them, and one of
 * them legitimately contains it — Power Shot's `max(1, ceil(@mod / 2))` is the
 * rule doing arithmetic on the modifier on purpose.
 *
 * @param {object} config - Damage roll process configuration
 */
function stripFirearmAbilityModifier(config) {
	const item = config?.subject?.item;
	if (!item?.system?.properties?.has?.("fir")) return;

	for (const roll of config.rolls ?? []) {
		if (!roll.base) continue;
		roll.parts = (roll.parts ?? []).filter(part => part.trim() !== "@mod");
	}
}

/**
 * Calls a scatter weapon's two-handed attack "Scatter".
 *
 * A scatter weapon is Versatile: its second, bigger damage is the spread, and in
 * dnd5e 3.x that was a Versatile button on the chat card which this module
 * renamed in the DOM. dnd5e 4.x deleted that button and made the choice an
 * *attack mode* instead — `attack-data.mjs` applies `system.damage.versatile`
 * when `attackMode === "twoHanded"` — so the rename has to happen where the
 * modes are offered.
 *
 * It is done per-roll rather than in `CONFIG.DND5E.attackModes`, which is global
 * and sealed: renaming Two-Handed there would rename it for every greataxe in
 * the world.
 *
 * @param {object} config - Roll process configuration
 * @param {object} dialog - Roll dialog configuration
 */
function relabelScatterAttackMode(config, dialog) {
	const weapon = config?.subject?.item;
	if (!weapon?.system?.properties?.has?.("scatter")) return;

	for (const option of dialog?.options?.attackModeOptions ?? []) {
		if (option.value === "twoHanded") option.label = "Scatter";
	}
}
