/**
 * Build the Cyberpunk Rules journal entries from the Obsidian wiki.
 *
 * The wiki at github.com/seanma333/cyberpunk-dnd5e-wiki is the authority for
 * this ruleset; these journals are a snapshot of it. That makes the wiki a
 * SOURCE-TIME dependency, never a build-time one: the generated JSON under
 * src/packs/cyberpunk-rules/ is committed, and `npm run pack` and the release
 * workflow read only that. A clone without the wiki builds and ships the
 * module exactly as before -- it just can't regenerate these entries.
 *
 * Two ways to reach the wiki, so this works on a machine that has no local
 * copy of a repo that lives apart from this one:
 *
 *   node tools/journals-from-wiki.mjs --wiki ../cyberpunk-dnd5e-wiki
 *   CP5E_WIKI=../cyberpunk-dnd5e-wiki node tools/journals-from-wiki.mjs
 *   node tools/journals-from-wiki.mjs --from-github
 *
 * `--from-github` reads the published markdown over HTTPS. The wiki repo is
 * public and its `private/` folder is gitignored, so nothing unpublished can
 * reach a journal this way. It does read whatever is on the branch rather than
 * your working copy, which matters while you are mid-edit -- hence the local
 * path staying the default.
 *
 * WHAT THIS OWNS. Only the entries in MANIFEST below. The Conditions and
 * Vehicles entries were built by hand and by an earlier one-off script, and
 * their ids are referenced from scripts/simple_conditions.js, so this leaves
 * their files untouched.
 *
 * SCOPE. Rules prose and the reference tables. What stays out is the catalog
 * *descriptions* -- the paragraph explaining what a Hazmat Suit does, each
 * weapon mod's effect, the per-vehicle write-ups, Feats, Cyberware and
 * Backgrounds. Every one of those already ships as a compendium item carrying
 * that same text, so a journal copy would be a second copy to keep in sync.
 * Adding one of those here is a decision to maintain that duplication, not an
 * oversight to correct.
 *
 * The tables are the exception, and deliberately so: a table is for comparing
 * rows, which is the one thing a compendium list of items cannot do. It
 * duplicates no prose -- only numbers that the generator re-reads from the
 * wiki on every run -- and each row links back to the item it describes.
 *
 * Flags:
 *   --wiki <path>    Local wiki checkout. Default $CP5E_WIKI, then ../cyberpunk-dnd5e-wiki.
 *   --from-github    Fetch the markdown from the public repo instead.
 *   --ref <branch>   Branch to fetch with --from-github. Default v5.
 *   --check          Report what would change and exit non-zero if anything would; write nothing.
 *   --quiet          Only print problems.
 */

import { createHash } from "node:crypto";
import { readdir, readFile, writeFile, access } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT_DIR = path.join(ROOT, "src", "packs", "cyberpunk-rules");
const PACKS_DIR = path.join(ROOT, "src", "packs");

const REPO = "seanma333/cyberpunk-dnd5e-wiki";
const SECTION = "content/System Updates";
const DEFAULT_WIKI = "../cyberpunk-dnd5e-wiki";
const DEFAULT_REF = "v5";

/** Stamped on every document so a regenerated file is byte-identical. */
const STATS = {
    systemId: "dnd5e",
    systemVersion: "4.4.4",
    coreVersion: "12.343",
    createdTime: 0,
    modifiedTime: 0,
    lastModifiedBy: null
};

/* -------------------------------------------- */
/*  Manifest                                    */
/* -------------------------------------------- */

/**
 * The journals this script builds.
 *
 * `take` says which part of the source page a journal page is cut from:
 *   intro              Everything above the first heading.
 *   section: "Name"    That heading and everything under it, up to the next
 *                      heading of the same or a higher level. The heading
 *                      itself is dropped -- the page title replaces it -- but
 *                      any deeper headings inside it are kept as <h3>.
 *   introOnly: true    With `section`, stop at the first deeper heading too,
 *                      keeping only the prose directly under it. This is what
 *                      splits the firearm rules off from the stat table and
 *                      the property glossary that sit beneath them.
 *
 * Entry ids are literals so they can be grepped for; page ids are hashed from
 * the entry id and page name, which keeps them stable across runs without
 * needing fourteen more literals here.
 */
/**
 * The Reference Tables entry: every price and stat table in one place.
 *
 * This is the shopping list. The topic entries above carry the prose that
 * explains a rule; a table of thirty weapon mods is not prose, and reading it
 * means wanting to compare rows, which is exactly what a compendium list of
 * items cannot do. So the tables live together here, each page cut from
 * whichever wiki file holds it -- hence the per-page `source`.
 *
 * `items` points a page at the packs its rows name, and the first column of
 * every body row becomes an @UUID enricher for the matching item: a click
 * opens the sheet, a drag adds it to a sheet. `allowUnlinked` is the list of
 * rows that name no item -- group headers, size and tier rows -- and anything
 * unlinked and not on that list is an error, so a renamed item cannot quietly
 * demote a row back to plain text.
 */
