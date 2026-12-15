/**
 * Registers this module's tool proficiencies with dnd5e.
 *
 * dnd5e 4.x replaced `CONFIG.DND5E.toolIds` — a flat map of key to item id —
 * with `CONFIG.DND5E.tools`, where each entry carries the ability its check
 * rolls against as well. `toolIds` survives as a deprecation Proxy that writes
 * through to `tools`, but it defaults every tool it creates to Intelligence,
 * which was wrong for seven of these twelve: the Drum Set, Guitar and Synth
 * Keyboard roll Charisma, the Mechanic's and Plumber's Tools roll Strength, and
 * the Demolitionist's Toolkit and Video Game Set roll Dexterity.
 *
 * The abilities here are copied from the tool items themselves in the
 * Cyberpunk Tools compendium, which is where the ruleset records them, so the
 * two cannot drift apart silently.
 *
 * Ids stay in `scope.collection.id` form: `Trait.getBaseItemUUID()` splits a
 * three-part identifier into a pack and a document id, so a compendium outside
 * dnd5e's own resolves the same way it did before.
 *
 * Every item listed here MUST carry `system.type.value` in its stored pack
 * source. `Trait.categories()` resolves these ids against the compendium
 * *index*, which is built from raw source and never runs `_migrateData`, so the
 * 3.x `toolType` key is not migrated for it and `index.system.type.value`
 * throws. That failure is not confined to tools: `TraitAdvancement` walks every
 * trait type at once, so one bad id here breaks every Trait advancement in the
 * world, Skills included. See docs/pack-workflow.md, "A compendium index never
 * runs a migration".
 */

const CP_TOOLS = {
    cybersurgery:  { ability: "int", id: "cyberpunk-5e.cyberpunk-tools.tcBRGi3sb6FytXdQ" },
    demolitionist: { ability: "dex", id: "cyberpunk-5e.cyberpunk-tools.ywq6x8tFcsV8Ha5o" },
    drum:          { ability: "cha", id: "cyberpunk-5e.cyberpunk-tools.nNdwyX65WPAMoYwd" },
    electrician:   { ability: "int", id: "cyberpunk-5e.cyberpunk-tools.lNg7z5p0zRYcmQwk" },
    geneticist:    { ability: "int", id: "cyberpunk-5e.cyberpunk-tools.bDKixXOH5ycxNobL" },
    guitar:        { ability: "cha", id: "cyberpunk-5e.cyberpunk-tools.8dbmEHauHoCwmB3n" },
    hacker:        { ability: "int", id: "cyberpunk-5e.cyberpunk-tools.3QBjLOSy8pQ6wZKP" },
    mechanic:      { ability: "str", id: "cyberpunk-5e.cyberpunk-tools.z97pOOKYF56UbEhD" },
    plumber:       { ability: "str", id: "cyberpunk-5e.cyberpunk-tools.MAxzEpc1L8ddbRjh" },
    roboticist:    { ability: "int", id: "cyberpunk-5e.cyberpunk-tools.l4B8ojDDAnmkR7rn" },
    synth:         { ability: "cha", id: "cyberpunk-5e.cyberpunk-tools.6znq44keZTdpQZTr" },
    videogame:     { ability: "dex", id: "cyberpunk-5e.cyberpunk-tools.dGnJq1sqBBB7Y7Rl" }
};

Hooks.once("init", () => {
    for (const [key, tool] of Object.entries(CP_TOOLS)) {
        CONFIG.DND5E.tools[key] = { ...tool };
    }
});
