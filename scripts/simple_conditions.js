/**
 * Conditions.
 *
 * dnd5e 4.4.4 ships 26 conditions of its own plus 14 plain statuses, and
 * building on those is worth a great deal more than replacing them. A native
 * condition carries its reference journal entry, takes part in
 * `CONFIG.DND5E.conditionEffects`, and — the one that matters most here — can
 * be picked in an actor's condition-immunity trait, because that trait's
 * choices are read straight off `conditionTypes`.
 *
 * This file used to write 53 entries into `CONFIG.DND5E.statusEffects` on the
 * `ready` hook. That registry is consumed by the system's own
 * `_configureStatusEffects()`, which runs inside dnd5e's `init` and rebuilds
 * `CONFIG.statusEffects` from scratch — so by `ready` the array has long since
 * been built and every one of those 53 registrations was being discarded. The
 * work now happens on `setup`, which is after dnd5e's `init` whatever order the
 * module and the system happen to load in, and writes to `CONFIG.statusEffects`
 * directly.
 *
 * So, three jobs:
 *
 *   1. re-skin the native entries with this module's art;
 *   2. register the statuses this ruleset adds that dnd5e has no equivalent
 *      for;
 *   3. give burning and irradiated their levels.
 *
 * Nothing here automates what a condition does. Per the wiki, burning's 1d6 of
 * fire per level and irradiated's d4 penalties are read off the condition and
 * applied at the table; what the module owes the table is the level being
 * visible on the token and settable from the HUD, the way exhaustion's is.
 */