const REFERENCE_TABLES = [
    {
        name: "Armor Table",
        source: "Armor.md",
        take: [
            { section: "Armor Table" },
            { section: "Armor Grades", tablesOnly: true, keepHeading: true }
        ],
        items: ["cyberpunk-armor"],
        allowUnlinked: ["Light Armor", "Medium Armor", "Heavy Armor", "Shield",
            "Standard", "Military", "Spec-Ops", "Prototype"]
    },
    {
        name: "Weapons Table",
        source: "Weapons.md",
        take: [
            { section: "Simple Melee Weapons", tablesOnly: true, keepHeading: true },
            { section: "Simple Ranged Weapons", tablesOnly: true, keepHeading: true },
            { section: "Martial Melee Weapons", tablesOnly: true, keepHeading: true },
            { section: "Martial Ranged Weapons", tablesOnly: true, keepHeading: true }
        ],
        items: ["cyberpunk-standard-weapons"]
    },
    {
        name: "Firearms Table",
        source: "Weapons.md",
        take: [
            { section: "Firearms Table", tablesOnly: true },
            { section: "Military Weapons", tablesOnly: true, keepHeading: true }
        ],
        items: ["cyberpunk-firearms"]
    },
    {
        name: "Weapon Mods Table",
        source: "Weapon Upgrades.md",
        take: [
            { section: "Attachments", tablesOnly: true, keepHeading: true },
            { section: "Modifications", tablesOnly: true, keepHeading: true }
        ],
        items: ["cyberpunk-weapon-mods"]
    },
    {
        name: "Explosives Table",
        source: "Explosives.md",
        take: { all: true, tablesOnly: true },
        items: ["cyberpunk-explosives"],
        allowUnlinked: ["Claymore", "EMP Grenade", "Flashbang", "Fragmentation Grenade",
            "Napalm Grenade", "Pipe Bomb", "Plastic Explosive", "Spellbreaker Grenade",
            "Tear Gas", "1", "2", "3"]
    },
    {
        name: "Gear Table",
        source: "Gear.md",
        take: { section: "Gear Table" },
        items: ["cyberpunk-gear", "cyberpunk-core-adventuring-gear"]
    },
    {
        name: "Tools Table",
        source: "Tools.md",
        take: { intro: true, tablesOnly: true },
        items: ["cyberpunk-tools", "cyberpunk-core-tools"],
        allowUnlinked: ["Artisan's Tools", "Musical Instruments", "Gaming Set"]
    },
    {
        name: "Drugs Table",
        source: "Drugs.md",
        take: { section: "Street Drugs", tablesOnly: true }
    },
    {
        name: "Vehicles Table",
        source: "Vehicle List.md",
        take: { section: "Vehicles Table", tablesOnly: true },
        items: ["cyberpunk-vehicles"]
    },
    {
        name: "Vehicle Mods Table",
        source: "Vehicle Upgrades.md",
        take: [
            { section: "Installing Mods", tablesOnly: true, keepHeading: true },
            { section: "List of Mods", tablesOnly: true, keepHeading: true }
        ],
        items: ["cyberpunk-vehicle-mods"],
        allowUnlinked: ["Medium", "Large", "Huge", "Gargantuan"]
    }
];

const MANIFEST = [
    {
        id: "cp5eSystemUpd001",
        name: "System Updates",
        sort: 100000,
        source: "index.md",
        pages: [
            { name: "System Updates", take: { intro: true } },
            { name: "Setting Design", take: { section: "Setting Design" } }
        ]
    },
    {
        id: "cp5eCurrency0001",
        name: "Currency",
        sort: 300000,
        source: "Currency.md",
        pages: [
            { name: "Currency", take: { intro: true } }
        ]
    },
    {
        id: "cp5eArmorGrade01",
        name: "Armor",
        sort: 400000,
        source: "Armor.md",
        pages: [
            { name: "Armor", take: { intro: true } },
            { name: "Armor Grades", take: { section: "Armor Grades" } }
        ]
    },
    {
        id: "cp5eFirearms0001",
        name: "Firearms",
        sort: 500000,
        source: "Weapons.md",
        pages: [
            { name: "Firearms", take: { section: "Firearms", introOnly: true } },
            { name: "Firearm Properties", take: { section: "Firearm Properties" } },
            { name: "Firearm Proficiency", take: { section: "Firearm Proficiency" } }
        ]
    },
    {
        id: "cp5eHacking00001",
        name: "Hacking",
        sort: 600000,
        source: "Hacking.md",
        pages: [
            { name: "Hacking", take: { intro: true } },
            { name: "Hacker's Tools Proficiency", take: { section: "Hacker's Tools Proficiency" } },
            { name: "Security Layers", take: { section: "Security Layers" } },
            { name: "Trace", take: { section: "Trace" } },
            { name: "Ping", take: { section: "Ping" } }
        ]
    },
    {
        id: "cp5eDrugs0000001",
        name: "Drugs",
        sort: 700000,
        source: "Drugs.md",
        pages: [
            { name: "Drugs", take: { intro: true } },
            { name: "In General", take: { section: "In General" } },
            // One page per drug, in the wiki's order, so the Street Drugs
            // table in Reference Tables has somewhere to point. There are no
            // drug items in any pack -- a drug is a rules effect, not a thing
            // on a sheet -- so unlike the other tables these rows link to
            // prose rather than to a compendium item.
            { name: "Bliss", take: { section: "Bliss" } },
            { name: "Amp", take: { section: "Amp" } },
            { name: "Grind", take: { section: "Grind" } },
            { name: "Jazz", take: { section: "Jazz" } },
            { name: "Sharp", take: { section: "Sharp" } },
            { name: "Muse", take: { section: "Muse" } },
            { name: "Drug Dependency", take: { section: "Drug Dependency" } }
        ]
    },
    {
        id: "cp5eRefTables001",
        name: "Reference Tables",
        sort: 200000,
        pages: REFERENCE_TABLES
    }
];

