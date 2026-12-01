/**
 * Common utility functions for Cyberpunk 5e module
 * Shared functions used across multiple scripts
 */
const CyberpunkCommon = {
    /**
     * Currency conversion rates to copper pieces (CP)
     */
    CP_CONVERSION_RATES: {
        'cp': 1,
        'sp': 10,
        'gp': 100,
        'ep': 500,
        'pp': 1000
    },

    /**
     * Resolves actor and item from a chat card element.
     *
     * The buttons on a card are drawn by `renderChatButtons()`, which resolves
     * its actor from `message.speaker.actor` and its item from
     * `message.flags.dnd5e.use.itemId`. This used to resolve both from the
     * card's own dataset instead, so a card whose dataset and flags disagreed
     * drew a button that then threw on click. Reading the message first keeps
     * the two in step; the dataset stays as a fallback for a card this module
     * did not draw the buttons for.
     *
     * Either half can come back undefined — a card outlives the item it was
     * made from — so every caller has to handle a miss rather than assume.
     *
     * @param {HTMLElement} card - The chat card DOM element
     * @returns {Promise<{actor: Actor|undefined, item: Item|undefined}>}
     */
    async getActorAndItemFromCard(card) {
        const messageId = card.closest(".message")?.dataset.messageId;
        const message = messageId ? game.messages.get(messageId) : null;

        // A token's synthetic actor is not in game.actors, so the token uuid
        // wins where there is one.
        const actor = card.dataset.tokenId
            ? (await fromUuid(card.dataset.tokenId))?.actor
            : game.actors.get(message?.speaker?.actor ?? card.dataset.actorId);

        const itemId = message?.flags?.dnd5e?.use?.itemId ?? card.dataset.itemId;
        const item = itemId ? actor?.items.get(itemId) : undefined;
        return { actor, item };
    },

    /**
     * Resolves a chat card's actor and item, telling the user when the item is
     * gone instead of throwing. A card can outlive the item it was made from —
     * deleted, re-imported with a new id, or posted by a different actor — and
     * a button that does nothing with no explanation reads as a broken module.
     *
     * @param {HTMLElement} card - The chat card DOM element
     * @returns {Promise<{actor: Actor, item: Item}|null>} null if either is gone
     */
    async requireActorAndItemFromCard(card) {
        const { actor, item } = await this.getActorAndItemFromCard(card);
        if (!actor || !item) {
            ui.notifications?.warn(
                "This card's item is no longer on its owner — use the item from the character sheet instead."
            );
            return null;
        }
        return { actor, item };
    },

    /**
     * Strips bracketed suffix from item names (e.g., "Weapon [Modified]" -> "Weapon")
     * @param {string} name - The item name
     * @returns {string} The base name without bracketed suffix
     */
    getBaseName(name) {
        return name.includes('[')
            ? name.substring(0, name.lastIndexOf('[')).trim()
            : name;
    },

    /**
     * Capitalizes the first letter of a string
     * @param {string} str - The string to capitalize
     * @returns {string} The string with first letter capitalized
     */
    capitalize(str) {
        return str.charAt(0).toUpperCase() + str.slice(1);
    },

    /**
     * Formats an internal key for display: splits on hyphens, underscores and
     * whitespace, then capitalizes each word. Used as the last-resort display
     * name for a mod prop_name, which is a lowercase key ("high-impact").
     *
     * Note that the separator is lost, so "mono-edge" becomes "Mono Edge".
     * Where the mod item itself is reachable, `getUpgradeDisplayName()` in
     * cyberpunk_mods.js prefers its authored name over this.
     * @param {string} str - The key to format
     * @returns {string} The key as title-cased words ("High Impact")
     */
    titleCase(str) {
        return String(str ?? "")
            .split(/[-_\s]+/)
            .filter(Boolean)
            .map(word => word.charAt(0).toUpperCase() + word.slice(1))
            .join(" ");
    },

    /**
     * Calculates total value in copper pieces (CP) from currency object
     * @param {Object} currency - Currency object with pp, gp, ep, sp, cp properties
     * @returns {number} Total value in copper pieces
     */
    getTotalCP(currency) {
        return 1000 * currency.pp + 100 * currency.gp + 50 * currency.ep + 10 * currency.sp + currency.cp;
    },

    /**
     * Subtracts an amount (in CP) from a currency object, handling currency conversion
     * @param {Object} currency - Currency object with pp, gp, ep, sp, cp properties
     * @param {number} amount - Amount to subtract in copper pieces
     * @returns {Object} New currency object after subtraction
     */
    subtractCP(currency, amount) {
        let cpToSubtract = amount;
        const currencyToUse = {
            'pp': currency.pp,
            'gp': currency.gp,
            'ep': currency.ep,
            'sp': currency.sp,
            'cp': currency.cp
        };

        while (cpToSubtract >= 1000 && currencyToUse.pp > 0) {
            currencyToUse.pp -= 1;
            cpToSubtract -= 1000;
        }

        if (cpToSubtract > 0 && currencyToUse.pp > 0) {
            currencyToUse.gp += 10 * currencyToUse.pp;
            currencyToUse.pp = 0;
        }

        while (cpToSubtract >= 100 && currencyToUse.gp > 0) {
            currencyToUse.gp -= 1;
            cpToSubtract -= 100;
        }

        if (cpToSubtract > 0 && currencyToUse.gp > 0) {
            currencyToUse.sp += 10 * currencyToUse.gp;
            currencyToUse.gp = 0;
        }

        while (cpToSubtract >= 50 && currencyToUse.ep > 0) {
            currencyToUse.ep -= 1;
            cpToSubtract -= 50;
        }

        while (cpToSubtract >= 10 && currencyToUse.sp > 0) {
            currencyToUse.sp -= 1;
            cpToSubtract -= 10;
        }

        if (cpToSubtract > 0 && currencyToUse.sp > 0) {
            currencyToUse.cp += 10 * currencyToUse.sp;
            currencyToUse.sp = 0;
        }

        currencyToUse.cp -= cpToSubtract;

        return currencyToUse;
    }
};