const CyberpunkConditions = (() => {
    const ART = "modules/cyberpunk-5e/assets/condition_icons";

    /**
     * Native ids, mapped to the module's art for them. Keeping the artwork is
     * the whole reason this is a re-skin rather than a deletion: the native
     * behaviour comes along for free, and the icons still look like the rest of
     * the set. Left alone deliberately: `dead`, which has no art here and keeps
     * Foundry's skull, and the pseudo-conditions this ruleset never uses
     * (cursed, dehydration, diseased, falling, malnutrition, silenced,
     * suffocation, transformed).
     */
    const RESKIN = {
        bleeding: "bleeding",
        blinded: "blinded",
        burrowing: "burrowing",
        charmed: "charmed",
        concentrating: "concentrating",
        coverHalf: "cover_half",
        coverThreeQuarters: "cover_three_quarters",
        coverTotal: "cover_full",
        deafened: "deafened",
        dodging: "dodging",
        ethereal: "ethereal",
        flying: "flying",
        frightened: "frightened",
        grappled: "grappled",
        hiding: "hidden",
        incapacitated: "incapacitated",
        invisible: "invisible",
        marked: "marked",
        paralyzed: "paralyzed",
        petrified: "petrified",
        poisoned: "poisoned",
        prone: "prone",
        restrained: "restrained",
        sleeping: "sleeping",
        stable: "stabilized",
        stunned: "stunned",
        surprised: "surprised",
        unconscious: "unconscious"
    };

    /**
     * Conditions this ruleset adds. These go in `conditionTypes`, so they list
     * on a sheet and can be selected as an immunity — the test for membership
     * is whether being immune to it is a thing a creature could plausibly be.
     */
    const CONDITIONS = {
        confused: "Confused",
        disarmed: "Disarmed",
        hexed: "Hexed",
        slashed: "Slashed",
        weakened: "Weakened"
    };

    /**
     * Statuses this ruleset adds. Buffs and tactical markers rather than
     * conditions: nothing is ever immune to being inspired, so they stay out of
     * `conditionTypes` and off the immunity list, exactly as dnd5e keeps
     * `dodging` and `flying` out of it.
     */
    const MARKERS = {
        bardicInspired: ["Bardic Inspired", "bardic_inspired"],
        blessed: ["Blessed", "blessed"],
        bolstered: ["Bolstered", "bolstered"],
        hasted: ["Hasted", "hasted"],
        inspired: ["Inspired", "inspired"],
        mirrored: ["Mirrored", "mirrored"],
        mounted: ["Mounted", "mounted"],
        obscured: ["Obscured", "obscured"],
        raging: ["Raging", "raging"],
        shielding: ["Shielding", "shielding"],
        shifting: ["Shifting", "shifting"],
        truesighted: ["Truesighted", "truesighted"]
    };

    /**
     * The levelled conditions. `burning` is native but flagged `pseudo: true`,
     * which keeps it off the sheet's condition list, so that flag comes off.
     * `irradiated` is ours entirely.
     *
     * `levels` is the same key dnd5e reads for exhaustion, and `icon` the same
     * one `_getExhaustionImage()` splits on, so a level's art is
     * `<path>-<level>.<ext>` — which is why the icons are `burning-1.png` and
     * not `burning_1.png`.
     */
    const LEVELED = {
        burning: { name: "Burning", levels: 3, art: "burning" },
        irradiated: { name: "Irradiated", levels: 6, art: "irradiated" }
    };

    /**
     * The id an effect for a status gets. The sheet looks a condition up by
     * `staticID("dnd5e" + id)` to decide whether it is active, so a `cp5e`
     * prefix would leave every one of these showing as permanently off.
     * @param {string} id  The status id.
     * @returns {string}   The 16-character effect id.
     */
    const effectId = id => dnd5e.utils.staticID(`dnd5e${id}`);

    /**
     * The art for one level of a levelled condition.
     * @param {string} art    The art's base name.
     * @param {number} level  The level.
     * @returns {string}      A path into the module's icons.
     */
    const levelImage = (art, level) => `${ART}/${art}-${level}.png`;

    /**
     * Add a status to `CONFIG.statusEffects`, or merge into the native entry if
     * one is already there. This is what `_configureStatusEffects()` does with
     * `addEffect`, minus the parts that only matter while the array is being
     * built from nothing.
     * @param {string} id    The status id.
     * @param {object} data  The entry's data.
     * @returns {object}     The entry now in the array.
     */
    function registerStatus(id, data) {
        const existing = CONFIG.statusEffects.find(effect => effect.id === id);
        if (existing) return foundry.utils.mergeObject(existing, data);
        CONFIG.statusEffects.push({ id, _id: effectId(id), ...data });
        return CONFIG.statusEffects.at(-1);
    }

    /**
     * The level of a levelled condition on an actor. Zero when the condition is
     * not on it at all. An effect with no level flag counts as level 1, which
     * is what you get from toggling the condition on by any other route — the
     * sheet's own condition list, say, or `toggleStatusEffect`.
     *
     * Read directly rather than with `getFlag`, for the reason set out at length
     * over `removeModEnchantment()` in `cyberpunk_mods.js`: Foundry validates a
     * flag scope against the active package ids, this module's id is
     * `cyberpunk-5e` and its flag namespace is `cyberpunk5e`, so
     * `getFlag("cyberpunk5e", …)` throws. Writing is not validated the same way,
     * which is why `setConditionLevel()` below can use the path form and only
     * the read ever failed.
     * @param {Actor5e} actor  The actor.
     * @param {string} id      The status id.
     * @returns {number}       The level.
     */
    function conditionLevel(actor, id) {
        const effect = actor?.effects.get(effectId(id));
        if (!effect) return 0;
        return foundry.utils.getProperty(effect, "flags.cyberpunk5e.level") ?? 1;
    }

    /**
     * Set the level of a levelled condition, creating the effect if it is not
     * there yet and deleting it at zero. The level is kept on the effect rather
     * than on the actor because exhaustion's lives in the actor schema, at
     * `system.attributes.exhaustion`, and a module cannot extend that.
     * @param {Actor5e} actor  The actor.
     * @param {string} id      The status id.
     * @param {number} level   The level to set, clamped to the condition's max.
     * @returns {Promise<number>}  The level that was set.
     */
    async function setConditionLevel(actor, id, level) {
        const config = LEVELED[id];
        if (!actor || !config) return 0;

        level = Math.clamp(level, 0, config.levels);
        const effect = actor.effects.get(effectId(id));

        if (!level) {
            await effect?.delete();
            return 0;
        }

        const changes = {
            name: `${config.name} ${level}`,
            img: levelImage(config.art, level),
            "flags.cyberpunk5e.level": level
        };

        if (effect) await effect.update(changes);
        else {
            const created = await ActiveEffect.implementation.fromStatusEffect(id);
            await ActiveEffect.implementation.create(
                foundry.utils.mergeObject(created.toObject(), changes),
                { parent: actor, keepId: true }
            );
        }

        return level;
    }

    /**
     * Show a levelled condition's level on the token HUD, by swapping the icon
     * the way dnd5e does for exhaustion. The `objectPosition` shove is theirs
     * too: it moves the original <img> out of frame so the background shows.
     * @param {Application} app            The TokenHUD application.
     * @param {jQuery|HTMLElement} html    Its HTML.
     */
    function onTokenHUDRender(app, html) {
        html = html instanceof HTMLElement ? html : html[0];
        const actor = app.object?.actor;
        if (!actor) return;

        for (const [id, config] of Object.entries(LEVELED)) {
            const level = conditionLevel(actor, id);
            if (!level) continue;
            const element = html.querySelector(`[data-status-id="${id}"]`);
            if (!element) continue;
            element.style.objectPosition = "-100px";
            element.style.background = `url('${levelImage(config.art, level)}') no-repeat center / contain`;
        }
    }

    /**
     * Cycle a levelled condition from the token HUD: left-click up a level,
     * right-click down one, off at zero. Registered in the capture phase so it
     * runs before the HUD's own handler, which would otherwise toggle the
     * condition wholesale.
     * @param {PointerEvent} event  The click or contextmenu event.
     */
    function onClickTokenHUD(event) {
        const target = event.target;
        if (!target.classList?.contains("effect-control")) return;

        const id = target.dataset?.statusId;
        if (!(id in LEVELED)) return;

        const actor = canvas.hud.token.object?.actor;
        if (!actor) return;

        event.preventDefault();
        event.stopPropagation();

        const level = conditionLevel(actor, id);
        setConditionLevel(actor, id, event.button === 0 ? level + 1 : level - 1);
    }

    /**
     * Everything above, applied to CONFIG.
     */
    function configureConditions() {
        // 1. The native entries keep their behaviour and take the module's art.
        for (const [id, art] of Object.entries(RESKIN)) {
            registerStatus(id, { img: `${ART}/${art}.png` });
        }

        // Exhaustion is native, levelled natively, and has art here under its
        // own name. `icon` is the key `_getExhaustionImage()` splits, and the
        // entry in `CONFIG.statusEffects` is a clone made before this point, so
        // both want setting.
        if (CONFIG.DND5E.conditionTypes.exhaustion) {
            CONFIG.DND5E.conditionTypes.exhaustion.icon = `${ART}/exhausted.png`;
            registerStatus("exhaustion", { img: `${ART}/exhausted.png` });
        }

        // 2. What this ruleset adds.
        for (const [id, name] of Object.entries(CONDITIONS)) {
            CONFIG.DND5E.conditionTypes[id] = { label: name, icon: `${ART}/${id}.png` };
            registerStatus(id, { name, img: `${ART}/${id}.png` });
        }
        for (const [id, [name, art]] of Object.entries(MARKERS)) {
            // The system's own registry is written for consistency's sake —
            // `actor.mjs` reads two of its entries at runtime — but it is
            // `registerStatus` that puts these in front of anybody.
            CONFIG.DND5E.statusEffects[id] = { name, img: `${ART}/${art}.png` };
            registerStatus(id, { name, img: `${ART}/${art}.png` });
        }

        // 3. Burning and irradiated, with levels.
        for (const [id, config] of Object.entries(LEVELED)) {
            const icon = `${ART}/${config.art}.png`;
            const existing = CONFIG.DND5E.conditionTypes[id] ?? {};

            // Native burning is `pseudo: true`, which filters it out of the
            // sheet's condition list. This ruleset uses it, so that comes off.
            delete existing.pseudo;

            CONFIG.DND5E.conditionTypes[id] = foundry.utils.mergeObject(existing, {
                label: config.name,
                icon,
                levels: config.levels
            });
            registerStatus(id, { name: config.name, img: icon });
        }

        // `i18nInit` has already sorted the array by the time `setup` runs, so
        // the entries pushed above would otherwise sit at the end of the HUD.
        CONFIG.statusEffects.sort((a, b) => String(a.name).localeCompare(String(b.name), game.i18n.lang));
    }

    // HOOKS
    // `setup` rather than `init`: dnd5e builds `CONFIG.statusEffects` during
    // its own `init`, and nothing fixes the order two `init` listeners run in.
    Hooks.once("setup", () => {
        configureConditions();
        Hooks.on("renderTokenHUD", onTokenHUDRender);
        document.addEventListener("click", onClickTokenHUD, { capture: true });
        document.addEventListener("contextmenu", onClickTokenHUD, { capture: true });
    });

    return { conditionLevel, setConditionLevel, LEVELED };
})();