/**
 * Journal entries this script does not build but can still link to, so a
 * wikilink into one resolves instead of flattening to bold text. Page ids are
 * the hand-assigned ones in those files; a link to a bare entry needs no page.
 */
const EXTERNAL = {
    "Conditions": { entry: "1G1FgUf9hJffUYlD" },
    "Vehicles": { entry: "vEh1CLeRu1es0001", page: "i4FD06KklAh8eRbo" },
    "Vehicle Upgrades": { entry: "vEh1CLeRu1es0001", page: "rZEE2sF3B9cU6YU5" }
};

const PACK = "Compendium.cyberpunk-5e.cyberpunk-rules.JournalEntry";

/* -------------------------------------------- */
/*  Item links                                  */
/* -------------------------------------------- */

/**
 * Where a table's name differs from the compendium item's.
 *
 * Keyed by the wiki's spelling, lowercased. These are spelling and word-order
 * differences only -- never a mapping from one thing to a different thing. If
 * a row stops matching and the answer is not a typo on one side or the other,
 * rename the item rather than adding an entry here.
 */
const ITEM_ALIASES = {
    "armored trench coat": "Armored Trenchcoat",
    "crossbow, hand": "Hand Crossbow",
    "crossbow, heavy": "Heavy Crossbow",
    "crossbow, light": "Light Crossbow",
    "double-barrel shotgun": "Double-Barreled Shotgun",
    "first-aid kit": "First Aid Kit",
    "universal cable (30 ft)": "Universal Cable"
};

/**
 * Index the named packs by item name, so a table row can point at the thing it
 * describes.
 *
 * Reading src/packs rather than the compiled LevelDB keeps this consistent
 * with everything else here: src is the source of truth, and a name that only
 * exists in a half-packed database should not satisfy a link. The document
 * class comes from module.json, so a pack of Actors (the vehicles) resolves to
 * `.Actor.` without this file having to know which packs those are.
 *
 * @param {string[]} packs  Pack names, in precedence order for a tied name.
 * @returns {Promise<Map<string,string>>}  Lowercased name to full UUID.
 */
async function buildItemIndex(packs) {
    const manifest = JSON.parse(await readFile(path.join(ROOT, "module.json"), "utf8"));
    const classOf = new Map(manifest.packs.map(p => [p.name, p.type]));

    const index = new Map();
    for (const pack of packs) {
        const cls = classOf.get(pack);
        if (!cls) throw new Error(`pack "${pack}" is not declared in module.json`);
        for (const file of await readdir(path.join(PACKS_DIR, pack))) {
            if (!file.endsWith(".json")) continue;
            const doc = JSON.parse(await readFile(path.join(PACKS_DIR, pack, file), "utf8"));
            if (!doc.name || !doc._id) continue;
            const key = doc.name.toLowerCase();
            if (!index.has(key)) index.set(key, `Compendium.cyberpunk-5e.${pack}.${cls}.${doc._id}`);
        }
    }
    return index;
}

/**
 * Look one name up, through the alias table.
 * @param {Map<string,string>} index  From buildItemIndex.
 * @param {string} name               The name as the wiki writes it.
 * @returns {string|null}             The UUID, or null if there is no such item.
 */
function findItem(index, name) {
    const key = name.toLowerCase();
    return index.get((ITEM_ALIASES[key] ?? name).toLowerCase()) ?? null;
}

/* -------------------------------------------- */
/*  Ids                                         */
/* -------------------------------------------- */

const ID_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

/**
 * A stable 16-character alphanumeric id. Foundry requires exactly that shape,
 * so the hash is rendered in base62 rather than hex.
 * @param {string} key  Anything stable and unique; here "<entryId>:<pageName>".
 * @returns {string}    The id.
 */
function stableId(key) {
    const bytes = createHash("sha256").update(key).digest();
    let id = "";
    for (let i = 0; i < 16; i++) id += ID_ALPHABET[bytes[i] % ID_ALPHABET.length];
    return id;
}

/* -------------------------------------------- */
/*  Reading the wiki                            */
/* -------------------------------------------- */

/**
 * Read one source page, from a local checkout or the public repo.
 * @param {string} file          File name within the System Updates folder.
 * @param {object} opts
 * @param {string|null} opts.wiki  Local checkout, or null when fetching.
 * @param {string} opts.ref        Branch to fetch.
 * @returns {Promise<string>}      The markdown.
 */
