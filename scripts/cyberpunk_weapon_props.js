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
});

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
