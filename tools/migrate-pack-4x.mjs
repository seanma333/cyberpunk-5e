/**
 * Bring a pack's committed JSON up to the dnd5e 4.4.4 schema.
 *
 * WHY THIS EXISTS. Most of src/packs is still dnd5e 2.1.4-era source data. It
 * works, because the system's own `_migrateData` runs on every load and moves
 * the old fields into place before anything reads them -- which is also why it
 * has never needed fixing. The cost shows up the moment our own code reads a
 * pack *file* rather than a live document: a raw 2.x item has no
 * `system.type.value`, so every predicate written against the 4.x path has to
 * carry a second path for the old one, forever, and a missing field reads as
 * "no match" rather than as an error. Armor modifications would be the first
 * feature to read armor items that way, hence starting with that pack.
 *
 * WHAT IT IS NOT. Not a world migration -- nothing here touches an actor, an
 * item on a sheet, or a scene. It rewrites committed pack source only, and the
 * result is what Foundry would have stored had the pack been authored at 4.4.4.
 *
 * FAITHFUL TO THE SYSTEM, WITH ONE DELIBERATE DIVERGENCE. Every transform below
 * mirrors a named function in dnd5e 4.4.4, cited at its call site, so the output
 * matches what the system would produce. The exception is `proficient`, which
 * the system migrates `false -> 0`; see migrateEquipment for why that is wrong
 * for armor and what is done instead.
 *
 * Usage:
 *   node tools/migrate-pack-4x.mjs --pack cyberpunk-armor --check
 *   node tools/migrate-pack-4x.mjs --pack cyberpunk-armor
 *
 * Run `npm run unpack -- <pack>` FIRST, with Foundry closed. Foundry is often
 * ahead of src, and this rewrites src wholesale.
 */

import { readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PACKS_DIR = path.join(ROOT, "src", "packs");

const SYSTEM_VERSION = "4.4.4";
const CORE_VERSION = "12.343";

/** The item types this script knows how to migrate. */
const SUPPORTED = new Set(["equipment"]);

/**
 * Fields the 4.4.4 `equipment` schema does not define.
 *
 * dnd5e 2.x gave every item the whole activation/attack/damage block whether or
 * not it could use it; 4.x moved that onto activities, and armor has none. The
 * system drops these silently on load, so they are noise in the committed
 * source -- 15 dead keys per item, each of which reads as a real field to
 * anything inspecting the JSON.
 */
const DROPPED = [
    "ability", "actionType", "activation", "attackBonus", "baseItem", "chatFlavor",
    "consume", "critical", "damage", "duration", "formula", "range", "save",
    "stealth", "target"
];

/* -------------------------------------------- */
/*  Field migrations                            */
/* -------------------------------------------- */

/**
 * `weight: 8` to `weight: { value: 8, units: "lb" }`.
 * Mirrors `PhysicalItemTemplate.#migrateWeight` (dnd5e.mjs:29221). "lb" is what
 * `defaultUnits("weight")` returns for the imperial default this world uses.
 * @param {object} system  Mutated in place.
 */
function migrateWeight(system) {
    if (!("weight" in system) || system.weight === null || typeof system.weight === "object") return;
    const value = Number.isFinite(Number(system.weight)) ? Number(system.weight) : 0;
    system.weight = { value, units: "lb" };
}

/**
 * The numeric attunement enum to the 4.x string plus an `attuned` boolean.
 * Mirrors `EquippableItemTemplate.#migrateAttunement` (dnd5e.mjs:28853),
 * including its deliberate fallthrough: 2 meant "attuned", which is now
 * `attunement: "required"` *and* `attuned: true`.
 * @param {object} system  Mutated in place.
 */
function migrateAttunement(system) {
    switch (system.attunement) {
        case 2:
            system.attuned = true;
            system.attunement = "required";
            break;
        case 1:
            system.attunement = "required";
            break;
        case 0:
            system.attunement = "";
            break;
    }
    system.attuned ??= false;
}

/**
 * `armor.type` to `type.value`, and `baseItem` to `type.baseItem`.
 *
 * Mirrors `ItemTypeTemplate.#migrateType` (dnd5e.mjs:30312), which reads the old
 * location from whichever of `consumableType`, `armor.type`, `toolType` or
 * `weaponType` the item carries. This is the transform that matters: it is the
 * one our own code would otherwise need a fallback path for.
 * @param {object} system  Mutated in place.
 */
function migrateType(system) {
    if (system.type && typeof system.type === "object") return;
    const oldType = system.armor?.type ?? null;
    system.type = {
        value: oldType ?? "",
        baseItem: system.baseItem ?? ""
    };
}

/**
 * The armor block: drop the migrated `type`, add 4.x's `magicalBonus`.
 *
 * `magicalBonus` is only ever added to AC for an item dnd5e considers magical --
 * `if (this.magicAvailable && this.armor.magicalBonus)` at dnd5e.mjs:30573 --
 * so it starts null here and a future non-magical bonus belongs in
 * `armor.value`, not in this field.
 * @param {object} system  Mutated in place.
 */
function migrateArmor(system) {
    const armor = system.armor ?? {};
    system.armor = {
        value: armor.value ?? null,
        magicalBonus: armor.magicalBonus ?? null,
        // `EquipmentData.#migrateArmor` (dnd5e.mjs:30503) turns "" into null and
        // a numeric string into a number. Already numeric here, handled anyway.
        dex: armor.dex === "" ? null
            : (typeof armor.dex === "string" && Number.isFinite(Number(armor.dex)) ? Number(armor.dex) : armor.dex ?? null)
    };
}

/**
 * The stealth boolean becomes a property in the 4.x set.
 *
 * `EquipmentData._migrateStealth` (dnd5e.mjs:30538) does this by writing
 * `flags.dnd5e.migratedProperties`, which is a *runtime* shim: it lets a live
 * document behave correctly without rewriting the pack. Writing the property
 * itself is what the system would have stored natively, and it means the flag
 * is not needed -- so the item ends up with the property and no shim, which is
 * the shape a 4.x-authored armor has.
 * @param {object} system  Mutated in place.
 */
function migrateStealth(system) {
    const props = new Set(system.properties ?? []);
    if (system.stealth === true) props.add("stealthDisadvantage");
    system.properties = [...props];
}

/**
 * `uses: { value, max, per, recovery }` to `uses: { spent, max, recovery[] }`.
 *
 * 4.x counts *spent* uses rather than remaining ones, and `recovery` became a
 * list of period objects. Every armor here has 0 uses, so this is a reshape
 * with nothing to carry across; a pack with real uses would need the period
 * mapped, which is why the old `per` is asserted empty rather than ignored.
 * @param {object} system  Mutated in place.
 * @param {string} where   For the error.
 */
function migrateUses(system, where) {
    const uses = system.uses ?? {};

    // Already 4.x: `spent` exists and `recovery` is a list. Returning here is
    // what makes a second run a no-op -- an empty `recovery` array is truthy,
    // so the charge check below would otherwise fire on this script's own
    // output and refuse every item it had just migrated.
    if ("spent" in uses) return;

    if (uses.per || (typeof uses.recovery === "string" && uses.recovery !== "")) {
        throw new Error(`${where}: uses.per=${JSON.stringify(uses.per)} `
            + `recovery=${JSON.stringify(uses.recovery)} -- this item actually uses charges, `
            + `so the recovery period needs mapping by hand.`);
    }
    system.uses = { spent: 0, max: uses.max ?? "", recovery: [] };
}

/* -------------------------------------------- */
/*  Document migration                          */
/* -------------------------------------------- */

/**
 * Migrate one equipment item.
 * @param {object} doc    The parsed pack JSON.
 * @param {string} where  The item name, for errors.
 * @returns {object}      A new document; the input is not mutated.
 */
function migrateEquipment(doc, where) {
    const out = structuredClone(doc);
    const system = out.system;

    migrateWeight(system);
    migrateAttunement(system);
    migrateType(system);
    migrateStealth(system);          // reads system.stealth, so before DROPPED
    migrateArmor(system);            // reads armor.type, so after migrateType
    migrateUses(system, where);

    // 4.x fields that simply did not exist in 2.x. `crewed` comes from the
    // mountable-equipment template, which equipment mixes in whether or not the
    // thing can go on a vehicle -- 2.x carried that template's `cover`, `hp` and
    // `speed` but not this one, so it is the single field a 2.x armor is short
    // of rather than long on.
    system.activities ??= {};
    system.unidentified ??= { description: "" };
    system.crewed ??= false;

    // `EquipmentData.#migrateProficient` (dnd5e.mjs:30551) turns a boolean into
    // a Number, so `false` becomes 0 -- and `proficiencyMultiplier`
    // (dnd5e.mjs:30685) early-returns on any finite value, which hard-codes the
    // wearer as NOT proficient and never consults their armor training. Every
    // weapon pack in this repo leaves it null for that reason. Armor authored
    // at 4.4.4 does the same, so null it is: the character's proficiencies
    // decide, which is what a shipped armor item should do.
    if (typeof system.proficient === "boolean") system.proficient = null;

    for (const key of DROPPED) delete system[key];

    out._stats = {
        ...out._stats,
        systemId: "dnd5e",
        systemVersion: SYSTEM_VERSION,
        coreVersion: CORE_VERSION,
        compendiumSource: out._stats?.compendiumSource ?? null,
        duplicateSource: out._stats?.duplicateSource ?? null
    };

    return out;
}

/* -------------------------------------------- */
/*  Main                                        */
/* -------------------------------------------- */

/** Parse argv into options. */
function parseArgs(argv) {
    const opts = { pack: null, check: false };
    for (let i = 0; i < argv.length; i++) {
        switch (argv[i]) {
            case "--pack": opts.pack = argv[++i]; break;
            case "--check": opts.check = true; break;
            default: throw new Error(`unknown argument "${argv[i]}"`);
        }
    }
    if (!opts.pack) throw new Error("--pack <name> is required");
    return opts;
}

/** A compact description of what changed in one item, for the log. */
function describe(before, after) {
    const b = before.system;
    const a = after.system;
    const notes = [];
    if (a.type?.value !== undefined && b.type?.value === undefined) {
        notes.push(`type.value=${JSON.stringify(a.type.value)}`);
    }
    if (typeof b.weight !== "object") notes.push(`weight->{${a.weight.value} ${a.weight.units}}`);
    if (b.stealth === true) notes.push("+stealthDisadvantage");
    if (typeof b.proficient === "boolean") notes.push(`proficient ${b.proficient}->null`);
    const dropped = DROPPED.filter(k => k in b).length;
    if (dropped) notes.push(`-${dropped} dead fields`);
    return notes.join(", ");
}

async function main() {
    const opts = parseArgs(process.argv.slice(2));
    const dir = path.join(PACKS_DIR, opts.pack);

    const files = (await readdir(dir)).filter(f => f.endsWith(".json")).sort();
    if (!files.length) throw new Error(`no JSON in ${dir}`);

    let changed = 0;
    for (const file of files) {
        const full = path.join(dir, file);
        const raw = await readFile(full, "utf8");
        const doc = JSON.parse(raw);

        if (!SUPPORTED.has(doc.type)) {
            throw new Error(`${doc.name}: type "${doc.type}" is not supported by this script yet`);
        }

        const next = migrateEquipment(doc, doc.name);
        const text = `${JSON.stringify(next, null, 2)}\n`;

        if (text === raw) {
            console.log(`  = ${doc.name}`);
            continue;
        }
        changed++;
        console.log(`  ~ ${doc.name}  (${describe(doc, next)})`);
        if (!opts.check) await writeFile(full, text);
    }

    if (opts.check) {
        console.log(changed ? `\n${changed} of ${files.length} would change; run without --check`
            : `\n${opts.pack} is already at ${SYSTEM_VERSION}.`);
        process.exitCode = changed ? 1 : 0;
        return;
    }
    console.log(changed
        ? `\nMigrated ${changed} of ${files.length}. Run \`npm run pack -- ${opts.pack}\` with Foundry closed.`
        : `\n${opts.pack} was already at ${SYSTEM_VERSION}.`);
}

main().catch(err => {
    console.error(err.message);
    process.exitCode = 1;
});
