/**
 * Injects a "Cyberpunk" tab into item sheets for items with cyberpunk5e flags.
 * Supports: firearms, core weapons, weapon mods, ammo containers.
 */

const AMMO_TYPES = ["bullets", "shells", "arrows", "bolts"];

/**
 * Renders the installed-upgrade list plus the "Installed Mods" header. Only
 * permanent modifications count against the weapon's slots; attachments are
 * unlimited, so they are listed but not counted.
 *
 * An attachment is meant to come off, and either way out is a normal player
 * action: the Detach button on the attachment's own chat card, which hands the
 * item back, or this button, which is the way out when that item has been lost.
 * A permanent modification is a different matter — it is not meant to come off at
 * all, so its button is a GM repair tool, shown to a GM only, and clicking it
 * asks first.
 *
 * @param {object} flags - The item's `flags.cyberpunk5e`
 * @returns {{modSlots: number, header: string, list: string}}
 */
function buildModSlotSection(flags) {
    const modSlots = flags.mod_slots ?? CP_DEFAULT_MOD_SLOTS;
    const installedMods = flags.mods ?? [];
    const usedSlots = countModificationsIn(installedMods);
    const isGM = game.user?.isGM ?? false;

    const list = installedMods.length > 0
        ? installedMods.map(m => {
            const attachment = isAttachmentPropName(m);
            const removable = attachment || isGM;
            const title = attachment ? "Detach" : "Uninstall permanently (GM only)";
            const remove = removable
                ? `<a class="cp-remove-mod" data-mod="${m}" data-permanent="${!attachment}"
                      title="${title}"><i class="fas fa-times"></i></a>`
                : `<span class="hint" title="A modification is permanent.">
                      <i class="fas fa-lock"></i></span>`;
            return `
            <li class="flexrow">
                <span>${getUpgradeDisplayName(m)}</span>
                <span class="hint">${attachment ? "attachment" : "modification"}</span>
                ${remove}
            </li>`;
        }).join("")
        : `<li class="hint">No mods installed.</li>`;

    return {
        modSlots,
        header: `Installed Mods (${usedSlots}/${modSlots} slots used)`,
        list
    };
}

/**
 * True if one of the item's enchantments is currently overriding this path, in
 * which case the field is displayed read-only: editing it would write the
 * enchanted value back as the weapon's base value. This mirrors how dnd5e locks
 * fields an enchantment has overridden.
 * @param {Item} item
 * @param {string} path - e.g. "flags.cyberpunk5e.str_req"
 * @returns {boolean}
 */
function isOverriddenByEnchantment(item, path) {
    return foundry.utils.getProperty(item.overrides ?? {}, path) !== undefined;
}

// ─── Tab HTML builders ────────────────────────────────────────────────────────

function buildFirearmTab(item, flags) {
    const ammoOptions = AMMO_TYPES.map(t =>
        `<option value="${t}" ${flags.ammo_type === t ? "selected" : ""}>${CyberpunkCommon.capitalize(t)}</option>`
    ).join("");

    const { modSlots, header, list: modList } = buildModSlotSection(flags);

    // The `strreq` weapon property is a bare boolean: it records that a Strength
    // requirement exists, which the requirements schema and the Bipod rules key
    // off, but carries no number. The number lives here so that High Impact Shots
    // can add 2 to it.
    const strReqLocked = isOverriddenByEnchantment(item, "flags.cyberpunk5e.str_req");

    // Same reasoning for the reload capacity, which Extended Magazine raises by
    // half while it is attached. The number shown here is the enchanted one, so
    // leaving the field editable means any stray edit saves the boosted capacity
    // as the weapon's base — and then detaching subtracts from that inflated
    // figure instead of restoring the original.
    const reloadLocked = isOverriddenByEnchantment(item, "flags.cyberpunk5e.reload");

    return `
        <div class="form-group">
            <label>Ammo Type</label>
            <select class="cp-flag-field" data-flag="ammo_type">
                ${ammoOptions}
            </select>
        </div>
        <div class="form-group">
            <label>Reload Capacity</label>
            <input type="number" class="cp-flag-field" data-flag="reload"
                   value="${flags.reload ?? 0}" min="0" ${reloadLocked ? "disabled" : ""} />
            ${reloadLocked
                ? `<p class="hint">Raised by an attached upgrade.</p>`
                : ""}
        </div>
        <div class="form-group">
            <label>Strength Requirement</label>
            <input type="number" class="cp-flag-field" data-flag="str_req"
                   value="${flags.str_req ?? 0}" min="0" ${strReqLocked ? "disabled" : ""} />
            <p class="hint">${strReqLocked
                ? "Raised by an installed modification."
                : "0 for none. The <em>strength</em> weapon property marks that a requirement exists."}</p>
        </div>
        <div class="form-group">
            <label>Mod Slots</label>
            <input type="number" class="cp-flag-field" data-flag="mod_slots" value="${modSlots}" min="0" max="10" />
        </div>
        <div class="form-group">
            <label>Nickname</label>
            <input type="text" class="cp-flag-field" data-flag="nickname" value="${flags.nickname ?? ""}" />
        </div>
        <h3 class="form-header">${header}</h3>
        <ul class="cp-mod-list">${modList}</ul>
    `;
}