async function readSource(file, { wiki, ref }) {
    if (wiki) return readFile(path.join(wiki, SECTION, file), "utf8");
    const url = `https://raw.githubusercontent.com/${REPO}/${ref}/`
        + `${SECTION.split("/").map(encodeURIComponent).join("/")}/${encodeURIComponent(file)}`;
    const res = await fetch(url);
    if (!res.ok) throw new Error(`${res.status} ${res.statusText} fetching ${url}`);
    return res.text();
}

/** Strip the YAML frontmatter block, if any. */
function stripFrontmatter(md) {
    if (!md.startsWith("---")) return md;
    const end = md.indexOf("\n---", 3);
    return end === -1 ? md : md.slice(md.indexOf("\n", end + 1) + 1);
}

const heading = line => line.match(/^(#{1,6}) +(.*?)\s*$/);

/**
 * Keep only the tables, and the headings that introduce one.
 *
 * A reference page wants the numbers, not the prose that explains them -- that
 * prose already has a home in the topic entries. A heading survives only if a
 * table follows it before the next heading of any level, so the per-explosive
 * sections that carry a tier table keep their names while Smoke Bomb, which
 * has only prose, drops out instead of leaving a bare heading behind.
 *
 * @param {string} md  The slice.
 * @returns {string}   The slice with everything but tables and their headings gone.
 */
function tablesOnly(md) {
    const lines = md.split("\n");
    const keep = [];
    for (let i = 0; i < lines.length; i++) {
        if (lines[i].trimStart().startsWith("|")) { keep.push(lines[i]); continue; }
        if (!heading(lines[i])) continue;

        let table = false;
        for (let j = i + 1; j < lines.length && !heading(lines[j]); j++) {
            if (lines[j].trimStart().startsWith("|")) { table = true; break; }
        }
        if (table) keep.push("", lines[i], "");
    }
    return keep.join("\n").trim();
}

/**
 * Cut one slice out of a source page.
 * @param {string} md     The markdown, frontmatter already stripped.
 * @param {object} take   One of the manifest's `take` descriptors.
 * @param {string} where  Describes the page, for error messages.
 * @returns {string}      The slice.
 */
function sliceOne(md, take, where) {
    const lines = md.split("\n");
    let cut;

    if (take.all) {
        cut = lines;
    } else if (take.intro) {
        const end = lines.findIndex(l => heading(l));
        cut = end === -1 ? lines : lines.slice(0, end);
    } else {
        const wanted = take.section;
        let start = -1;
        let level = 0;
        for (let i = 0; i < lines.length; i++) {
            const m = heading(lines[i]);
            if (m && m[2] === wanted) { start = i; level = m[1].length; break; }
        }
        if (start === -1) throw new Error(`${where}: no "${wanted}" heading in the source`);

        const stopAt = take.introOnly ? 6 : level;
        let end = lines.length;
        for (let i = start + 1; i < lines.length; i++) {
            const m = heading(lines[i]);
            if (m && m[1].length <= stopAt) { end = i; break; }
        }
        // The heading is normally dropped because the page title replaces it.
        // A page stitched from several sections needs them back, otherwise the
        // tables run together with nothing saying which is which.
        cut = lines.slice(take.keepHeading ? start : start + 1, end);
    }

    const out = cut.join("\n").trim();
    return take.tablesOnly ? tablesOnly(out) : out;
}

/**
 * Cut the requested slice, or slices, out of a source page.
 * @param {string} md            The markdown, frontmatter already stripped.
 * @param {object|object[]} take  The manifest's `take` for this page.
 * @param {string} where         Describes the page, for error messages.
 * @returns {string}             The slice.
 */
function slice(md, take, where) {
    const takes = Array.isArray(take) ? take : [take];
    return takes.map(t => sliceOne(md, t, where)).filter(Boolean).join("\n\n");
}

/* -------------------------------------------- */
/*  Markdown to HTML                            */
/* -------------------------------------------- */

/**
 * Resolve a wikilink.
 *
 * A link into a page this script builds, or into one of the EXTERNAL entries,
 * becomes a real @UUID enricher. Everything else -- compendium items, the
 * Setting and Lore pages, House Rules -- flattens to bold text, because there
 * is nothing in this compendium for it to point at and a broken enricher
 * renders as a red "unknown document" chip.
 *
 * Heading anchors cannot survive: a Foundry UUID resolves to a page, not to a
 * heading inside one, so "Vehicles#Damage to Riders" lands at the top of the
 * Vehicles page. Same-page anchors ("#Drug Dependency") are resolved against
 * the entry currently being built.
 *
 * @param {string} target       The part before any "|".
 * @param {string} label        The display text; reassigned for bare anchors.
 * @param {Map<string,object>} pageIndex  "Entry" and "Entry#Page" to ids.
 * @param {string} entryName    The entry being built, for same-page anchors.
 * @returns {string}            HTML.
 */
function resolveLink(target, label, pageIndex, entryName) {
    // Lazily, because an anchor's label is rewritten below and the fallback
    // has to use the rewritten one -- `[[#Bliss]]` reads "Bliss", not "#Bliss".
    const bold = () => `<strong>${label}</strong>`;
    if (!target) return bold();

    // Same-page anchor: "#Drug Dependency". The "#" is addressing, not part of
    // the label, so an unlabelled anchor link reads as the page name.
    const anchor = target.startsWith("#") ? target.slice(1) : null;
    if (anchor !== null && label === target) label = anchor;
    const [rawPage, rawHeading] = anchor === null ? target.split("#") : [entryName, anchor];
    const page = rawPage.split("/").pop().trim();          // "System Updates/Cyberware/index" -> "index"
    const sub = (rawHeading ?? "").trim();

    // An anchor names a page or it names nothing.
    //
    // It is written as same-page, so the entry being built is tried first, but
    // a page of that name in another entry counts too: the Street Drugs table
    // lives in Reference Tables and its `[[#Bliss]]` rows point at the Drugs
    // entry's per-drug pages. What an anchor must never do is fall back to the
    // *entry*, which means whichever page sorts first -- that is how those six
    // rows once all landed on the Armor Table, looking like working links.
    const hit = anchor === null
        ? pageIndex.get(`${page}#${sub}`) ?? pageIndex.get(page) ?? EXTERNAL[page]
        : pageIndex.get(`${page}#${sub}`) ?? pageIndex.get(sub);
    if (!hit) return bold();

    const uuid = hit.page ? `${PACK}.${hit.entry}.JournalEntryPage.${hit.page}` : `${PACK}.${hit.entry}`;
    return `@UUID[${uuid}]{${label}}`;
}

/** Escape the three characters that would otherwise open a tag or an entity. */
const escapeHtml = s => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/**
 * Open a run of asterisks, longest emphasis first.
 * @param {number} n       How many asterisks.
 * @param {string[]} out   Output buffer.
 * @param {string[]} open  Stack of open tags, innermost last.
 */
function openEmphasis(n, out, open) {
    let left = n;
    if (left >= 3) { out.push("<em><strong>"); open.push("em", "strong"); left -= 3; }
    else if (left === 2) { out.push("<strong>"); open.push("strong"); left -= 2; }
    else if (left === 1) { out.push("<em>"); open.push("em"); left -= 1; }
    if (left > 0) out.push("*".repeat(left));
}

/**
 * Bold and italic, matched with a delimiter stack rather than regexes.
 *
 * A regex pair cannot cope with the emphasis actually in these pages:
 * Weapons.md carries a malformed `***ranged weapons**,*`, which any
 * open/close regex turns into overlapping tags and therefore invalid HTML
 * that Foundry's enricher then mangles. Matching delimiters on a stack
 * closes the inner run first and yields well-formed markup from it, and
 * leaves any asterisk it cannot pair as a literal rather than guessing.
 *
 * Whether a run opens or closes is decided by what it is pressed against,
 * the same flanking test CommonMark uses, simplified: a run touching text
 * on its left can close, a run touching text on its right can open.
 *
 * @param {string} text  Escaped text, wikilinks already resolved.
 * @returns {string}     HTML with balanced <strong> and <em>.
 */
function emphasis(text) {
    const out = [];
    const open = [];
    let i = 0;

    while (i < text.length) {
        if (text[i] !== "*") { out.push(text[i++]); continue; }

        let n = 0;
        while (text[i + n] === "*") n++;
        const before = text[i - 1];
        const after = text[i + n];
        const canClose = before !== undefined && !/\s/.test(before) && open.length > 0;
        const canOpen = after !== undefined && !/\s/.test(after);

        if (canClose) {
            let left = n;
            while (left > 0 && open.length) {
                const need = open[open.length - 1] === "strong" ? 2 : 1;
                if (need > left) break;
                out.push(`</${open.pop()}>`);
                left -= need;
            }
            if (left > 0 && canOpen) openEmphasis(left, out, open);
            else if (left > 0) out.push("*".repeat(left));
        } else if (canOpen) openEmphasis(n, out, open);
        else out.push("*".repeat(n));

        i += n;
    }

    // An unclosed run is a typo upstream. Closing it keeps the HTML valid;
    // leaving it open would truncate the rest of the page in the enricher.
    while (open.length) out.push(`</${open.pop()}>`);
    return out.join("");
}

/**
 * Inline markdown to HTML. Runs after escaping, so no user text can inject a
 * tag, and before any block wrapper is added.
 * @param {string} text  One line or paragraph of markdown.
 * @param {object} ctx   { pageIndex, entryName }.
 * @returns {string}     HTML.
 */
function inline(text, ctx) {
    const linked = escapeHtml(text)
        .replace(/\[\[([^\]|]*)(?:\|([^\]]*))?\]\]/g, (_, target, label) =>
            resolveLink(target.replace(/\\$/, "").trim(), (label ?? target).replace(/\\$/, "").trim(),
                ctx.pageIndex, ctx.entryName));

    return emphasis(linked)
        .replace(/`([^`]+)`/g, "<code>$1</code>")
        // A wikilink that flattened to bold inside text the wiki had already
        // bolded, as in `**[[Gear|Wireless Transceiver]]**`, nests one inside
        // the other. The inner tag carries the meaning; the outer is noise.
        .replace(/<(strong|em)>(<\1>[^<]*<\/\1>)<\/\1>/g, "$2");
}

/**
 * A table cell holding nothing but a dash is a blank in the wiki's tables; it
 * renders as a stray "--" in Foundry, so it becomes an em dash.
 */
const cell = (text, ctx) => /^-{1,2}$/.test(text.trim()) ? "&mdash;" : inline(text.trim(), ctx);

/**
 * Split a markdown table row into its cells.
 *
 * A pipe inside a cell is escaped, which is how the wiki writes a wikilink
 * with a label in a table: `[[#Bayonet\|Bayonet]]`. Splitting on every pipe
 * tears that link in half, so only unescaped pipes divide cells, and the
 * escape comes off once the cell is its own string.
 */
const cells = row => row.trim().replace(/^\||\|$/g, "")
    .split(/(?<!\\)\|/)
    .map(c => c.replace(/\\\|/g, "|"));

/**
 * The bare text of a cell: wikilinks reduced to their label, emphasis and the
 * wiki's escaping gone. This is what gets matched against the pack, so the
 * row's markup -- `[[#Bayonet\|Bayonet]]`, `***Light Armor***` -- does not
 * have to be understood twice.
 * @param {string} text  The raw cell.
 * @returns {string}     The name.
 */
function plainName(text) {
    return text
        .replace(/\[\[([^\]|]*?)\\?\|([^\]]*)\]\]/g, "$2")
        .replace(/\[\[#?([^\]]*?)\\?\]\]/g, "$1")
        .replace(/\*+/g, "")
        .replace(/\\/g, "")
        .trim();
}

/**
 * Render one body cell of a table, pointing it at a compendium item where
 * there is one.
 *
 * Two shapes of link, both driven by the data rather than by a list of
 * exceptions:
 *
 *   The first column is the row's own name, so it links to that item. A row
 *   that names no item -- the `***Light Armor***` group headers, the size and
 *   tier rows -- finds nothing and renders as written.
 *
 *   A tiered item is three items in the pack, one per tier, and the table
 *   carries one cost column each. So for a column headed "Cost (Tier 2)" the
 *   cost itself is what points at the tier 2 item. Smoke Bomb, which has only
 *   a tier 1, finds nothing in the other two columns and keeps its em dash.
 *
 * @param {string} text  The raw cell.
 * @param {number} j     Its column.
 * @param {string[]} row The whole row.
 * @param {string[]} head The header row.
 * @param {object} ctx   { pageIndex, entryName, items, linked, unlinked }.
 * @returns {string}     HTML.
 */
function itemCell(text, j, row, head, ctx) {
    const name = ctx.items ? plainName(row[0] ?? "") : "";
    if (!name) return cell(text, ctx);

    if (j === 0) {
        const uuid = findItem(ctx.items, name);
        if (!uuid) { ctx.unlinked.add(name); return cell(text, ctx); }
        ctx.linked.add(name);
        return `@UUID[${uuid}]{${escapeHtml(name)}}`;
    }

    const tier = plainName(head[j] ?? "").match(/\btier (\d+)/i);
    if (!tier) return cell(text, ctx);
    const uuid = findItem(ctx.items, `${name} (Tier ${tier[1]})`);
    if (!uuid) return cell(text, ctx);
    ctx.linked.add(name);
    return `@UUID[${uuid}]{${escapeHtml(plainName(text))}}`;
}

/**
 * Block-level markdown to HTML.
 *
 * Deliberately narrow: the System Updates pages use headings, tables, flat
 * bullet lists, bold, italic and wikilinks, and nothing else -- no images, no
 * HTML, no Obsidian callouts, no nested lists. Anything outside that throws
 * rather than guessing, so a new construct in the wiki fails loudly here
 * instead of quietly rendering wrong in Foundry.
 *
 * @param {string} md   The slice of markdown.
 * @param {object} ctx  { pageIndex, entryName }.
 * @returns {string}    HTML, as one line.
 */
function toHtml(md, ctx) {
    const lines = md.split("\n");
    const out = [];
    let i = 0;

    const isTable = n => lines[n]?.trimStart().startsWith("|");
    const isBullet = n => /^\s*[-*] +\S/.test(lines[n] ?? "");

    while (i < lines.length) {
        const line = lines[i];

        if (!line.trim()) { i++; continue; }

        // Headings. The page title is the h2, so everything under it steps down.
        const h = line.match(/^(#{1,6}) +(.*?)\s*$/);
        if (h) {
            out.push(`<h3>${inline(h[2], ctx)}</h3>`);
            i++;
            continue;
        }

        // Tables: a header row, an alignment row, then body rows.
        if (isTable(i)) {
            const head = cells(lines[i]);
            if (!/^[\s|:-]+$/.test(lines[i + 1] ?? "")) throw new Error("table without an alignment row");
            i += 2;
            const body = [];
            while (isTable(i)) body.push(cells(lines[i++]));
            out.push(
                "<table><thead><tr>"
                + head.map(c => `<th>${cell(c, ctx)}</th>`).join("")
                + "</tr></thead><tbody>"
                + body.map(r => `<tr>${r.map((c, j) => `<td>${itemCell(c, j, r, head, ctx)}</td>`).join("")}</tr>`).join("")
                + "</tbody></table>"
            );
            continue;
        }

        // Flat bullet lists. A continuation line is indented or follows a hard
        // break; the wiki uses both, so a bullet runs until the next bullet or
        // a blank line.
        if (isBullet(i)) {
            const items = [];
            while (isBullet(i)) {
                let item = lines[i++].replace(/^\s*[-*] +/, "");
                while (i < lines.length && lines[i].trim() && !isBullet(i) && !isTable(i)
                    && !/^#{1,6} /.test(lines[i])) item += ` ${lines[i++].trim()}`;
                items.push(`<li>${inline(item.trim(), ctx)}</li>`);
            }
            out.push(`<ul>${items.join("")}</ul>`);
            continue;
        }

        // Anything else is a paragraph, soft-wrapped across lines.
        let para = lines[i++].trim();
        while (i < lines.length && lines[i].trim() && !isBullet(i) && !isTable(i)
            && !/^#{1,6} /.test(lines[i])) para += ` ${lines[i++].trim()}`;
        out.push(`<p>${inline(para, ctx)}</p>`);
    }

    return out.join("");
}

/**
 * Fail on mis-nested or unclosed tags.
 *
 * Foundry stores page text as raw HTML and its enricher does not repair it, so
 * a broken tag silently swallows the rest of a page in the journal sheet. That
 * is invisible in a diff and obvious only once someone opens the page at the
 * table, which is exactly the wrong moment -- hence checking here.
 *
 * @param {string} html   The rendered page.
 * @param {string} where  Describes the page, for the error.
 */
function assertBalanced(html, where) {
    const open = [];
    const voids = new Set(["br", "hr", "img"]);
    for (const [, slash, tag] of html.matchAll(/<(\/?)([a-z][a-z0-9]*)\b[^>]*>/g)) {
        if (voids.has(tag)) continue;
        if (!slash) { open.push(tag); continue; }
        const last = open.pop();
        if (last !== tag) throw new Error(`${where}: </${tag}> closes <${last ?? "nothing"}>`);
    }
    if (open.length) throw new Error(`${where}: unclosed <${open.join(">, <")}>`);
}

/* -------------------------------------------- */
/*  Documents                                   */
/* -------------------------------------------- */

/**
 * Check that every table row which named no item was expected to name none.
 *
 * Group headers, size rows and tier rows legitimately point at nothing, and
 * each page lists its own. Anything else is a row that used to resolve and no
 * longer does -- a renamed item, or a new row -- and it fails here rather than
 * shipping as plain text that looks deliberate.
 *
 * @param {object} page    The manifest page.
 * @param {Set<string>} unlinked  Names that found no item.
 * @param {string} where   Describes the page, for the error.
 * @param {function} warn  Called with a note about stale allowances.
 */
function assertLinked(page, unlinked, where, warn) {
    const allowed = new Set(page.allowUnlinked ?? []);
    const surprises = [...unlinked].filter(n => !allowed.has(n));
    if (surprises.length) {
        throw new Error(
            `${where}: no compendium item for ${surprises.map(n => `"${n}"`).join(", ")}\n`
            + `  Either the item was renamed -- add the wiki's spelling to ITEM_ALIASES --\n`
            + `  or the row names no item, in which case list it in allowUnlinked.`
        );
    }
    const stale = [...allowed].filter(n => !unlinked.has(n));
    if (stale.length) warn(`${where}: allowUnlinked no longer needs ${stale.map(n => `"${n}"`).join(", ")}`);
}

/**
 * Build one journal entry document.
 * @param {object} entry    A MANIFEST entry.
 * @param {Map<string,string>} sources  Source file name to markdown.
 * @param {Map} pageIndex   The link index.
 * @param {Map<string,Map>} indexes  Pack-set key to item index.
 * @param {function} warn   Called with non-fatal notes.
 * @returns {object}        The document.
 */
function buildEntry(entry, sources, pageIndex, indexes, warn) {
    const pages = entry.pages.map((page, n) => {
        const id = stableId(`${entry.id}:${page.name}`);
        const where = `${entry.name} / ${page.name}`;
        const md = sources.get(page.source ?? entry.source);
        const ctx = {
            pageIndex,
            entryName: entry.name,
            items: page.items ? indexes.get(page.items.join(",")) : null,
            linked: new Set(),
            unlinked: new Set()
        };
        const content = toHtml(slice(md, page.take, where), ctx);
        if (!content) throw new Error(`${where}: slice is empty`);
        assertBalanced(content, where);
        if (ctx.items) assertLinked(page, ctx.unlinked, where, warn);
        return {
            _id: id,
            name: page.name,
            type: "rule",
            title: { show: true, level: 2 },
            image: {},
            video: { controls: true, volume: 0.5 },
            src: null,
            system: { tooltip: "", type: "rule" },
            text: { format: 1, content, markdown: null },
            sort: (n + 1) * 100000,
            ownership: { default: -1 },
            flags: {},
            _stats: { ...STATS },
            _key: `!journal.pages!${entry.id}.${id}`
        };
    });

    return {
        _id: entry.id,
        name: entry.name,
        pages,
        folder: null,
        sort: entry.sort,
        ownership: { default: 0 },
        flags: {},
        _stats: { ...STATS },
        categories: [],
        _key: `!journal!${entry.id}`
    };
}

/* -------------------------------------------- */
/*  Main                                        */
/* -------------------------------------------- */

/** Parse argv into options. */
function parseArgs(argv) {
    const opts = { wiki: null, fromGithub: false, ref: DEFAULT_REF, check: false, quiet: false };
    for (let i = 0; i < argv.length; i++) {
        switch (argv[i]) {
            case "--wiki": opts.wiki = argv[++i]; break;
            case "--from-github": opts.fromGithub = true; break;
            case "--ref": opts.ref = argv[++i]; break;
            case "--check": opts.check = true; break;
            case "--quiet": opts.quiet = true; break;
            default: throw new Error(`unknown argument "${argv[i]}"`);
        }
    }
    if (opts.wiki && opts.fromGithub) throw new Error("--wiki and --from-github are mutually exclusive");
    return opts;
}

/**
 * Settle where the markdown comes from. A missing local checkout is the one
 * error worth spelling out, since it is the expected state on any machine but
 * the author's.
 * @param {object} opts  Parsed arguments.
 * @returns {Promise<{wiki: string|null, ref: string}>}
 */
async function resolveWiki(opts) {
    if (opts.fromGithub) return { wiki: null, ref: opts.ref };

    const wiki = path.resolve(ROOT, opts.wiki ?? process.env.CP5E_WIKI ?? DEFAULT_WIKI);
    try {
        await access(path.join(wiki, SECTION));
    } catch {
        throw new Error(
            `no wiki at ${wiki}\n`
            + `  The journals are generated from the Obsidian wiki, which lives in its own repo.\n`
            + `  Point at a local checkout:  node tools/journals-from-wiki.mjs --wiki <path>\n`
            + `                             CP5E_WIKI=<path> node tools/journals-from-wiki.mjs\n`
            + `  Or read the public repo:    node tools/journals-from-wiki.mjs --from-github\n`
            + `  Building the module does not need the wiki -- src/packs is committed.`
        );
    }
    return { wiki, ref: opts.ref };
}

async function main() {
    const opts = parseArgs(process.argv.slice(2));
    const { wiki, ref } = await resolveWiki(opts);
    const log = (...a) => { if (!opts.quiet) console.log(...a); };

    log(wiki ? `Reading ${path.relative(ROOT, wiki) || wiki}` : `Reading ${REPO}@${ref} over HTTPS`);

    // Index every page this run will build, so a wikilink between them can
    // resolve. Built before any page is rendered, since the links are mutual.
    const pageIndex = new Map();
    for (const entry of MANIFEST) {
        pageIndex.set(entry.name, { entry: entry.id, page: stableId(`${entry.id}:${entry.pages[0].name}`) });
        for (const page of entry.pages) {
            const hit = { entry: entry.id, page: stableId(`${entry.id}:${page.name}`) };
            pageIndex.set(`${entry.name}#${page.name}`, hit);
            if (!pageIndex.has(page.name)) pageIndex.set(page.name, hit);
        }
    }

    // One read per source file, however many entries and pages draw on it.
    const sources = new Map();
    for (const entry of MANIFEST) {
        for (const file of [entry.source, ...entry.pages.map(p => p.source)]) {
            if (!file || sources.has(file)) continue;
            sources.set(file, stripFrontmatter(await readSource(file, { wiki, ref })));
        }
    }

    // One index per distinct set of packs, built from src/packs.
    const indexes = new Map();
    for (const entry of MANIFEST) {
        for (const page of entry.pages) {
            if (!page.items) continue;
            const key = page.items.join(",");
            if (!indexes.has(key)) indexes.set(key, await buildItemIndex(page.items));
        }
    }

    const warnings = [];
    const warn = msg => warnings.push(msg);

    let changed = 0;
    for (const entry of MANIFEST) {
        const doc = buildEntry(entry, sources, pageIndex, indexes, warn);
        const file = path.join(OUT_DIR, `${entry.name.replace(/[^\w]+/g, "_")}_${entry.id}.json`);
        const next = `${JSON.stringify(doc, null, 2)}\n`;
        const prev = await readFile(file, "utf8").catch(() => null);

        if (prev === next) {
            log(`  = ${entry.name} (${doc.pages.length} pages)`);
            continue;
        }
        changed++;
        log(`  ${prev === null ? "+" : "~"} ${entry.name} (${doc.pages.length} pages)`);
        if (!opts.check) await writeFile(file, next);
    }

    for (const msg of warnings) console.error(`  ! ${msg}`);

    if (opts.check) {
        if (changed) {
            console.error(`${changed} entr${changed === 1 ? "y" : "ies"} would change; run without --check`);
            process.exitCode = 1;
        } else log("Up to date with the wiki.");
        return;
    }
    log(changed ? `Wrote ${changed} of ${MANIFEST.length}. Run \`npm run pack\` with Foundry closed.`
        : "Already up to date.");
}

main().catch(err => {
    console.error(err.message);
    process.exitCode = 1;
});
