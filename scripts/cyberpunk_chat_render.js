/**
 * Chat card rendering and button listeners for Cyberpunk 5e.
 * Adds Reload, Bullet Storm and weapon upgrade buttons to item chat cards.
 */

// ─── Reload ───────────────────────────────────────────────────────────────────

async function reloadButtonListener(event) {
    event.preventDefault();
    const button = event.currentTarget;
    const card = button.closest('.chat-card');
    const resolved = await CyberpunkCommon.requireActorAndItemFromCard(card);
    if (!resolved) return;
    const { actor, item } = resolved;

    button.disabled = true;
    await Dialog.confirm({
        title: "Reload",
        content: `<p>Reload ${item.name}?</p>`,
        yes: () => reloadWeapon(actor, item),
        defaultYes: false
    });
    button.disabled = false;
}

// ─── Bullet Storm ─────────────────────────────────────────────────────────────

/**
 * Fires Bullet Storm: posts its own chat card and empties the magazine.
 *
 * The card is produced by `use()`ing a temporary, never-embedded item built from
 * the host weapon — see the long note above `buildBulletStormItemData()` in
 * cyberpunk_mods.js for why no document is created and what makes the card keep
 * working after the temporary item is garbage. The two arguments below are the
 * whole trick:
 *
 *   `{}` as the usage config, because there is nothing to consume. The built
 *   item has empty `uses` and `consume`, so `Item5e#consume()` finds no updates
 *   and never calls `item.update()` — which would be the one call in the `use()`
 *   path that tries to persist to an item with no database row. The config is
 *   left otherwise untouched on purpose: `_getUsageConfig()` turns on
 *   `createMeasuredTemplate` for an area target, and with the configuration
 *   dialog suppressed that means the cone preview comes straight up.
 *
 *   `flags: { dnd5e: { itemData } }`, nested rather than dotted, because
 *   `use()` merges these into the message's flags and `_onChatCardAction()`
 *   rebuilds the item from `flags.dnd5e.itemData` on every later click. Without
 *   it the card's Place Template, Save and Damage buttons would look for an item
 *   id that is not on the actor.
 *
 * The magazine is emptied only once the card exists, so a cancelled or blocked
 * use does not cost the player their ammo. Zeroing the ammo item's quantity is
 * the same channel `reloadWeapon()` fills — the module owns the magazine through
 * `system.consume.target` — so "the weapon's magazine is then empty" reads the
 * same to the sheet as a weapon fired dry.
 *
 * @param {Actor} actor
 * @param {Item} weapon
 */
async function fireBulletStorm(actor, weapon) {
    const { data } = buildBulletStormItemData(weapon);
    const { ammo } = getBulletStormAmmoStatus(actor, weapon);

    const temporary = new Item.implementation(data, { parent: actor });

    // The save DC is derived data, and nothing has derived it. An item's own
    // `prepareDerivedData()` runs `prepareFinalAttributes()` only when the item
    // is NOT owned; an owned one is done later by the actor, which walks
    // `actor.items` — and this item is deliberately not in there. Left alone it
    // reaches the card with `save.dc` still null, printing "DC NULL". Calling it
    // here is what the system does for a cloned item mid-`use()`.
    temporary.prepareFinalAttributes();

    const card = await temporary.use({}, {
        configureDialog: false,
        flags: { dnd5e: { itemData: data } }
    });
    if (!card) return;

    if (ammo) await ammo.update({ "system.quantity": 0 });
}

/**
 * Sprays fire from a flamethrower: posts its card and spends one shot of fuel.
 *
 * The same temporary-item route as {@link fireBulletStorm}, including the
 * explicit `prepareFinalAttributes()` without which the save DC reaches the card
 * as null. The one difference that matters is the ammunition: a spray costs one
 * shot, not the magazine, so the quantity is decremented and floored rather than
 * zeroed.
 *
 * @param {Actor} actor
 * @param {Item} weapon
 */
async function fireSpray(actor, weapon) {
    const { data } = buildSprayItemData(weapon);
    const { ammo, current } = getBulletStormAmmoStatus(actor, weapon);

    const temporary = new Item.implementation(data, { parent: actor });
    temporary.prepareFinalAttributes();

    const card = await temporary.use({}, {
        configureDialog: false,
        flags: { dnd5e: { itemData: data } }
    });
    if (!card) return;

    if (ammo) await ammo.update({ "system.quantity": Math.max(0, current - 1) });
}

/**
 * Confirms a spray, then fires it.
 *
 * Like Bullet Storm's dialog this reports rather than refuses: it prints the
 * fuel remaining, notes when there is none, and offers the same Yes either way.
 * Nothing here tracks "once per turn" or that the spray replaces an attack —
 * the card says so and the table keeps it honest.
 *
 * @param {Event} event
 */
