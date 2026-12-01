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
});
