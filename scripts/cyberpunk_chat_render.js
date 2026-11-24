/**
 * Chat card rendering and button listeners for Cyberpunk 5e.
 * Adds Reload and weapon upgrade buttons to item chat cards.
 */

// ─── Reload ───────────────────────────────────────────────────────────────────

async function reloadButtonListener(event) {
    event.preventDefault();
    const button = event.currentTarget;
    const card = button.closest('.chat-card');
    const { actor, item } = await CyberpunkCommon.getActorAndItemFromCard(card);

    button.disabled = true;
    await Dialog.confirm({
        title: "Reload",
        content: `<p>Reload ${item.name}?</p>`,
        yes: () => reloadWeapon(actor, item),
        defaultYes: false
    });
    button.disabled = false;
}

// ─── Weapon Mod ───────────────────────────────────────────────────────────────

async function modifyButtonListener(event) {
    event.preventDefault();
    const button = event.currentTarget;
    const card = button.closest('.chat-card');
    const { actor, item } = await CyberpunkCommon.getActorAndItemFromCard(card);

    if (!item) return;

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