function buildWeaponTab(flags) {
    const { modSlots, header, list: modList } = buildModSlotSection(flags);

    return `
        <div class="form-group">
            <label>Nickname</label>
            <input type="text" class="cp-flag-field" data-flag="nickname" value="${flags.nickname ?? ""}" />
        </div>
        <div class="form-group">
            <label>Mod Slots</label>
            <input type="number" class="cp-flag-field" data-flag="mod_slots" value="${modSlots}" min="0" max="10" />
        </div>
        <h3 class="form-header">${header}</h3>
        <ul class="cp-mod-list">${modList}</ul>
    `;
}

function buildModTab(flags) {
    const props = flags.modification_props ?? {};
    const reqs = props.requirements ?? {};
    const appliedTo = props.applied_to ?? "—";

    // `upgrade_type` replaced the `reversible` boolean; fall back to it for
    // documents that predate the field.
    const upgradeType = (props.upgrade_type === "attachment" || props.upgrade_type === "modification")
        ? props.upgrade_type
        : (props.reversible ? "attachment" : "modification");

    const list = (arr, empty) => (arr ?? []).length > 0 ? arr.join(", ") : empty;
    const reqTypes = list(reqs.types, "Any");
    const reqBaseItems = list(reqs.baseItem, "Any");
    const reqDmg = list(Array.isArray(reqs.dmg) ? reqs.dmg : [], "Any");
    const reqProps = Object.keys(reqs.properties ?? {}).length > 0
        ? Object.entries(reqs.properties).map(([k, v]) => `${k}: ${v}`).join(", ")
        : "None";
    const reqCompare = (reqs.compare ?? []).length > 0
        ? reqs.compare.map(c => `${c.path} ${c.op} ${c.value}`).join(", ")
        : "None";
    const reqConflicts = list(reqs.conflicts, "None");

    // The declared change list this upgrade writes onto a weapon as a dnd5e
    // enchantment. A change carrying a `when` clause is only emitted for a weapon
    // that matches it, evaluated against the weapon's state before the install.
    // A change carrying an `effect` name is written as its own separately
    // toggleable effect, which is worth showing: it is what the GM will find in
    // the weapon's Effects tab rather than one row named after the upgrade.
    const declaredChanges = props.enchant?.changes ?? [];
    const enchantChanges = declaredChanges.length > 0
        ? `<ul class="cp-mod-list">${declaredChanges.map(c => `
            <li class="hint"><code>${c.key}</code> ${c.mode} <code>${c.value}</code>${
                c.when ? ` <em>when ${JSON.stringify(c.when)}</em>` : ""
            }${c.effect ? ` <em>as "${c.effect}"</em>` : ""}</li>`).join("")}</ul>`
        : `<p class="hint">None — this upgrade's rules are played out at the table.</p>`;

    return `
        <div class="form-group">
            <label>Prop Name</label>
            <input type="text" class="cp-flag-field" data-flag-path="modification_props.prop_name" value="${props.prop_name ?? ""}" />
        </div>
        <div class="form-group">
            <label>Upgrade Type</label>
            <select class="cp-flag-field" data-flag-path="modification_props.upgrade_type">
                <option value="attachment" ${upgradeType === "attachment" ? "selected" : ""}>Attachment (reversible, no slot)</option>
                <option value="modification" ${upgradeType === "modification" ? "selected" : ""}>Modification (permanent, uses a slot)</option>
            </select>
        </div>
        <div class="form-group">
            <label>Allowed on Magical Weapons</label>
            <input type="checkbox" class="cp-flag-field" data-flag-path="modification_props.allow_magical" ${props.allow_magical !== false ? "checked" : ""} />
        </div>
        <h3 class="form-header">Requirements</h3>
        <div class="form-group">
            <label>Weapon Types</label>
            <p class="hint">${reqTypes}</p>
        </div>
        <div class="form-group">
            <label>Base Weapons</label>
            <p class="hint">${reqBaseItems}</p>
        </div>
        <div class="form-group">
            <label>Damage Types</label>
            <p class="hint">${reqDmg}</p>
        </div>
        <div class="form-group">
            <label>Properties</label>
            <p class="hint">${reqProps}</p>
        </div>
        <div class="form-group">
            <label>Comparisons</label>
            <p class="hint">${reqCompare}</p>
        </div>
        <div class="form-group">
            <label>Conflicts With</label>
            <p class="hint">${reqConflicts}</p>
            <p class="hint">Checked in both directions — an upgrade that names this
            one blocks it too, whichever is installed first.</p>
        </div>
        <h3 class="form-header">Enchantment</h3>
        <div class="form-group">
            <label>Changes</label>
            ${enchantChanges}
        </div>
        <h3 class="form-header">Status</h3>
        <div class="form-group">
            <label>Applied</label>
            <p class="hint">${props.applied ? `Yes (to item ${appliedTo})` : "No"}</p>
        </div>
    `;
}