async function sprayButtonListener(event) {
    event.preventDefault();
    const button = event.currentTarget;
    const card = button.closest('.chat-card');
    const resolved = await CyberpunkCommon.requireActorAndItemFromCard(card);
    if (!resolved) return;
    const { actor, item } = resolved;

    const { cone, warnings } = buildSprayItemData(item);
    const { current, capacity } = getBulletStormAmmoStatus(actor, item);

    const fuel = current > 0
        ? `<p>Fuel: <strong>${current}</strong> of ${capacity}.</p>`
        : `<p><span style="color:red;font-weight:bold">No fuel left.</span></p>`;

    const notes = warnings
        .map(w => `<p style="color:red"><strong>${w}</strong></p>`)
        .join("");

    button.disabled = true;
    await Dialog.confirm({
        title: "Spray",
        content: `<p>Spray fire from ${item.name} in a ${cone}-foot cone?</p>`
            + `${fuel}${notes}`,
        yes: () => fireSpray(actor, item),
        defaultYes: false
    });
    button.disabled = false;
}

/**
 * Confirms Bullet Storm, then fires it.
 *
 * The dialog exists to *show* the player where they stand, not to stop them. The
 * rule asks for more than half the magazine; the dialog prints what is in the
 * magazine and what the rule wants, flags the shortfall in red, and then offers
 * the same Yes it always does. Likewise nothing here tracks the recharge: the
 * card restates the d6 rule and the table rolls it. Both are deliberate — this
 * module surfaces rules rather than enforcing them, because it is a tabletop
 * game first and the GM is better placed to say no than a dialog is.
 *
 * @param {Event} event
 */
async function bulletStormButtonListener(event) {
    event.preventDefault();
    const button = event.currentTarget;
    const card = button.closest('.chat-card');
    const resolved = await CyberpunkCommon.requireActorAndItemFromCard(card);
    if (!resolved) return;
    const { actor, item } = resolved;

    const { cone, warnings } = buildBulletStormItemData(item);
    const { current, capacity, required, sufficient } = getBulletStormAmmoStatus(actor, item);

    const magazine = sufficient
        ? `<p>Magazine: <strong>${current}</strong> of ${capacity}.</p>`
        : `<p>Magazine: <strong>${current}</strong> of ${capacity} &mdash;`
            + ` <span style="color:red;font-weight:bold">Bullet Storm wants more than`
            + ` half the magazine (${required}).</span></p>`;

    const notes = warnings
        .map(w => `<p style="color:red"><strong>${w}</strong></p>`)
        .join("");

    button.disabled = true;
    await Dialog.confirm({
        title: "Bullet Storm",
        content: `<p>Empty ${item.name} in a ${cone}-foot cone?</p>${magazine}${notes}`,
        yes: () => fireBulletStorm(actor, item),
        defaultYes: false
    });
    button.disabled = false;
}

// ─── Weapon Mod ───────────────────────────────────────────────────────────────

async function modifyButtonListener(event) {
    event.preventDefault();
    const button = event.currentTarget;
    const card = button.closest('.chat-card');
    const resolved = await CyberpunkCommon.requireActorAndItemFromCard(card);
    if (!resolved) return;
    const { actor, item } = resolved;

    // filterWeaponsForMod answers both halves of this now: for an attachment that
    // is already on a weapon it returns that weapon, as a detach target. This
    // used to re-derive that from `applied_to` here, which left the module's own
    // filter believing an attached attachment had no valid target at all.
    const weaponsToSelect = filterWeaponsForMod(actor, item);
    const dialogTitle = `${applyActionLabel(item)} ${item.name}`;

    button.disabled = true;

    if (weaponsToSelect.length === 0) {
        await Dialog.prompt({
            title: dialogTitle,
            content: `<p>No valid weapons to modify.</p>`
        });
        button.disabled = false;
        return;
    }

    const weaponOptions = weaponsToSelect
        .map(w => `<option value="${w.id}">${w.name}</option>`)
        .reduce((r, opt) => r + opt, '<option disabled selected value="" />');

    const dialogHtml = `
        <div>
            <div>
                <label>Select weapon to modify:</label>
                <select id="weaponSelect" name="weaponSelect">${weaponOptions}</select>
            </div>
            <div style="min-height:30px">
                <label id="warningLabel" style="color:red;font-weight:bold"><p /></label>
            </div>
        </div>
    `;

    const d = new Dialog({
        title: dialogTitle,
        content: dialogHtml,
        buttons: {
            apply: {
                // Named for what this mod will do; updateApplyModDisplay narrows
                // it once a weapon is picked.
                label: applyActionLabel(item),
                callback: (html) => applyModDialog(html, actor, item)
            }
        },
        default: "apply",
        render: (html) => {
            html.find('[name="weaponSelect"]').on("change", () => updateApplyModDisplay(html, actor, item));
        }
    });

    await d.render(true);

    if (actor.items.get(card.dataset.itemId)) {
        button.disabled = false;
    }
}

