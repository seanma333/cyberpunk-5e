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
 * SCOPE. Rules prose only. The wiki's catalog pages (Gear, Explosives, Feats,
 * Cyberware, Backgrounds, the weapon and vehicle mods, the equipment tables)
 * are deliberately absent: every one of those already ships as a compendium
 * item carrying the same description text, and a journal copy would be a
 * second copy to keep in sync. Adding one of those here is a decision to
 * maintain that duplication, not an oversight to correct.
 *
 * Flags:
 *   --wiki <path>    Local wiki checkout. Default $CP5E_WIKI, then ../cyberpunk-dnd5e-wiki.
 *   --from-github    Fetch the markdown from the public repo instead.
 *   --ref <branch>   Branch to fetch with --from-github. Default v5.
 *   --check          Report what would change and exit non-zero if anything would; write nothing.
 *   --quiet          Only print problems.
 */

import { createHash } from "node:crypto";
import { readFile, writeFile, access } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT_DIR = path.join(ROOT, "src", "packs", "cyberpunk-rules");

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
            { name: "Drug Dependency", take: { section: "Drug Dependency" } }
        ]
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

/**
 * Cut the requested slice out of a source page.
 * @param {string} md     The markdown, frontmatter already stripped.
 * @param {object} take   The manifest's `take` for this page.
 * @param {string} where  Describes the page, for error messages.
 * @returns {string}      The slice.
 */
function slice(md, take, where) {
    const lines = md.split("\n");
    const heading = line => line.match(/^(#{1,6}) +(.*?)\s*$/);

    if (take.intro) {
        const end = lines.findIndex(l => heading(l));
        return (end === -1 ? lines : lines.slice(0, end)).join("\n").trim();
    }

    const wanted = take.section;
    let start = -1;
    let level = 0;
    for (let i = 0; i < lines.length; i++) {
        const m = heading(lines[i]);
        if (m && m[2] === wanted) { start = i; level = m[1].length; break; }
    }
    if (start === -1) throw new Error(`${where}: no "## ${wanted}" heading in the source`);

    const stopAt = take.introOnly ? 6 : level;
    let end = lines.length;
    for (let i = start + 1; i < lines.length; i++) {
        const m = heading(lines[i]);
        if (m && m[1].length <= stopAt) { end = i; break; }
    }
    return lines.slice(start + 1, end).join("\n").trim();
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
    const bold = `<strong>${label}</strong>`;
    if (!target) return bold;

    // Same-page anchor: "#Drug Dependency". The "#" is addressing, not part of
    // the label, so an unlabelled anchor link reads as the page name.
    const anchor = target.startsWith("#") ? target.slice(1) : null;
    if (anchor !== null && label === target) label = anchor;
    const [rawPage, rawHeading] = anchor === null ? target.split("#") : [entryName, anchor];
    const page = rawPage.split("/").pop().trim();          // "System Updates/Cyberware/index" -> "index"
    const sub = (rawHeading ?? "").trim();

    const hit = pageIndex.get(`${page}#${sub}`) ?? pageIndex.get(page) ?? EXTERNAL[page];
    if (!hit) return bold;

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

/** Split a markdown table row into its cells. */
const cells = row => row.trim().replace(/^\||\|$/g, "").split("|");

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
                + body.map(r => `<tr>${r.map(c => `<td>${cell(c, ctx)}</td>`).join("")}</tr>`).join("")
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
 * Build one journal entry document.
 * @param {object} entry   A MANIFEST entry.
 * @param {string} md      Its source markdown, frontmatter stripped.
 * @param {Map} pageIndex  The link index.
 * @returns {object}       The document.
 */
function buildEntry(entry, md, pageIndex) {
    const ctx = { pageIndex, entryName: entry.name };
    const pages = entry.pages.map((page, n) => {
        const id = stableId(`${entry.id}:${page.name}`);
        const where = `${entry.name} / ${page.name}`;
        const content = toHtml(slice(md, page.take, where), ctx);
        if (!content) throw new Error(`${where}: slice is empty`);
        assertBalanced(content, where);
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

    // One read per source file, however many entries draw on it.
    const sources = new Map();
    for (const entry of MANIFEST) {
        if (!sources.has(entry.source)) {
            sources.set(entry.source, stripFrontmatter(await readSource(entry.source, { wiki, ref })));
        }
    }

    let changed = 0;
    for (const entry of MANIFEST) {
        const doc = buildEntry(entry, sources.get(entry.source), pageIndex);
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