function buildAmmoContainerTab(flags) {
    const ammoOptions = AMMO_TYPES.map(t =>
        `<option value="${t}" ${flags.ammo_type === t ? "selected" : ""}>${CyberpunkCommon.capitalize(t)}</option>`
    ).join("");

    return `
        <div class="form-group">
            <label>Ammo Type</label>
            <select class="cp-flag-field" data-flag="ammo_type">
                ${ammoOptions}
            </select>
        </div>
        <div class="form-group">
            <label>Capacity</label>
            <input type="number" class="cp-flag-field" data-flag="capacity" value="${flags.capacity ?? 0}" min="0" />
        </div>
    `;
}

// ─── Tab detection ────────────────────────────────────────────────────────────

function getCyberpunkTabContent(item, flags) {
    // Ammo container
    if (flags.item_type === "container") return buildAmmoContainerTab(flags);

    // Weapon mod
    if (flags.modification_props) return buildModTab(flags);

    // Firearm (has reload/ammo_type)
    if (flags.hasOwnProperty("reload")) return buildFirearmTab(item, flags);

    // Core melee/ranged weapon (has mods but no ammo)
    if (flags.hasOwnProperty("mods")) return buildWeaponTab(flags);

    return null;
}

// ─── Event listeners ──────────────────────────────────────────────────────────

function bindTabListeners(html, item) {
    // Save simple flag fields on change
    html.querySelectorAll(".cp-flag-field").forEach(el => {
        el.addEventListener("change", async () => {
            const flagKey = el.dataset.flag;
            const flagPath = el.dataset.flagPath;
            let value = el.type === "checkbox" ? el.checked
                : el.type === "number" ? Number(el.value)
                : el.value;

            if (flagKey) {
                await item.update({ [`flags.cyberpunk5e.${flagKey}`]: value });
            } else if (flagPath) {
                // Deep path like "modification_props.upgrade_type"
                const parts = flagPath.split(".");
                const topKey = parts[0];
                const existing = foundry.utils.deepClone(item.flags.cyberpunk5e[topKey] ?? {});
                let obj = existing;
                for (let i = 1; i < parts.length - 1; i++) obj = obj[parts[i]];
                obj[parts[parts.length - 1]] = value;

                // `reversible` is kept only as a fallback for pre-`upgrade_type`
                // documents; keep the two in step when either is edited here.
                if (flagPath === "modification_props.upgrade_type") {
                    existing.reversible = value === "attachment";
                } else if (flagPath === "modification_props.reversible") {
                    existing.upgrade_type = value ? "attachment" : "modification";
                }

                await item.update({ [`flags.cyberpunk5e.${topKey}`]: existing });
            }
        });
    });

    // Remove mod buttons.
    //
    // This used to strip the prop_name from the array and nothing else, leaving
    // every stat change the upgrade had made behind. `removeInstalledUpgrade()`
    // deletes the upgrade's enchantment, its `<details class="cp-mod">` block and
    // its prop_name together, and releases the attachment item if one is still
    // flagged as attached to this weapon.
    html.querySelectorAll(".cp-remove-mod").forEach(btn => {
        btn.addEventListener("click", async (e) => {
            e.preventDefault();
            const propName = btn.dataset.mod;
            const permanent = btn.dataset.permanent === "true";

            if (permanent) {
                // A modification is permanent in the rules; getting one off a
                // weapon is a GM fixing a mistake, so make that explicit.
                const confirmed = await Dialog.confirm({
                    title: "Uninstall Modification",
                    content: `<p>Uninstall <strong>${getUpgradeDisplayName(propName)}</strong>
                        from ${item.name}?</p>
                        <p>Modifications are permanent — this is a GM repair, not a
                        detach. The modification's item is not returned.</p>`,
                    defaultYes: false
                });
                if (!confirmed) return;
            }

            await removeInstalledUpgrade(item, propName);
        });
    });
}

// ─── Hook ─────────────────────────────────────────────────────────────────────

Hooks.on("renderItemSheet", (app, [html], _data) => {
    const item = app.item;
    const flags = item.flags?.cyberpunk5e;
    if (!flags) return;

    const tabContent = getCyberpunkTabContent(item, flags);
    if (!tabContent) return;

    // Inject tab nav entry
    const nav = html.querySelector("nav.sheet-navigation.tabs");
    if (!nav) return;
    const tabLink = document.createElement("a");
    tabLink.className = "item";
    tabLink.dataset.tab = "cyberpunk";
    tabLink.dataset.group = "primary";
    tabLink.textContent = "Cyberpunk";
    nav.appendChild(tabLink);

    // Inject tab body
    const sheetBody = html.querySelector("section.sheet-body");
    if (!sheetBody) return;
    const tabDiv = document.createElement("div");
    tabDiv.className = "tab cyberpunk";
    tabDiv.dataset.group = "primary";
    tabDiv.dataset.tab = "cyberpunk";
    tabDiv.innerHTML = tabContent;
    sheetBody.appendChild(tabDiv);

    // Bind change/click listeners
    bindTabListeners(tabDiv, item);
});
