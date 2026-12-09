/**
 * Chat card rendering and button listeners for Cyberpunk 5e.
 *
 * What is left here is the old weapon-upgrade path, kept until the native Enchant
 * route is signed off, and the card buttons for activities that are deliberately
 * out of the activity picker. Reload, Spray and Bullet Storm all used to be
 * buttons built here; each is now an activity dnd5e rolls itself.
 */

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

    // Re-enable only if the mod item is still on the actor: installing a
    // modification consumes it, and a button that re-enables itself over a
    // deleted item invites a second click that cannot work. The item id comes
    // from the resolved document now — a 4.x activity card has no dataset to
    // read it from.
    if (actor.items.get(item.id)) {
        button.disabled = false;
    }
}

// ─── Card activities ──────────────────────────────────────────────────────────

/**
 * Uses one of the weapon's card activities — a Scatter, or an action an upgrade
 * granted it.
 *
 * These are registered as dnd5e riders so they stay out of the activity picker,
 * which means `Item5e#use()` will not reach them; the activity is used directly
 * instead.
 */
async function cardActivityButtonListener(event) {
    event.preventDefault();
    const button = event.currentTarget;
    const card = button.closest('.chat-card');
    const resolved = await CyberpunkCommon.requireActorAndItemFromCard(card);
    if (!resolved) return;
    const { item } = resolved;

    const activity = item.system.activities?.get(button.dataset.activityId);
    if (!activity) {
        ui.notifications?.warn(`${item.name} no longer has that action.`);
        return;
    }

    button.disabled = true;
    try {
        await activity.use({ event });
    } finally {
        button.disabled = false;
    }
}

// ─── Chat Card Rendering ──────────────────────────────────────────────────────

async function renderChatButtons(chatItem, html) {
    const { actor, item } = await CyberpunkCommon.getActorAndItemFromMessage(chatItem);
    if (!actor || !item || !item.flags.cyberpunk5e) return;

    // An activity card only renders `.card-buttons` when the activity gave it
    // buttons of its own, so every branch below has to be prepared to create it.
    const buttons = () => {
        let div = html.querySelector('.card-buttons');
        if (!div) {
            div = document.createElement("div");
            div.className = "card-buttons";
            html.querySelector(".card-header").after(div);
        }
        return div;
    };

    // ── Weapon buttons ──
    if (item.type === 'weapon') {
        // ── Card activities ──
        //
        // A weapon's Scatter, and anything an upgrade granted it, live as real
        // dnd5e activities that are kept out of the activity picker (see
        // `getCardActivityIds()`). This is how a player reaches them: one button
        // per activity, named after it.
        //
        // Scatter used to be a renamed Versatile button here. dnd5e 4.x deleted
        // that button and gated versatile damage on the `ver` property, which a
        // shotgun does not have, so the scatter dice had no route to a roll at
        // all until they became an activity of their own.
        for (const id of getCardActivityIds(item)) {
            const activity = item.system.activities?.get(id);
            if (!activity) continue;
            const btn = document.createElement("button");
            btn.type = "button";
            btn.dataset.action = "cpCardActivity";
            btn.dataset.activityId = id;
            const icon = document.createElement("i");
            icon.className = "fa-regular fa-burst";
            btn.appendChild(icon);
            btn.append(` ${activity.name ?? "Activity"}`);
            buttons().append(btn);
            btn.addEventListener("click", cardActivityButtonListener);
        }
    }

    // ── Weapon mod button ──
    if (item.flags.cyberpunk5e.modification_props) {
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
        buttons().append(btn);
        btn.addEventListener("click", modifyButtonListener);
    }
}

// ─── Hook ─────────────────────────────────────────────────────────────────────

Hooks.once("setup", () => {
    Hooks.on("renderChatMessage", async (chatItem, [html]) => {
        // `messageType` tells a usage card apart from the roll messages an
        // activity posts afterwards. 3.x only ever had the one card per use, so
        // the presence of `flags.dnd5e.use` was enough to identify it; in 4.x an
        // attack posts a usage card and then separate attack and damage roll
        // messages, and only the first of those should grow our buttons.
        if (chatItem.flags.dnd5e?.messageType !== "usage") return;
        await renderChatButtons(chatItem, html);
    });
});