// ─── Chat Card Rendering ──────────────────────────────────────────────────────

function renderChatButtons(chatItem, html) {
    const actor = game.actors.get(chatItem.speaker.actor);
    if (!actor) return;

    const item = actor.items.get(chatItem.flags.dnd5e.use.itemId);
    if (!item || !item.flags.cyberpunk5e) return;

    let buttonDiv = html.querySelector('.card-buttons');

    // ── Weapon buttons ──
    if (item.type === 'weapon') {
        // Reload button (players only)
        if (item.flags.cyberpunk5e.reload && actor.type !== 'npc') {
            const reloadLabel = item.system.properties.has("actionreload") ? "Reload (Action)" : "Reload";
            const btn = document.createElement("button");
            btn.type = "button";
            btn.dataset.action = "reload";
            const icon = document.createElement("i");
            icon.className = "fas fa-gun";
            btn.appendChild(icon);
            btn.append(` ${reloadLabel}`);
            buttonDiv.append(btn);
            btn.addEventListener("click", reloadButtonListener);
        }

        // Bullet Storm button, on the same terms as Reload: it is the host
        // weapon's own alternate attack, and like Reload it works through the
        // ammo item the module tracks for players rather than for NPC sheets.
        // The one extra condition is that the weapon is actually carrying the
        // mod — `flags.cyberpunk5e.mods` records the prop_name, and the mod item
        // itself is long gone, having been consumed on install.
        if (weaponHasBulletStorm(item) && actor.type !== 'npc') {
            const btn = document.createElement("button");
            btn.type = "button";
            btn.dataset.action = "bulletStorm";
            const icon = document.createElement("i");
            // Explosion rather than burst: the Scatter button below reuses
            // fa-burst in its regular weight, and the two read as the same glyph
            // on a card that can show both at once.
            icon.className = "fas fa-explosion";
            btn.appendChild(icon);
            btn.append(" Bullet Storm (Action)");
            buttonDiv.append(btn);
            btn.addEventListener("click", bulletStormButtonListener);
        }

        // Spray, on the same player-only terms: it spends the module's ammo item
        // too. Gated on the `spray` weapon property rather than on an installed
        // mod, because spraying is something the flamethrower simply does.
        if (weaponCanSpray(item) && actor.type !== 'npc') {
            const btn = document.createElement("button");
            btn.type = "button";
            btn.dataset.action = "spray";
            const icon = document.createElement("i");
            icon.className = "fas fa-fire";
            btn.appendChild(icon);
            btn.append(" Spray (Replaces an Attack)");
            buttonDiv.append(btn);
            btn.addEventListener("click", sprayButtonListener);
        }

        // Rename Versatile button to Scatter for scatter weapons
        if (item.system.properties.has("scatter")) {
            const versatileButton = html.querySelector("[data-action^='versatile']");
            if (versatileButton) {
                versatileButton.innerHTML = '';
                const icon = document.createElement("i");
                icon.className = "fa-regular fa-burst";
                versatileButton.appendChild(icon);
                versatileButton.append(" Scatter ");
            }
        }
    }

    // ── Weapon mod button ──
    if (item.flags.cyberpunk5e.modification_props) {
        if (!buttonDiv) {
            buttonDiv = document.createElement("div");
            buttonDiv.className = "card-buttons";
            html.querySelector(".card-header").after(buttonDiv);
        }
        const btn = document.createElement("button");
        btn.type = "button";
        btn.dataset.action = "modifyWeapon";
        const icon = document.createElement("i");
        icon.className = "fas fa-screwdriver-wrench";
        btn.appendChild(icon);
        // "Modify Weapon" / "Attach to Weapon" / "Detach from Weapon": the card's
        // button is the only thing on screen naming the action, so it says which
        // kind of upgrade this is and, for an attachment, which way it will go.
        btn.append(` ${applyChatButtonLabel(item)}`);
        buttonDiv.append(btn);
        btn.addEventListener("click", modifyButtonListener);
    }
}

// ─── Hook ─────────────────────────────────────────────────────────────────────

Hooks.once("setup", () => {
    Hooks.on("renderChatMessage", async (chatItem, [html]) => {
        if (!chatItem.flags.dnd5e?.use) return;
        renderChatButtons(chatItem, html);
    });
});
